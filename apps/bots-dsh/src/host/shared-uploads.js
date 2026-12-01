// Store-backed copies belong to the Bot a picture was sent to, never to the team.
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, readdir, realpath, stat, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { HISTORY_PAGES_MAX } from './constants.js'
import { refusal } from './refusal.js'

const MAX_BYTES = 64 * 1024 * 1024
const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg',
  'image/webp': 'webp', 'image/gif': 'gif' }
const FILE_TOOLS = { read: 'file_path', write: 'file_path', edit: 'file_path', read_image: 'file_path', str_replace_editor: 'path' }
const SEARCH_TOOLS = ['glob', 'grep']
const SHELL_TOOLS = ['bash', 'pwsh', 'terminal_open', 'terminal_send']
const ACP_COPY = /\.automagik\/uploads\/([a-f0-9]{64})(?:\/|$)/gi
const STORE_OBJECT = /(?:(?<![^/\s=;&|<>()])file-)?objects\/([a-f0-9]{2})\/([a-f0-9]{62,64})(?![a-f0-9])/gi
const strings = value => (typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(strings) : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [])
const hexOf = ref => /^sha256:[a-f0-9]{64}$/.test(ref?.attachmentId) ? ref.attachmentId.slice(7) : undefined
// Windows and macOS file systems ignore case, so a Bot's id does too (private-bots.js folds
// them the same way); on linux two names in different case are two different folders.
const fold = text => (process.platform === 'linux' ? text : text.toLowerCase())
// resolve() collapses `name/../` for the path tools; shell text goes through the same collapse,
// one shell word at a time: the segment before `..` cannot reach across whitespace or a delimiter.
const parentSegment = /\/(?!\.\.?(?=$|[\s/;&|#<>()]))[^\s/;&|#<>()]+\/\.\.(?=$|[\s/;&|#<>()])/g
const collapse = text => {
  let flat = text
  for (let next = flat.replace(parentSegment, ''); next !== flat; next = flat.replace(parentSegment, '')) flat = next
  return flat
}
// The words a shell command spells out that look like a path. The check that uses them is
// best effort, not a fence: a word carrying a shell character is left alone, so a path the
// shell builds or expands ($VAR, $(...), a glob, ~), a folder the command changes into
// first, and a file a script opens are known misses. Only the words written out are resolved.
const shellPathWord = /[\\/]/
const shellExpanded = /[$`(){}[\]*?~]/
// Shell-style words: quotes group, and on POSIX a backslash escapes the next character, so a
// quoted or escaped path with spaces stays one word. Unquoted whitespace or a command
// separator ends a word.
const shellWords = text => {
  const words = []
  let word = ''
  let quote = ''
  const end = () => { if (word !== '') words.push(word); word = '' }
  for (let at = 0; at < text.length; at++) {
    const char = text[at]
    if (quote === "'") {
      if (char === "'") quote = ''
      else word += char
    } else if (quote === '"') {
      if (char === '"') quote = ''
      else if (char === '\\' && process.platform !== 'win32' && at + 1 < text.length) word += text[++at]
      else word += char
    } else if (char === "'" || char === '"') {
      quote = char
    } else if (char === '\\' && process.platform !== 'win32') {
      if (at + 1 < text.length) word += text[++at]
    } else if (/[\s;&|<>]/.test(char)) {
      end()
    } else {
      word += char
    }
  }
  end()
  return words
}
// A flag keeps its value as a path too, so --file=<path> is checked like the path itself.
const shellFlagValue = word => /^-+[^=]+=/.test(word) ? [word, word.slice(word.indexOf('=') + 1)] : [word]
const shellPaths = text => shellWords(text).flatMap(shellFlagValue)
  .map(word => word.replace(/\\/g, '/'))
  .filter(word => shellPathWord.test(word) && !shellExpanded.test(word) && !word.includes('://'))

// File grants use only simple shell words with an unambiguous spelling across shells.
const simpleShellLine = /^[ \t]*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"']+)(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"']+))*[ \t]*$/
const shellLiteralWords = text => simpleShellLine.test(text) && !shellExpanded.test(text) && !/[\\!%#;&|<>\p{Cc}]/u.test(text)
  ? shellWords(text) : []

function withoutPresentedPath(text, path) {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const suffix = String.raw`(?:[ \t]*(?::\d+(?:[:–-]\d+)*|\((?:lines?[ \t]+)?\d+(?:[–-]\d+)?\)))?[ \t:,.!?;)\]>]*$`
  const reference = new RegExp(`(^|[\\s(\\[<])(?:(?:"${escaped}"|'${escaped}'|\`${escaped}\`)(?=[\\s:,.!?;)\\]>]|$)|${escaped}(?=${suffix}))`, 'g')
  return text.replace(reference, '$1')
}

export function uploadLeaf(ref, kind) {
  const name = ref.name ?? (kind === 'image' ? `image.${extensions[ref.mediaType]}` : 'file')
  return typeof name === 'string' && name !== '' && name !== '.' && name !== '..' &&
    !/[\\/]/.test(name) && !name.includes('\0') ? name : 'file'
}

// Only these durable sources convey a picture. Copies and path text convey no authority.
export function pictureGrant(rt, message, bot) {
  const source = message?.source
  if (message?.role !== 'user' || source?.handoff) return undefined
  if (source?.kind === 'user' || source?.kind === 'retry') return 'user'
  if (source?.kind !== 'bot' || source.form !== 'relay') return undefined
  if (source.role === 'room' && source.roomId) return bot?.private === true ? undefined : 'room'
  const sender = rt.botOf?.(source.senderSessionId)
  if (source.forwarded?.v === 1 && sender) return 'forward'
  return undefined
}

export function uploadOsText(name, folder) {
  return `${JSON.stringify(name)} could not be saved as a file for you: the operating system refused access to ${JSON.stringify(folder)}. Tell the user to allow Automagik to use that folder (on macOS: System Settings > Privacy & Security > Files and Folders, or Full Disk Access; elsewhere, make the folder writable for their user).`
}
const displayName = name => typeof name === 'string' && name.replace(/\p{Cc}/gu, '').slice(0, 120) || 'unnamed picture'

async function bounded(work, signal) {
  signal.throwIfAborted()
  let stop
  const cancelled = new Promise((_, reject) => {
    stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
  })
  try { return await Promise.race([Promise.resolve().then(work), cancelled]) } finally {
    signal.removeEventListener('abort', stop)
  }
}

async function directory(path, create = false, remember) {
  let made = false
  if (create) {
    try { await mkdir(path, { mode: 0o700 }); made = true } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  const stat = await lstat(path, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe upload directory.')
  if (made) remember?.(path, stat)
}
async function ignore(folder, remember) {
  let file
  const path = join(folder, '.gitignore')
  try {
    file = await open(path, 'wx', 0o600)
    await file.writeFile('*\n')
    if (remember) remember(path, await file.stat({ bigint: true }))
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const stat = await lstat(path)
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe upload ignore file.')
  } finally { await file?.close() }
}
async function same(path, written) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.ino !== written.ino || stat.dev !== written.dev) throw new Error('Upload copy changed.')
}
async function removeOwn(path, created) {
  if (!created) return
  try {
    const stat = await lstat(path)
    if (stat.isFile() && stat.ino === created.ino && stat.dev === created.dev) await unlink(path)
  } catch (error) { if (error.code !== 'ENOENT') throw error }
}

export function install(rt) {
  const { ctx } = rt
  const granted = new Map()
  const historyImages = new Map()
  const pending = new Map()
  const owner = id => rt.botOfSession(id)
  const workingFolder = (sessionId, bot) => rt.workDirOf({ botId: bot.id, roomId: rt.groupOwners?.get(sessionId)?.roomId }) ?? rt.teamFolder()
  async function regionFor(sessionId) {
    const bot = owner(sessionId)
    if (!bot || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(bot.id)) return undefined
    const folder = workingFolder(sessionId, bot)
    if (typeof folder !== 'string' || !isAbsolute(folder)) return undefined
    return join(await realpath(folder), '.automagik', 'bots', bot.id, 'uploads')
  }
  function grantedTo(sessionId) {
    const bot = owner(sessionId)
    if (!bot) return undefined
    if (!granted.has(bot.id)) granted.set(bot.id, new Set())
    return granted.get(bot.id)
  }
  async function checkDirectories(region, hex, create = false) {
    const folder = resolve(region, '../../../..')
    await directory(folder)
    let at = folder
    for (const part of ['.automagik', 'bots', region.split(/[\\/]/).at(-2), 'uploads', hex]) {
      at = join(at, part)
      await directory(at, create, rt.rememberReviewUpload)
      if (create && (part === 'bots' || part === 'uploads')) await ignore(at, rt.rememberReviewUpload)
    }
    if (await realpath(at) !== at) throw new Error('Unsafe upload directory.')
  }
  async function holds(botId, hex) {
    if (!/^[a-f0-9]{64}$/.test(hex)) return false
    try {
      const region = await regionFor(rt.chatOf(botId))
      if (!region) return false
      await checkDirectories(region, hex)
      for (const name of await readdir(join(region, hex))) {
        if (name.startsWith('.upload-')) continue
        try {
          if (await existing(join(region, hex, name), { attachmentId: `sha256:${hex}` })) return true
        } catch { /* A bad entry cannot hide a verified copy beside it. */ }
      }
      return false
    } catch { return false }
  }
  async function existing(path, ref, signal) {
    let file
    try {
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0))
      const stat = await file.stat({ bigint: true })
      if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(MAX_BYTES) || (ref.bytes !== undefined && stat.size !== BigInt(ref.bytes))) throw new Error('Unsafe upload copy.')
      const hash = createHash('sha256')
      for await (const chunk of file.createReadStream({ autoClose: false, signal })) hash.update(chunk)
      if (`sha256:${hash.digest('hex')}` !== ref.attachmentId) throw new Error('Upload copy has different bytes.')
      const seen = await lstat(path, { bigint: true })
      const after = await file.stat({ bigint: true })
      if (seen.dev !== stat.dev || seen.ino !== stat.ino || after.ctimeNs !== stat.ctimeNs || after.nlink !== 1n) throw new Error('Upload copy changed.')
      return after
    } catch (error) {
      if (error.code === 'ENOENT') return false
      throw error
    } finally { await file?.close() }
  }
  async function writeCopy(ref, opts, region, path, signal) {
    const hex = hexOf(ref)
    let file, temp, created, written, published
    try {
      signal.throwIfAborted()
      await checkDirectories(region, hex, true)
      if (await existing(path, ref, signal)) {
        if (await regionFor(opts.sessionId) !== region) throw new Error('Upload owner moved.')
        return { path }
      }
      temp = join(dirname(path), `.upload-${randomUUID()}`)
      await checkDirectories(region, hex)
      file = await open(temp, 'wx', 0o600)
      created = await file.stat()
      let data = opts.data
      if (data === undefined) {
        const typed = { attachmentId: ref.attachmentId, bytes: ref.bytes, mediaType: ref.mediaType, width: ref.width, height: ref.height }
        const stored = await bounded(() => ctx.get('attachments').readImage(typed, signal), signal).catch(error => {
          throw Object.assign(new Error('DSH image store read failed', { cause: error }), { storeCode: error.code })
        })
        if (!(stored?.data instanceof Uint8Array) || ['attachmentId', 'bytes', 'mediaType', 'width', 'height'].some(key => stored.ref?.[key] !== ref[key])) throw new Error('Image reference changed.')
        data = stored.data
      }
      if (!(data instanceof Uint8Array) || data.byteLength !== ref.bytes || createHash('sha256').update(data).digest('hex') !== hex) throw new Error('Upload integrity verification failed.')
      signal.throwIfAborted()
      await file.writeFile(data)
      await file.chmod(0o444)
      written = await file.stat()
      await file.close()
      file = undefined
      await checkDirectories(region, hex)
      if (await regionFor(opts.sessionId) !== region) throw new Error('Upload owner moved.')
      signal.throwIfAborted()
      if (!await existing(path, ref, signal)) {
        await checkDirectories(region, hex)
        signal.throwIfAborted()
        await same(temp, written)
        let linked = false
        try {
          await link(temp, path)
          linked = true
          await same(path, written)
          published = true
        } catch (error) {
          if (linked) await removeOwn(path, created)
          if (error.code !== 'EEXIST') throw error
          if (!await existing(path, ref, signal)) throw new Error('Upload copy changed.')
        }
      }
    } finally {
      await file?.close()
      if (temp) await removeOwn(temp, created)
    }
    // The temporary hard link is gone before nlink is checked.
    const verified = await existing(path, ref, signal)
    if (!verified) throw new Error('Upload copy disappeared.')
    if (published && verified.dev === BigInt(written.dev) && verified.ino === BigInt(written.ino)) {
      rt.rememberReviewUpload?.(path, verified)
    }
    return { path }
  }
  async function save(ref, opts = {}) {
    let folder, bot
    try {
      bot = owner(opts.sessionId)
      if (!bot) return { error: 'other', folder }
      folder = workingFolder(opts.sessionId, bot)
      const hex = hexOf(ref)
      if (!hex || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0 || ref.bytes > MAX_BYTES) return { error: 'other', folder }
      const signal = AbortSignal.any([...(opts.signal ? [opts.signal] : []), AbortSignal.timeout(10_000)])
      return await bounded(async () => {
        const region = await regionFor(opts.sessionId)
        if (!region) return { error: 'other', folder }
        const path = join(region, hex, uploadLeaf({ ...ref, name: opts.name ?? ref.name }, 'image'))
        if (!pending.has(path)) {
          const work = writeCopy({ ...ref }, opts, region, path, signal).catch(error => {
            if (error.storeCode) {
              rt.warn('ds-bot: DSH image store read failed: %s', error.storeCode)
              return { error: 'store', code: error.storeCode }
            }
            if (['EACCES', 'EPERM', 'EROFS'].includes(error?.code)) {
              rt.warn('ds-bot: upload %s not saved for %s: the system refused access to %s', hex.slice(0, 12), bot.id, folder)
              return { error: 'os', folder }
            }
            rt.warn('ds-bot: upload %s not saved for %s', hex.slice(0, 12), bot.id)
            return { error: 'other', folder }
          }).finally(() => pending.delete(path))
          pending.set(path, work)
        }
        return pending.get(path)
      }, signal)
    } catch (error) {
      if (['EACCES', 'EPERM', 'EROFS'].includes(error?.code)) {
        rt.warn('ds-bot: upload %s not saved for %s: the system refused access to %s', hexOf(ref)?.slice(0, 12), bot?.id, folder)
        return { error: 'os', folder }
      }
      return { error: 'other', folder }
    }
  }
  async function withPaths(messages, sessionId, provider, signal) {
    const bot = owner(sessionId)
    if (!bot) return messages
    const seen = historyImages.get(bot.id) ?? new Set()
    historyImages.set(bot.id, seen)
    for (const message of messages) {
      for (const block of Array.isArray(message.content) ? message.content : []) {
        const hex = block?.type === 'image' && hexOf(block.attachment)
        if (hex) seen.add(hex)
      }
    }
    if (provider === 'hermes-remote') return messages
    let changed = false
    const result = []
    for (const message of messages) {
      const grant = pictureGrant(rt, message, bot)
      if (!grant || !Array.isArray(message.content)) { result.push(message); continue }
      const content = []
      for (let i = 0; i < message.content.length; i++) {
        const block = message.content[i]
        content.push(block)
        const hex = block?.type === 'image' && hexOf(block.attachment)
        if (!hex) continue
        grantedTo(sessionId).add(hex)
        const saved = await save(block.attachment, { sessionId, signal })
        if (provider?.startsWith('local-') || (provider?.startsWith('acp-') && grant !== 'forward')) continue
        const next = message.content[i + 1]
        if (next?.type === 'text' && next.text.startsWith('[Saved picture sha256:')) continue
        const name = displayName(block.attachment.name)
        const text = saved.path ? `your read-only copy of ${JSON.stringify(name)} at ${JSON.stringify(saved.path)}. Your file tools can open it; to change it, make a new file in your working folder.`
          : saved.error === 'os' ? uploadOsText(name, saved.folder)
            : saved.error === 'store' ? `DSH's image store could not be read (${saved.code}).` : undefined
        if (text) content.push({ type: 'text', text: `[Saved picture sha256:${hex.slice(0, 12)}: ${text}]` })
      }
      if (content.length !== message.content.length) { changed = true; result.push({ ...message, content }) }
      else result.push(message)
    }
    return changed ? result : messages
  }

  async function uploadRootOf(id, session, signal) {
    try {
      // ACP copies into the recorded cwd, which can differ from today's workspace.
      const header = (id === session?.id ? session.header : undefined) ?? ctx.sessions?.get?.(id)?.header
        ?? (await ctx.get?.('sessionPersistence')?.stat?.(id, { signal }))?.header
      const cwd = header?.cwd
      if (typeof cwd === 'string' && isAbsolute(cwd)) return join(await realpath(cwd), '.automagik', 'uploads')
    } catch { /* Without a recorded root the file can still identify its store object. */ }
    return undefined
  }

  // Reading a stored picture or file already in this Bot's history is not a new forward
  // or edit grant. Include offloaded images and earlier parts after a restart.
  async function inOwnHistory(botId, sessionId, hex, signal, kind, session) {
    if (kind === 'image' && historyImages.get(botId)?.has(hex)) return true
    if (kind === 'file') signal?.throwIfAborted()
    if (!rt.eventsBackwards) return false
    const ids = new Set([sessionId, ...(rt.partsOf?.(botId) ?? []).map(part => part.sessionId)])
    const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(10_000)])
    try {
      return await bounded(async () => {
        const copies = new Set()
        let foundFile = false
        for (const id of ids) {
          deadline.throwIfAborted()
          const leaves = new Set()
          try {
            for await (const event of rt.eventsBackwards(id, deadline, HISTORY_PAGES_MAX)) {
              deadline.throwIfAborted()
              const message = event.type === 'user/message' ? event.data
                : kind === 'image' && event.type === 'tool/result' ? event.data?.message : undefined
              if (kind === 'image') {
                if (message?.content?.some(block => block?.type === 'image' && hexOf(block.attachment) === hex)) return true
                continue
              }
              for (const block of message?.content ?? []) {
                if (block?.type === 'file' && hexOf(block.attachment) === hex) leaves.add(uploadLeaf(block.attachment, 'file'))
              }
            }
          } catch (error) {
            // Keep the picture lookup's existing failure behavior. A failed file lookup
            // in one session still leaves the verified Bot's other parts to check.
            if (kind === 'image') throw error
            deadline.throwIfAborted()
            continue
          }
          if (leaves.size > 0) {
            foundFile = true
            const root = await uploadRootOf(id, session, deadline)
            if (root !== undefined) for (const leaf of leaves) copies.add(join(root, hex, leaf))
          }
        }
        deadline.throwIfAborted()
        return kind === 'file' && foundFile ? copies : false
      }, deadline)
    } catch {
      if (kind === 'file') signal?.throwIfAborted()
      return false
    }
  }

  // This is a tool-level guard, like private Bots. It does not inspect tools a coding agent
  // runs itself; the text it does see is checked as written and collapsed the way resolve()
  // collapses the path tools, and shell commands get a best-effort check of the path words
  // they spell out (see shellPaths), which is not a fence either.
  ctx.on('tools/execute', async (exec, next) => {
    const session = exec.agent?.session ?? exec.agent
    const sessionId = session?.id ?? exec.agent?.id
    const caller = rt.botOfSession(sessionId, exec.agent)
    if (!caller) return next()
    // One history walk per hex and kind for this call, however many spellings of the path are checked.
    const walked = new Map()
    const inHistory = (hex, kind) => {
      const key = `${kind}:${hex}`
      if (!walked.has(key)) walked.set(key, inOwnHistory(caller.id, sessionId, hex, exec.signal, kind, session))
      return walked.get(key)
    }
    const args = exec.arguments ?? {}
    const folder = rt.sessionFolder(session)
    let usedFilePermit = false
    const normalize = text => text.replace(/\\/g, '/').replace(/\/+/g, '/')
      .replace(/\/(?:\.\/)+/g, '/')
    const flatten = text => normalize(text.replace(/["']/g, ''))
    const raw = strings(args).join('\n')
    // A newline inside an argument cannot terminate a literal path.
    const literalValue = value => value.replaceAll('\n', '\0')
    const closed = () => { throw refusal(`That picture was not sent to ${caller.name}, so it cannot open it. Ask the user to send it here, or ask the Bot that has it to forward it.`) }
    const closedFolder = () => { throw refusal(`That is another Bot's own folder, which ${caller.name} does not open. Ask the user, or that Bot, to share what you need.`) }
    // A case variant names the same Bot on a case-insensitive host; rt.botOf is a plain lookup.
    const botOfId = id => rt.botOf?.(id) ?? (process.platform === 'linux' ? undefined
      : Object.values(rt.state?.bots ?? {}).find(bot => fold(bot.id) === fold(id)))
    // Another Bot's own folder gets the folder words, with this shell check's limit: it is
    // best effort, not a fence.
    const closedShell = () => {
      throw refusal(`That is another Bot's own folder, which ${caller.name} does not open. Ask the user, or that Bot, to share what you need. Shell commands get a best-effort path check, not a fence: a path a command builds, a variable or glob it expands, or a file a script opens can still reach it.`)
    }
    // Before a shell command runs, real-path every word that looks like a path, from the
    // folder the command runs in. See shellPaths for the known misses: best effort, not a fence.
    async function checkShellPaths() {
      if (!SHELL_TOOLS.includes(exec.name)) return
      // The folder as the file system has it: a link in the folder's own path is the same
      // folder for the command, so only a link inside a word can hide where a path leads.
      const base = rt.realBeyond ? await rt.realBeyond(folder ?? '.') : folder ?? '.'
      for (const word of shellPaths(raw)) {
        const absolute = resolve(base, word)
        const real = rt.realBeyond ? await rt.realBeyond(absolute) : absolute
        // With no link followed, the text check below sees exactly this path, as written and
        // collapsed; this check adds only where a link hid the target from that text.
        if (flatten(real) === flatten(absolute)) continue
        for (const found of flatten(real).matchAll(/\.automagik\/bots\/([A-Za-z0-9._-]+)(?![A-Za-z0-9._-])/gi)) {
          if (fold(found[1]) === fold(caller.id) || botOfId(found[1]) === undefined) continue
          closedShell()
        }
      }
    }
    await checkShellPaths()
    async function allowsCopy(path, base, hex, leaf) {
      if (!leaf || path.includes('\0') || path.split('/').includes('..') || (!isAbsolute(path) && !isAbsolute(base ?? ''))) return false
      const absolute = resolve(base ?? '.', path)
      const cwd = await realpath(resolve(absolute, '../../../..')).catch(() => undefined)
      if (cwd === undefined) return false
      const expected = join(cwd, '.automagik', 'uploads', hex, leaf)
      const real = await realpath(absolute).catch(() => undefined)
      if (real !== expected) return false
      if (!(await lstat(absolute).catch(() => undefined))?.isFile()) return false
      const copies = await inHistory(hex, 'file')
      exec.signal?.throwIfAborted()
      return copies !== false && copies.has(expected)
    }
    async function inspect(flat, literal, base) {
      // The bots root holds both a Bot's own folder, which is private, and the team's own
      // files and shared working folders (the state file, the registry, the workspace), which
      // are not. Only a Bot's own id is closed; matching every name under the root refused
      // commands that merely named a shared path, the Bot's own workspace included.
      for (const found of flat.matchAll(/\.automagik\/bots\/([A-Za-z0-9._-]+)(?![A-Za-z0-9._-])/gi)) {
        if (fold(found[1]) === fold(caller.id) || botOfId(found[1]) === undefined) continue
        closedFolder()
      }
      const copies = [...flat.matchAll(ACP_COPY)]
      const literalCopies = literal === flat ? copies : [...literal.matchAll(ACP_COPY)]
      for (const [index, found] of copies.entries()) {
        const hex = found[1].toLowerCase()
        if (await holds(caller.id, hex)) continue
        // A digest directory can contain separately named copies. A file grant is
        // proof for its leaf only, and quote stripping must not change that leaf.
        const copy = literalCopies.length === copies.length ? literalCopies[index] : undefined
        const leaf = copy?.[0] === found[0] && found[0].endsWith('/')
          ? literal.slice(copy.index + copy[0].length).match(/^[^/\n]+(?=\n|$)/)?.[0] : undefined
        const path = leaf && literal.slice(literal.lastIndexOf('\n', copy.index - 1) + 1, copy.index + copy[0].length + leaf.length)
        if (!path || !await allowsCopy(path, base, hex, leaf)) closed()
        usedFilePermit = true
      }
      const objects = [...flat.matchAll(STORE_OBJECT)]
      const literalObjects = literal === flat ? objects : [...literal.matchAll(STORE_OBJECT)]
      for (const [index, found] of objects.entries()) {
        const hex = (found[2].length === 64 ? found[2] : found[1] + found[2]).toLowerCase()
        if (await holds(caller.id, hex)) continue
        const object = literalObjects.length === objects.length ? literalObjects[index] : undefined
        const afterObject = object && literal[object.index + object[0].length]
        if (found[0].toLowerCase() === `file-objects/${hex.slice(0, 2)}/${hex}` &&
            object?.[0] === found[0] && (afterObject === undefined || afterObject === '\n') &&
            await inHistory(hex, 'file')) {
          usedFilePermit = true
          continue
        }
        if (!await inHistory(hex, 'image')) closed()
      }
    }
    async function check(text, literal = literalValue(text), base = folder) {
      const flat = flatten(text)
      const exact = process.platform !== 'win32' && literal.includes('\\') ? '' : normalize(literal)
      // As written first, so a later `..` can never erase a path already in the text; then
      // collapsed, so a parent segment that hides one is revealed the way a shell runs it.
      await inspect(flat, exact, base)
      const collapsed = collapse(flat)
      if (collapsed !== flat) await inspect(collapsed, exact === collapse(exact) ? exact : '', base)
    }
    async function checkPath(path, literal = true) {
      if (typeof path !== 'string' || !path) return undefined
      const absolute = resolve(folder ?? '.', path)
      const located = (isAbsolute(path) || isAbsolute(folder ?? '')) && !normalize(path).split('/').includes('..')
      // A link outside .automagik can lead into a Bot's own folder, so the real path is
      // checked even when the text names nothing closed.
      const real = rt.realBeyond ? await rt.realBeyond(absolute) : absolute
      for (const target of new Set([path, absolute, real])) {
        await check(target, literal && located ? literalValue(target) : '')
      }
      return real
    }
    if (SHELL_TOOLS.includes(exec.name)) {
      const commandKey = exec.name === 'terminal_send' && typeof args.text === 'string' ? 'text' : 'command'
      const { [commandKey]: command, ...extra } = args
      // A command or a persistent terminal can change directories before it uses a word.
      if (typeof command === 'string') await check(command, shellLiteralWords(command).filter(isAbsolute).map(literalValue).join('\n'), '')
      for (const value of strings(extra)) await check(value, '')
    } else if (SEARCH_TOOLS.includes(exec.name)) {
      const { path, pattern, ...extra } = args
      const root = await checkPath(path ?? '.')
      // Keep the text check for explicit protected paths. Grep's regexp is never a path operand.
      for (const value of strings([pattern, extra])) await check(value, '')
      if (exec.name === 'glob' && root && typeof pattern === 'string' && (await stat(root).catch(() => undefined))?.isDirectory()) {
        const prefix = pattern.replace(/[*?[{].*$/, '')
        // A prefix derived from a wildcard pattern cannot identify an attached file.
        if (prefix) await checkPath(resolve(folder ?? '.', path ?? '.', prefix), prefix === pattern)
      }
    } else if (exec.name === 'acp_tool') {
      const { input, locations, diffs } = args
      const paths = [input?.file_path, input?.filePath, input?.path,
        ...[locations, diffs].flatMap(entries => Array.isArray(entries) ? entries.map(entry => entry?.path) : [])]
        .filter(path => typeof path === 'string' && path)
      const oneTarget = new Set(paths.map(path => resolve(folder ?? '.', path))).size === 1
      const targets = new Set()
      for (const path of paths) {
        const real = await checkPath(path, oneTarget)
        for (const target of [path, resolve(folder ?? '.', path), real]) targets.add(normalize(target))
      }
      for (const value of strings(args)) {
        let remaining = normalize(value)
        for (const target of targets) remaining = withoutPresentedPath(remaining, target)
        // Presentation can repeat the checked target. A file permit covers that target alone.
        const flat = flatten(remaining)
        if (usedFilePermit && [flat, collapse(flat)].some(text => text.search(ACP_COPY) !== -1 || text.search(STORE_OBJECT) !== -1)) closed()
        await check(remaining, '')
      }
    } else {
      if (Object.hasOwn(FILE_TOOLS, exec.name)) {
        const { [FILE_TOOLS[exec.name]]: filePath, ...extra } = args
        await checkPath(filePath)
        for (const value of strings(extra)) await check(value)
      } else {
        for (const value of strings(args)) await check(value)
        await checkPath(args.cwd)
        await checkPath(args.cd)
      }
    }
    return next()
  })
  rt.sharedUploads = { grantedTo, regionFor, save, withPaths, holds }
}
