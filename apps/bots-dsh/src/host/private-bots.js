// Private Bots. A private Bot reads the team like any Bot, but no other Bot reads it, and
// ordinary outbound messages wait for the user; picture forwards need the Main Bot.
// DSH does not fence reads, so this closes the
// tools Omni owns and checks the paths that the file tools and the shell are given;
// a shell can still reach any file the account can (see docs/plans).
import { homedir } from 'node:os'
import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { direntKindSync, readDirWithFallbackSync } from './dirent-kind.js'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { install as installPrivateForward } from './private-forward.js'
import { CONNECTOR_KEY, CONNECTOR_KEY_ORIGINS, keyFileName, readConnectorKeyOrigins } from './connectors/credential-key.js'
import { STORE_FILE, STORE_IMPORT, STORE_KEY, STORE_PENDING, storeFileName } from './secret-store.js'
import { within } from './folders.js'
import { refusal } from './refusal.js'
import { unquote } from './text.js'

const FILE_TOOLS = { read: 'file_path', write: 'file_path', edit: 'file_path', read_image: 'file_path', str_replace_editor: 'path' }
const WRITE_TOOLS = ['write', 'edit', 'str_replace_editor']
const SEARCH_TOOLS = ['glob', 'grep']
const SHELL_TOOLS = ['bash', 'pwsh', 'terminal_open', 'terminal_send']
const SESSION_TOOLS = ['session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read']
const HOST_PATH_REFUSAL = "That path belongs to the Bot team's host; no Bot reads it."

// DSH's patch parser trims Unicode White_Space, including NEL and excluding BOM.
function trimPatchEnd(line) {
  let end = line.length
  while (end > 0 && /\p{White_Space}/u.test(line[end - 1])) end--
  return line.slice(0, end)
}
const trimPatchStart = line => line.replace(/^\p{White_Space}+/u, '')

function scanPatchHeaders(input) {
  let lines = trimPatchStart(trimPatchEnd(input)).split(/\r?\n/u)
  if (lines.length >= 4 && ['<<EOF', "<<'EOF'", '<<"EOF"'].includes(lines[0]) && lines.at(-1).endsWith('EOF')) {
    lines = lines.slice(1, -1)
  }
  const trim = line => trimPatchStart(trimPatchEnd(line))
  if (trim(lines[0]) !== '*** Begin Patch' || trim(lines.at(-1)) !== '*** End Patch') return undefined

  const paths = []
  let operation
  for (const line of lines.slice(1, -1)) {
    const endTrimmed = trimPatchEnd(line)
    // Leading spaces in an update mark context, even when the text looks like a header.
    const header = operation === 'Update File' ? endTrimmed : trimPatchStart(endTrimmed)
    const file = /^\*\*\* (Add File|Update File|Delete File): (.+)$/su.exec(header)
    if (file) {
      operation = file[1]
      paths.push(file[2])
    } else if (operation === 'Update File' && header.startsWith('*** Move to: ')) {
      paths.push(header.slice('*** Move to: '.length))
    } else if (operation === 'Update File' && (/^[ +-]/u.test(line) || line === '' || /^@@(?: |$)/u.test(header) || header === '*** End of File')) {
      continue
    } else if (operation !== 'Add File' || !line.startsWith('+')) {
      return undefined
    }
  }
  return paths
}

// Windows and macOS file systems ignore case.
const fold = text => (process.platform === 'linux' ? text : text.toLowerCase())
const overlap = (a, b) => within(a, b) || within(b, a)
const strings = value => (typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(strings) : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [])
// The same path as a shell writes it: forward slashes, and on Windows both drive forms.
const asShell = (path) => {
  const slashed = path.replace(/\\/g, '/')
  const drive = /^([a-z]):\//i.exec(slashed)
  return drive ? [slashed, `/${drive[1]}${slashed.slice(2)}`] : [slashed]
}

export function matchGlobSegment(pattern, value) {
  if (typeof pattern !== 'string' || typeof value !== 'string') return false
  const pLen = pattern.length
  const vLen = value.length
  let pi = 0
  let vi = 0
  let starIdx = -1
  let matchIdx = 0
  while (vi < vLen) {
    if (pi < pLen && pattern[pi] === '*') {
      starIdx = pi++
      matchIdx = vi
    } else if (pi < pLen && (pattern[pi] === '?' || pattern[pi] === value[vi])) {
      pi++
      vi++
    } else if (pi < pLen && pattern[pi] === '[') {
      const close = pattern.indexOf(']', pi + 1)
      if (close > pi + 1) {
        let body = pattern.slice(pi + 1, close)
        let neg = false
        if (body[0] === '!' || body[0] === '^') {
          neg = true
          body = body.slice(1)
        }
        const ch = value[vi]
        let matched = false
        for (let k = 0; k < body.length; k++) {
          if (k + 2 < body.length && body[k + 1] === '-') {
            if (ch >= body[k] && ch <= body[k + 2]) matched = true
            k += 2
          } else if (body[k] === ch) {
            matched = true
          }
        }
        if (matched !== neg) {
          pi = close + 1
          vi++
          continue
        }
      }
      if (starIdx !== -1) {
        pi = starIdx + 1
        vi = ++matchIdx
      } else return false
    } else if (starIdx !== -1) {
      pi = starIdx + 1
      vi = ++matchIdx
    } else return false
  }
  while (pi < pLen && pattern[pi] === '*') pi++
  return pi === pLen
}

const MAX_BRACE_ALTS = 64

export function globSegmentCouldMatch(patternSeg, targetSeg, state = { depth: 0, left: 128 }) {
  if (patternSeg === '**' || patternSeg === '*') return true
  if (!/[*?[\]{}]/.test(patternSeg)) return fold(patternSeg) === fold(targetSeg)
  const start = patternSeg.indexOf('{')
  const end = start === -1 ? -1 : patternSeg.indexOf('}', start + 1)
  if (start !== -1 && end > start) {
    const prefix = patternSeg.slice(0, start)
    const inside = patternSeg.slice(start + 1, end)
    const suffix = patternSeg.slice(end + 1)
    const alts = inside.split(',')
    if (state.depth >= 4 || inside.includes('{') || alts.length > MAX_BRACE_ALTS || alts.length > state.left) {
      return globSegmentCouldMatch(`${prefix}*${suffix}`, targetSeg, { depth: state.depth + 1, left: state.left })
    }
    state.left -= alts.length
    return alts.some(alt => globSegmentCouldMatch(`${prefix}${alt}${suffix}`, targetSeg, { depth: state.depth + 1, left: state.left }))
  }
  return matchGlobSegment(fold(patternSeg), fold(targetSeg))
}

export function globPathCouldMatch(patternSegs, targetSegs) {
  const m = patternSegs.length
  const n = targetSegs.length
  // dp[j] indicates patternSegs[0..i) can match targetSegs[0..j)
  let dp = new Array(n + 1).fill(false)
  dp[0] = true
  for (let i = 0; i < m; i++) {
    const pat = patternSegs[i]
    const next = new Array(n + 1).fill(false)
    if (pat === '**') {
      let seen = false
      for (let j = 0; j <= n; j++) {
        if (dp[j]) seen = true
        if (seen) next[j] = true
      }
    } else {
      for (let j = 0; j < n; j++) {
        if (dp[j] && globSegmentCouldMatch(pat, targetSegs[j])) next[j + 1] = true
      }
    }
    dp = next
    if (n > 0 && dp[n]) return true
  }
  // True if the pattern matches the target or any prefix directory of it.
  // Also track inside the loop whether any pattern prefix already matched the full target
  // (meaning the pattern descends into that private region).
  return dp.some(Boolean)
}

export function walkRealPosixSync(rawPath) {
  if (typeof rawPath !== 'string' || rawPath === '') return rawPath
  const normalized = rawPath.replace(/\\/g, '/')
  const winDrive = /^([a-z]:)\//i.exec(normalized)
  let root = ''
  let rest = normalized
  if (winDrive) {
    root = winDrive[1] + '/'
    rest = normalized.slice(3)
  } else if (normalized.startsWith('/')) {
    root = '/'
    rest = normalized.slice(1)
  }
  const parts = rest.split('/').filter(Boolean)
  let cur = root || '.'
  if (cur !== '.' && isAbsolute(cur)) {
    try { cur = realpathSync(cur) } catch {}
  }
  const stack = []
  let broken = false
  for (const part of parts) {
    if (part === '.') continue
    if (part === '..') {
      if (!broken && isAbsolute(cur)) {
        const next = dirname(cur)
        cur = next
        try { cur = realpathSync(cur) } catch {}
      } else if (stack.length > 0 && stack.at(-1) !== '..') {
        stack.pop()
      } else {
        stack.push('..')
      }
      continue
    }
    if (broken) {
      stack.push(part)
      continue
    }
    const candidate = cur === '.' ? part : join(cur, part)
    try {
      cur = realpathSync(candidate)
    } catch {
      broken = true
      stack.push(part)
    }
  }
  return stack.length === 0 ? resolve(cur) : resolve(cur, ...stack)
}

function splitCleanSegs(p) {
  return resolve(p).replace(/\\/g, '/').split('/').filter(Boolean).map(fold)
}

function isHostEnvBasename(name) {
  const low = name.toLowerCase()
  if (low === '.envrc' || low === '.vault-token' || low === '.credentials.yaml') return true
  return /^\.env(?:\..+)?$/.test(low) && !/^\.env\.(example|sample|template|dist)$/.test(low)
}

export async function hostOnlyTargets(path, { bases, homedir: homeFn = homedir, realBeyond }) {
  if (typeof path !== 'string' || path === '') return []
  const tilde = process.platform === 'win32' ? /^~(?=$|[\\/])/ : /^~(?=$|\/)/
  const expanded = tilde.test(path) ? homeFn() + path.slice(1) : path
  const rawPaths = isAbsolute(expanded) ? [expanded] : [...new Set(bases.filter(Boolean))].map(base => base + sep + expanded)
  const keys = await Promise.all(rawPaths.map(async (raw) => {
    const resolved = resolve(raw)
    const walked = walkRealPosixSync(raw)
    return [resolved, walked, await realBeyond(raw), await realBeyond(walked), await realBeyond(resolved)].map(fold)
  }))
  return [...new Set(keys.flat())]
}

export function install(rt) {
  const { ctx, state } = rt
  installPrivateForward(rt)
  let patchParser

  const isPrivate = id => rt.botOf(id)?.private === true
  const privateBots = () => Object.values(state.bots).filter(bot => bot.private === true)
  // Deleting a private Bot does not make the files and memory it leaves behind public.
  const protectedBots = () => [...new Map([...(state.privateArchives ?? []), ...privateBots()].map(bot => [bot.id, bot])).values()]
  const sessionsOf = bot => [...new Set([bot.id, ...(bot.sessionIds ?? [rt.chatOf(bot.id), ...(bot.segments ?? []).map(segment => segment.sessionId), ...rt.groupSessionsOf(bot.id)])])]
  const privatePathsKey = () => JSON.stringify(protectedBots().map(bot => [sessionsOf(bot), bot.workDir, bot.extraDirs, bot.archivePath]))
  const dataRoots = () => [rt.dshHome, rt.home, process.env.DS_BOT_USER_DSH_HOME?.trim()].filter(Boolean)

  // A path as it is and as the file system resolves it (segment-by-segment symlink
  // walk BEFORE collapsing `..`, plus realBeyond above missing files), folded.
  const spellings = async (path) => {
    const walked = walkRealPosixSync(path)
    const resolved = resolve(path)
    return [...new Set([
      fold(resolved),
      fold(walked),
      fold(await rt.realBeyond(path)),
      fold(await rt.realBeyond(walked)),
      fold(await rt.realBeyond(resolved)),
    ])]
  }

  // The Bot a call speaks for. A subagent speaks for the Bot at the root of its
  // parent chain, however many subagents sit between them.
  const callerOf = async (exec) => {
    const own = rt.selfOf(exec.agent?.id) ?? rt.selfOf(exec.agent?.session?.id)
    if (own !== undefined) return own
    let parent = exec.agent?.session?.header?.parentSession
    const seen = new Set()
    while (parent !== undefined && !seen.has(parent)) {
      seen.add(parent)
      const owner = rt.selfOf(parent)
      if (owner !== undefined) return owner
      const agent = await rt.resolveAgent(parent).catch(() => undefined)
      parent = agent?.session?.header?.parentSession
    }
    return undefined
  }

  // Where a private Bot keeps what must stay closed: its folder and its memory. Its
  // Sessions and its id are in file names under DSH's and the team's data.
  const regionPaths = bot => [
    bot.workDir,
    ...(bot.extraDirs ?? []),
    join(rt.home, 'memory', 'bots', bot.id),
    join(rt.home, 'browser-profiles', bot.id),
    join(rt.home, 'browser-downloads', bot.id),
    join(rt.home, 'secret-files', bot.id),
    join(rt.home, 'side', `${bot.id}.json`),
    join(rt.home, 'btw', bot.id),
    bot.archivePath,
  ].filter(Boolean)
  const regionsOf = async bot => (await Promise.all(regionPaths(bot).map(spellings))).flat()
  const sharedPaths = () => [
    rt.statePath,
    join(rt.home, 'chat-index.sqlite'),
    join(rt.home, 'chat-index.sqlite-wal'),
    join(rt.home, 'chat-index.sqlite-shm'),
    join(rt.home, 'usage.sqlite'),
    join(rt.home, 'usage.sqlite-wal'),
    join(rt.home, 'usage.sqlite-shm'),
    join(rt.home, 'inflight.json'),
    join(rt.home, 'wake.jsonl'),
    join(rt.home, 'learning', 'state.json'),
    join(rt.home, 'ocr.json'),
    join(rt.home, 'secrets.json'),
    ...[STORE_FILE, STORE_IMPORT, STORE_KEY, STORE_PENDING].map(name => join(rt.home, name)),
    join(rt.home, CONNECTOR_KEY),
    join(rt.home, 'vault-sources.json'),
    join(rt.home, 'vault-audit.jsonl'),
    join(rt.home, 'vault-audit.jsonl.1'),
    join(rt.home, 'memory', 'journal.jsonl'),
    join(rt.home, 'memory', 'journal.torn'),
    join(rt.home, 'memory', 'pending.json'),
    join(rt.home, 'logs', 'diagnostics.jsonl'),
  ].filter(Boolean)
  const sharedFiles = async () => (await Promise.all(sharedPaths().map(spellings))).flat()
  const protectedStorePath = (key, root) => within(key, root) && storeFileName(relative(root, key))

  // The result walker resolves and holds its own root. Reuse the private
  // regions before it opens an entry, including discovery by magic bytes.
  rt.resultReadAllowed = self => {
    const others = protectedBots().filter(bot => bot.id !== self)
    const needles = others.flatMap(sessionsOf).filter(Boolean).map(fold)
    const paths = [...sharedPaths(), ...others.flatMap(regionPaths)]
    const home = fold(resolve(rt.home))
    let canonicalHome = home
    try { canonicalHome = fold(realpathSync.native(rt.home)) } catch {}
    const closed = paths.flatMap(path => {
      const spelled = fold(resolve(path))
      try { return [spelled, fold(realpathSync.native(path))] } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [spelled]
        return [spelled, fold(dirname(spelled))]
      }
    })
    return path => {
      const key = fold(path)
      return !closed.some(region => within(key, region)) && !needles.some(id => key.includes(id))
        && !protectedStorePath(key, home) && !protectedStorePath(key, canonicalHome)
    }
  }

  const teamFolder = () => rt.teamFolder() ?? resolve(rt.defaultTeamFolder())
  const teamMemory = join(rt.home, 'memory', 'team')
  // The memory of deleted Bots and groups. What a private Bot left there is a region of
  // its own (archivePath) and is checked first; the rest was never closed, and the
  // memory of a Bot whose protection the user lifted is in it.
  const memoryArchive = join(rt.home, 'memory', 'archive')

  // The private Bot that `path` belongs to, other than `self`; undefined when it is open.
  // `search` is for tools that walk a folder: a folder that holds a closed one is closed
  // too, and so are the data folders, where the walk cannot be told which files to skip.
  async function ownerOfPath(path, { self, search = false, base, cache } = {}) {
    const bots = protectedBots()
    if (bots.length === 0) return undefined
    const rawTarget = base === undefined || isAbsolute(path) ? path : `${base}${sep}${path}`
    const getSpellings = cache?.getSpellings ?? spellings
    const getRegions = cache?.getRegions ?? regionsOf
    const getSharedFiles = cache?.getSharedFiles ?? sharedFiles
    const keys = await getSpellings(rawTarget)
    for (const bot of bots) {
      if (bot.id === self) continue
      const needles = sessionsOf(bot).map(fold)
      const regions = await getRegions(bot)
      for (const key of keys) {
        if (regions.some(region => within(key, region) || (search && within(region, key)))) return bot
        if (needles.some(needle => key.includes(needle))) return bot
      }
    }
    const other = bots.find(bot => bot.id !== self)
    for (const file of await getSharedFiles()) if (other !== undefined && keys.some(key => key.startsWith(file))) return other
    if (other !== undefined) {
      const ownBot = rt.botOf(self)
      const ownIds = ownBot === undefined ? [] : sessionsOf(ownBot).map(fold)
      const ownRegions = ownBot === undefined ? [] : await getRegions(ownBot)
      // A walk of the archive stays closed while a private Bot's memory is on its way
      // there: until the path is known, the walk cannot be told which folder to skip.
      const moving = search && bots.some(bot => bot.archiving === true)
      const open = [rt.workDirOf({ botId: self }), teamFolder(), teamMemory, moving ? undefined : memoryArchive, ...ownRegions].filter(Boolean)
      const folders = (await Promise.all(open.map(getSpellings))).flat()
      const roots = (await Promise.all(dataRoots().map(getSpellings))).flat()
      for (const key of keys) {
        if ((!search && ownIds.some(id => key.includes(id))) || folders.some(folder => within(key, folder))) continue
        // Direct reads are closed too, not only walks: an index, pending record or log
        // can hold the same private text without naming the Session in its file name.
        if (roots.some(root => within(key, root) || (search && within(root, key)))) return other
      }
    }
    return undefined
  }

  // Bounded glob-symlink walker: resolves symlinks inside searchable directory trees
  // so `*/secret` or `dir/**/*.env` cannot slip through a workspace symlink.
  const MAX_GLOB_WALK = 400
  async function walkGlobSymlinkTargets(startDir, maxDepth = 4) {
    const visited = new Set()
    const hits = []
    let count = 0
    const queue = [{ dir: resolve(startDir), depth: 0 }]
    while (queue.length > 0 && count < MAX_GLOB_WALK) {
      const { dir, depth } = queue.shift()
      if (depth > maxDepth || visited.has(dir)) continue
      visited.add(dir)
      let entries
      try { entries = readDirWithFallbackSync(dir) } catch { continue }
      for (const rawEntry of entries) {
        if (++count > MAX_GLOB_WALK) break
        const entry = direntKindSync(dir, rawEntry)
        const full = join(dir, entry.name)
        if (entry.isSymbolicLink) {
          hits.push(full)
          try {
            const target = realpathSync(full)
            hits.push(target)
          } catch {
            try {
              const link = readlinkSync(full)
              hits.push(isAbsolute(link) ? link : resolve(dir, link))
            } catch {}
          }
        } else if (entry.isDirectory && depth < maxDepth) {
          queue.push({ dir: full, depth: depth + 1 })
        }
      }
    }
    return hits
  }

  const isRootOrEmpty = p => !p || p === '/' || /^[a-z]:[\\/]?$/i.test(p)

  async function ownerOfGlob(pattern, { self, base, cache } = {}) {
    if (typeof pattern !== 'string' || pattern === '') return undefined
    const bots = protectedBots()
    if (bots.length === 0) return undefined
    const getRegions = cache?.getRegions ?? regionsOf
    const getSymlinkTargets = cache?.getSymlinkTargets ?? walkGlobSymlinkTargets
    const tilde = /^~(?=$|[\\/])/.test(pattern) ? homedir() + pattern.slice(1) : pattern
    const abs = isAbsolute(tilde) ? tilde : `${base ?? '.'}${sep}${tilde}`
    const prefix = abs.split(/[*?[{]/, 1)[0]
    const walkedPrefix = walkRealPosixSync(prefix)
    const cleanPrefix = resolve(prefix)
    const prefixHit = (!isRootOrEmpty(prefix) && !isRootOrEmpty(walkedPrefix)
      ? await ownerOfPath(walkedPrefix, { self, search: true, cache })
      : undefined)
      ?? (!isRootOrEmpty(prefix) && !isRootOrEmpty(cleanPrefix) && cleanPrefix !== walkedPrefix
        ? await ownerOfPath(cleanPrefix, { self, search: true, cache })
        : undefined)
    if (prefixHit) return prefixHit
    const rest = abs.slice(prefix.length)
    const joinRest = p => (rest === '' ? p : `${p}${prefix.endsWith('/') || prefix.endsWith('\\') ? '/' : ''}${rest}`)
    const candidates = [
      joinRest(walkedPrefix).replace(/\\/g, '/').split('/').filter(Boolean).map(fold),
      ...(cleanPrefix !== walkedPrefix ? [joinRest(cleanPrefix).replace(/\\/g, '/').split('/').filter(Boolean).map(fold)] : []),
    ]
    for (const bot of bots) {
      if (bot.id === self) continue
      const regions = await getRegions(bot)
      for (const region of regions) {
        const regSegs = splitCleanSegs(region)
        if (candidates.some(patSegs => globPathCouldMatch(patSegs, regSegs))) return bot
      }
    }
    if (!isRootOrEmpty(prefix) && !isRootOrEmpty(walkedPrefix) && prefix !== abs) {
      const startDir = existsDir(walkedPrefix) ? walkedPrefix : dirname(walkedPrefix)
      if (!isRootOrEmpty(startDir)) {
        const symlinks = await getSymlinkTargets(startDir)
        for (const linkTarget of symlinks) {
          const hit = await ownerOfPath(linkTarget, { self, search: true, cache })
          if (hit) return hit
        }
      }
    }
    return undefined
  }
  const existsDir = (p) => { try { return lstatSync(p).isDirectory() } catch { return false } }

  // Text a shell runs: a closed path anywhere in it closes the command, including
  // symlink-walked tokens and shell globs targeting closed private Bot regions.
  async function ownerInText(text, self, base) {
    const flat = fold(text.replace(/\\/g, '/'))
    const bots = protectedBots()
    const regionCache = new Map()
    const spellingCache = new Map()
    const symlinkWalkCache = new Map()
    let sharedFilesPromise
    const cache = {
      getRegions: bot => {
        let p = regionCache.get(bot.id)
        if (!p) regionCache.set(bot.id, p = regionsOf(bot))
        return p
      },
      getSharedFiles: () => (sharedFilesPromise ??= sharedFiles()),
      getSpellings: path => {
        let p = spellingCache.get(path)
        if (!p) spellingCache.set(path, p = spellings(path))
        return p
      },
      getSymlinkTargets: startDir => {
        const key = resolve(startDir)
        let p = symlinkWalkCache.get(key)
        if (!p) symlinkWalkCache.set(key, p = walkGlobSymlinkTargets(key))
        return p
      },
    }
    for (const bot of bots) {
      if (bot.id === self) continue
      const spelled = (await cache.getRegions(bot)).flatMap(asShell)
      if (spelled.some(region => flat.includes(region)) || sessionsOf(bot).some(id => flat.includes(fold(id)))) return bot
    }
    const other = bots.find(bot => bot.id !== self)
    for (const file of await cache.getSharedFiles()) if (other !== undefined && asShell(file).some(spelled => flat.includes(spelled))) return other
    // Check individual shell tokens for symlink traversal or wildcard globs into private Bot trees.
    const tokens = text.match(/(?:[^\s"';&|`$()<>]+|"[^"]*"|'[^']*')+/g) ?? []
    for (const rawTok of tokens) {
      const tok = unquote(rawTok)
      if (!tok) continue
      if (/[*?[\]{}]/.test(tok)) {
        if (/^\/\*+$/.test(tok) || /^[[\]{}]+$/.test(tok) || /^\{[^*?\\/]+\}$/.test(tok)) continue
        if (/\s/.test(tok) && !tok.includes('/') && !tok.includes('\\') && !tok.startsWith('~') && !tok.includes('..')) continue
        const hit = await ownerOfGlob(tok, { self, base, cache })
        if (hit) return hit
      } else if (tok.includes('/') || tok.includes('\\') || tok.startsWith('~') || tok.includes('..')) {
        const hit = await ownerOfPath(tok, { self, base, cache })
        if (hit) return hit
      }
    }
    return undefined
  }

  const closed = (bot, what) => new Error(`${bot.name} is a private Bot, and other Bots cannot reach its ${what}. Ask the user if ${bot.name} should share something.`)

  // What a private Bot sends out is shown to the user first, as the user sees it.
  async function approve(exec, { en, zh }) {
    const approval = ctx.get?.('approval')
    if (approval === undefined || exec.agent?.session === undefined) throw new Error('A private Bot needs the user\'s approval for this, and there is no way to ask for it here, so it was not done.')
    const outcome = await approval.request({
      agent: exec.agent,
      toolName: exec.name,
      ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
      reason: en,
      displayReason: { en, zh },
      ...(exec.signal ? { signal: exec.signal } : {}),
    })
    if (outcome === 'allowed-once') return
    throw new Error(outcome === 'rejected' ? 'The user did not allow it, so it was not done.'
      : outcome === 'cancelled' ? 'The approval was cancelled, so it was not done.'
        : 'The approval could not be answered, so it was not done.')
  }

  // The Bot a tool argument names, as the tools and the memory scopes read it.
  const botNamed = ref => (typeof ref === 'string' && ref !== '' ? rt.findBot(ref) ?? rt.findBot(unquote(ref)) : undefined)

  // Tools between Bots. A deliberate picture forward can reach a private Bot; other
  // messages cannot. Ordinary outbound messages are the user's to allow. A private Bot is no member of a group, which the
  // roster checks as the members are written.
  async function guardTeam(exec, self) {
    const args = exec.arguments ?? {}
    const target = (ref) => {
      const bot = botNamed(ref)
      return bot !== undefined && isPrivate(bot.id) && bot.id !== self ? bot : undefined
    }
    switch (exec.name) {
      case 'message_bot': {
        const bot = target(args.to)
        // Only an explicit picture forward may reach a private Bot. Its text still
        // needs the person's approval when the sender is private.
        const forwarding = Array.isArray(args.images) && args.images.length > 0
        if (bot && !forwarding) throw new Error(`Not sent: ${bot.name} is a private Bot, and other Bots cannot message it. Ask the user to pass it on.`)
        const to = botNamed(args.to)
        if (isPrivate(self) && to !== undefined) await approve(exec, { en: `Let ${rt.botOf(self).name} send this to ${to.name}?\n\n${String(args.message ?? '')}`, zh: `允许 ${rt.botOf(self).name} 把下面的内容发给 ${to.name} 吗？\n\n${String(args.message ?? '')}` })
        return
      }
      // Every Bot reads the shared capabilities, so saving one shares what is in it.
      case 'save_capability': {
        if (!isPrivate(self)) return
        const shown = JSON.stringify(args, null, 2)
        await approve(exec, { en: `Let ${rt.botOf(self).name} share this with the team?\n\n${shown}`, zh: `允许 ${rt.botOf(self).name} 把下面的内容共享给团队吗？\n\n${shown}` })
        return
      }
      case 'stop_bot': {
        const bot = target(args.bot)
        if (bot) throw closed(bot, 'turns')
        return
      }
      case 'attach_capability':
      case 'detach_capability': {
        const bot = target(args.bot)
        if (bot) throw closed(bot, 'capabilities')
        return
      }
      case 'update_bot': {
        const bot = target(args.bot)
        if (bot) throw closed(bot, 'settings')
        return
      }
      case 'recall':
      case 'remember':
      case 'forget': {
        const bot = target(args.scope)
        if (bot) throw closed(bot, 'memory')
        return
      }
      default:
    }
  }

  // A Session started under a private Bot is closed too, even when its own id is not in
  // the Bot's chat history. Walk the same parent chain as the caller check.
  async function ownerOfSession(id, self) {
    const bots = protectedBots()
    const owns = (sessionId, bot) => bot.id !== self && sessionsOf(bot).includes(sessionId)
    const direct = bots.find(bot => owns(id, bot))
    if (direct) return direct
    const seen = new Set([id])
    let current = id
    for (;;) {
      const agent = await rt.resolveAgent(current).catch(() => undefined)
      const parent = agent?.session?.header?.parentSession
      if (parent === undefined || seen.has(parent)) return undefined
      const owner = bots.find(bot => owns(parent, bot))
      if (owner) return owner
      seen.add(parent)
      current = parent
    }
  }

  // The file tools, the shell and the session search: where the path or text names a
  // closed place, the call fails before it runs.
  async function guardFiles(exec, self) {
    const args = exec.arguments ?? {}
    const folder = () => rt.sessionFolder(exec.agent?.session ?? exec.agent)
    const refuse = (bot) => { throw closed(bot, 'files') }
    const name = exec.name
    if (name in FILE_TOOLS) {
      const path = args[FILE_TOOLS[name]]
      if (typeof path !== 'string' || path === '') return
      const bot = await ownerOfPath(path, { self, base: folder() })
      if (bot) refuse(bot)
      // A private Bot's file changes stay in its own folder unless the user allows them.
      if (isPrivate(self) && WRITE_TOOLS.includes(name)) {
        const own = await spellings(rt.botOf(self).workDir)
        const base = folder()
        const target = await spellings(base === undefined || isAbsolute(path) ? path : `${base}${sep}${path}`)
        if (!target.every(key => own.some(root => within(key, root)))) await approve(exec, { en: `Let ${rt.botOf(self).name} change ${path}? It is outside its own folder.`, zh: `允许 ${rt.botOf(self).name} 修改 ${path} 吗？它在自己的文件夹之外。` })
      }
      return
    }
    if (SEARCH_TOOLS.includes(name)) {
      const where = typeof args.path === 'string' && args.path !== '' ? args.path : '.'
      const base = folder()
      const searchBase = isAbsolute(where) ? where : base === undefined ? where : `${base}${sep}${where}`
      const bot = await ownerOfPath(where, { self, search: true, base })
        ?? (typeof args.pattern === 'string' && (/^([a-z]:|[\\/]|~)/i.test(args.pattern) || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(args.pattern))
          ? await ownerOfPath(args.pattern.split(/[*?[{]/, 1)[0], { self, search: true, base: searchBase })
          : undefined)
        ?? (typeof args.pattern === 'string' ? await ownerOfGlob(args.pattern, { self, base: searchBase }) : undefined)
      if (bot) refuse(bot)
      // Also check symlinks reachable from the searched base directory so `*/file` cannot cross into a private Bot.
      const baseDir = base !== undefined && !isAbsolute(where) ? walkRealPosixSync(`${base}${sep}${where}`) : isAbsolute(where) ? walkRealPosixSync(where) : undefined
      const symTargets = baseDir !== undefined ? await walkGlobSymlinkTargets(baseDir) : []
      for (const linkTarget of symTargets) {
        const symBot = await ownerOfPath(linkTarget, { self, search: true })
        if (symBot) refuse(symBot)
      }
      return
    }
    if (SHELL_TOOLS.includes(name)) {
      const bot = await ownerInText(strings(args).join('\n'), self, folder())
      if (bot) refuse(bot)
      return
    }
    if ((name === 'subagent' || name === 'subagent_fork') && typeof args.cwd === 'string') {
      const bot = await ownerOfPath(args.cwd, { self, search: true, base: folder() })
      if (bot) refuse(bot)
      return
    }
    if (name === 'working_directory' && typeof args.cd === 'string') {
      const bot = await ownerOfPath(args.cd, { self, search: true, base: folder() })
      if (bot) refuse(bot)
      return
    }
    if (SESSION_TOOLS.includes(name)) {
      const asked = strings([args.session_id, args.session_ids, args.parent_session_ids])
      for (const id of asked) {
        const bot = await ownerOfSession(id, self)
        if (bot) refuse(bot)
      }
      // DSH scopes Session search to the caller's cwd. A subagent can have another cwd,
      // so an unfiltered search is closed too; explicit safe ids still narrow it.
      if (name === 'session_search' && args.session_ids === undefined && args.parent_session_ids === undefined) {
        const closedBot = protectedBots().find(found => found.id !== self)
        if (closedBot) throw closed(closedBot, 'Sessions')
      }
    }
  }

  async function guardHostOnly(exec) {
    const args = exec.arguments ?? {}
    const name = exec.name
    let paths
    if (Object.hasOwn(FILE_TOOLS, name)) paths = [args[FILE_TOOLS[name]]]
    else if (name === 'apply_patch' && typeof args.input === 'string') {
      const parser = await (patchParser ??= import('@deepseek-ai/dsh-fs-patch').catch(() => undefined))
      if (parser === undefined) paths = scanPatchHeaders(args.input)
      else {
        try {
          paths = parser.parsePatch(args.input).flatMap(op => op.kind === 'update' ? [op.path, op.moveTo] : [op.path])
        } catch (error) {
          if (!(error instanceof parser.PatchParseError)) throw error
        }
      }
      if (paths === undefined && (['wake.jsonl', CONNECTOR_KEY].some(file => fold(args.input).includes(file))
        || /secret-store(?:[.-]|$)/i.test(args.input))) throw refusal(HOST_PATH_REFUSAL)
    } else if (SEARCH_TOOLS.includes(name)) {
      paths = [name === 'grep' && !args.path ? '.' : args.path]
      if (name === 'glob' && typeof args.pattern === 'string') {
        const target = args.pattern.split(/[*?[{]/, 1)[0]
        const hasDotDot = /(?:^|[\\/])\.\.(?:$|[\\/])/.test(target)
        const patternHasDotDot = /(?:^|[\\/])\.\.(?:$|[\\/])/.test(args.pattern)
        if (/^(?:[a-z]:|[\\/]|~)/i.test(target)) paths.push(target)
        else if (hasDotDot || keyFileName(basename(fold(target))) || storeFileName(target) || isHostEnvBasename(basename(fold(target)))
          || /(?:^|[\\/])(?:secret-refs|secret-files|state\.lock|secrets\.lock)(?:$|[\\/])/i.test(target)) {
          paths.push(args.path ? `${args.path}${sep}${target}` : target)
        } else if (patternHasDotDot) {
          const stripped = args.pattern.replace(/^(?:[*?[\]{}]+[\\/])+/, '').split(/[*?[{]/, 1)[0]
          if (stripped !== '') paths.push(args.path ? `${args.path}${sep}${stripped}` : stripped)
        }
      }
    } else if (SHELL_TOOLS.includes(name)) {
      const shellText = strings(args).join(' ')
      const shellTokens = (shellText.match(/(?:[^\s"';&|`$()<>]+|"[^"]*"|'[^']*')+/g) ?? []).map(unquote).filter(Boolean)
      paths = shellTokens.filter(tok => tok.includes('/') || tok.includes('\\') || tok.startsWith('~') || tok.includes('..') || isHostEnvBasename(basename(tok)) || /secret-refs|secret-files|connector-key|secrets\.json/i.test(tok))
    }
    if (!paths?.some(path => typeof path === 'string' && path !== '')) return
    const caller = await callerOf(exec).catch(() => undefined)
    const session = exec.agent?.session ?? exec.agent
    const bases = [rt.sessionFolder(session), session?.header?.cwd]
    let keyHomes
    try { keyHomes = [rt.home, ...readConnectorKeyOrigins(rt.home)] } catch { throw refusal(HOST_PATH_REFUSAL) }
    const guardHomes = await Promise.all(keyHomes.map(async home => ({ home, paths: await spellings(home) })))
    const dshHomes = rt.dshHome ? await spellings(rt.dshHome) : []
    const homes = guardHomes[0].paths
    const isWriteAction = WRITE_TOOLS.includes(name) || name === 'apply_patch'
    for (const path of paths) {
      const targets = await hostOnlyTargets(path, { bases, homedir, realBeyond: rt.realBeyond })
      if (targets.some(key => homes.some(root => protectedStorePath(key, root)))) throw refusal(HOST_PATH_REFUSAL)
      if (targets.some((key) => {
        const base = basename(key)
        return homes.includes(dirname(key)) && (base === 'wake.jsonl' || /^wake\.jsonl\.[^\\/]+\.tmp$/.test(base)
          || base === 'state.lock' || base === 'secrets.lock' || isHostEnvBasename(base))
      })) throw refusal(HOST_PATH_REFUSAL)
      if (dshHomes.length > 0 && targets.some((key) => {
        const base = basename(key)
        return dshHomes.includes(dirname(key)) && (isHostEnvBasename(base) || base === '.credentials.yaml')
      })) throw refusal(HOST_PATH_REFUSAL)
      if (targets.some(key => homes.some((root) => {
        const refsRoot = fold(join(root, 'secret-refs'))
        const filesRoot = fold(join(root, 'secret-files'))
        const opFilesRoot = fold(join(root, 'secret-files', '_op'))
        if (within(key, refsRoot) || within(key, opFilesRoot)) return true
        if (key === filesRoot) return true
        if (within(key, filesRoot)) {
          if (isWriteAction) return true
          if (caller === undefined) return true
          const callerFilesRoot = fold(join(root, 'secret-files', caller))
          return !within(key, callerFilesRoot)
        }
        return false
      }))) throw refusal(HOST_PATH_REFUSAL)
      for (const { home, paths: roots } of guardHomes) {
        if (targets.some(key => roots.some(root => (dirname(key) === root && keyFileName(basename(key)))
          || within(key, join(root, CONNECTOR_KEY_ORIGINS))))) throw refusal(HOST_PATH_REFUSAL)
        if (!SEARCH_TOOLS.includes(name) || !targets.some(key => roots.some(root => within(root, key)))) continue
        const files = await readdir(home).catch(error => {
          if (error?.code === 'ENOENT') return []
          throw refusal(HOST_PATH_REFUSAL)
        })
        if (files.some(file => keyFileName(fold(file)) || (home === rt.home && (storeFileName(file) || isHostEnvBasename(file))))) {
          throw refusal(HOST_PATH_REFUSAL)
        }
        if (home === rt.home) {
          for (const sub of ['secret-refs', 'secret-files']) {
            if (!files.includes(sub)) continue
            const entries = await readdir(join(home, sub)).catch(() => [])
            if (sub === 'secret-refs' && entries.length > 0) throw refusal(HOST_PATH_REFUSAL)
            if (sub === 'secret-files' && entries.some(entry => entry !== caller)) throw refusal(HOST_PATH_REFUSAL)
          }
        }
      }
    }
  }

  // Before the tools' own hooks, so that a closed call never reaches a card they show.
  ctx.on('tools/execute', async (exec, next) => {
    await guardHostOnly(exec)
    if (protectedBots().length === 0) return next()
    const self = await callerOf(exec)
    await guardTeam(exec, self)
    await guardFiles(exec, self)
    return next()
  })

  // A folder that a private Bot's folder would overlap, or that overlaps one.
  async function privateClash(path, { except } = {}) {
    const keys = await spellings(path)
    for (const bot of protectedBots()) {
      if (bot.id === except) continue
      const dirs = [bot.workDir, ...(bot.extraDirs ?? [])].filter(Boolean)
      if (dirs.length === 0) continue
      const spelled = (await Promise.all(dirs.map(spellings))).flat()
      if (keys.some(key => spelled.some(dir => overlap(key, dir)))) return bot
    }
    return undefined
  }

  // Checks a change of `private` or of the folder(s) of a Bot before it is written. A
  // private Bot's folder is no other Bot's, no group's and not the team workspace —
  // a member's own pick in a group counts as that member's folder — because DSH
  // cannot be told which files of a shared folder to hide.
  async function checkChange(bot, { flag, moving, workDir, extraDirs }) {
    const makes = flag === undefined ? bot.private === true : flag
    const dir = moving ? workDir : bot.workDir
    const extras = extraDirs !== undefined ? extraDirs : (bot.extraDirs ?? [])
    const ownDirs = [dir, ...extras].filter(Boolean)
    if (!makes) {
      if (moving || extraDirs !== undefined) {
        for (const candidate of ownDirs) {
          const clash = await privateClash(candidate, { except: bot.id })
          if (clash) throw refusal(`${candidate} is in or around the folder of ${clash.name}, a private Bot, so ${bot.name} cannot work there`)
        }
      }
      return
    }
    if (rt.isChief(bot.id) || (state.positions !== 1 && rt.isMain(bot.id))) throw refusal(`${bot.name} is the chief of staff, so it cannot be private`)
    if (dir === undefined) throw refusal(`${bot.name} needs a folder of its own to be private`)
    if (Object.values(state.rooms).some(room => room.members.includes(bot.id))) throw refusal(`${bot.name} is in a group chat, where every member reads what is said. Remove it from its groups first`)
    for (const candidate of ownDirs) {
      const clash = await privateClash(candidate, { except: bot.id })
      if (clash) throw refusal(`${candidate} is in or around the folder of ${clash.name}, a private Bot, so ${bot.name} cannot work there`)
    }
    const keys = (await Promise.all(ownDirs.map(spellings))).flat()
    const others = [
      ['the team workspace', teamFolder()],
      ...Object.values(state.bots).filter(other => other.id !== bot.id).flatMap(other =>
        [other.workDir, ...(other.extraDirs ?? [])].filter(Boolean).map(p => [`the folder of ${other.name}`, p])),
      ...Object.values(state.rooms).flatMap(room =>
        [room.workDir, ...(room.extraDirs ?? [])].filter(Boolean).map(p => [`the folder of "${room.name}"`, p])),
      ...Object.values(state.rooms).flatMap(room => Object.entries(room.memberDirs ?? {})
        .filter(([member, memberDir]) => room.members.includes(member) && memberDir !== null)
        .map(([member, memberDir]) => [`the folder of ${rt.botOf(member)?.name ?? 'a member'} in "${room.name}"`, memberDir])),
    ]
    for (const [what, path] of others) {
      const spelled = await spellings(path)
      if (keys.some(key => spelled.some(other => overlap(key, other)))) throw refusal(`${dir} is in or around ${what}, so ${bot.name} cannot be private there. Give it a folder of its own`)
    }
    if (rt.isChief(bot.id) || (state.positions !== 1 && rt.isMain(bot.id))) throw refusal(`${bot.name} is the chief of staff, so it cannot be private`)
  }

  const checkNoPrivate = (ids) => {
    const found = ids.map(id => rt.botOf(id)).find(bot => bot?.private === true)
    if (found) throw refusal(`${found.name} is a private Bot and cannot be in a group chat: what is said in a group is read by every member`)
  }

  // Deleting a private Bot keeps its places closed (see roster.js deleteBot); only the
  // user opens them again, one Bot at a time. The files stay where they are.
  async function releaseArchive(id) {
    const kept = state.privateArchives ?? []
    const archived = kept.find(entry => entry.id === id)
    if (!archived) throw refusal('Nothing kept closed for this Bot')
    state.privateArchives = kept.filter(entry => entry.id !== id)
    await rt.save()
    for (const sessionId of archived.sessionIds ?? []) rt.purgeTaint?.(sessionId)
  }

  // What the settings list shows. Session ids stay on the host.
  const archivesView = () => (state.privateArchives ?? []).map(({ id, name, workDir }) => ({ id, name, ...(workDir === undefined ? {} : { workDir }) }))

  Object.assign(rt, { isPrivate, privateClash, privatePathOwner: ownerOfPath, privatePathsKey, checkPrivacyChange: checkChange, checkNoPrivate, releaseArchive, archivesView })
}
