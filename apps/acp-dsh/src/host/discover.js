// CLI discovery, probe execution environment (MISE_OFFLINE=1), login-shell PATH refresh,
// Desktop-bundled Codex/Claude discovery, and Windows .cmd/.bat shim unwrapping.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, posix, win32 } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

const DROP_EXACT = new Set([
  'ACP_BACKEND', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'XAI_API_KEY', 'ELECTRON_RUN_AS_NODE',
])
const DROP_PREFIX = ['DS_BOT_', 'DSH_', 'ANTIGRAVITY_', 'AGY_', 'DEEPSEEK_']
const INJECTED_GIT_CONFIG_RE = /^GIT_CONFIG_(?:COUNT|PARAMETERS|(?:KEY|VALUE)_\d+)$/

export const PROBE_FORCE_KILL_AFTER_MS = 1_000
const DEFAULT_FORCE_KILL_AFTER_MS = 5_000
const MAX_PROBE_OUTPUT_BYTES = 1024 * 1024
const POST_KILL_CLOSE_MS = 250

const isFile = (path) => {
  try { return statSync(path).isFile() } catch { return false }
}

const parseSemver = (value) => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(value ?? '').trim())
  if (!m) return undefined
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? '' }
}

const compareSemver = (a, b) => {
  const pa = typeof a === 'string' ? parseSemver(a) : a
  const pb = typeof b === 'string' ? parseSemver(b) : b
  if (!pa || !pb) return 0
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  if (pa.pre === pb.pre) return 0
  if (pa.pre === '') return 1
  if (pb.pre === '') return -1
  return pa.pre < pb.pre ? -1 : 1
}

function findEnvKey(env, upperName) {
  if (env === undefined || env === null) return undefined
  return Object.keys(env).find(key => key.toUpperCase() === upperName && env[key] !== undefined)
}

function setCaseInsensitiveEnv(env, name, value) {
  const upper = name.toUpperCase()
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper && key !== name) delete env[key]
  }
  env[name] = value
}

function envValue(env, name, platform = process.platform) {
  if (!env || !name) return ''
  if (platform !== 'win32') return String(env[name] ?? '')
  const key = findEnvKey(env, name.toUpperCase())
  return key === undefined ? '' : String(env[key] ?? '')
}

export function isDroppedEnvKey(key) {
  const upper = String(key ?? '').toUpperCase()
  return INJECTED_GIT_CONFIG_RE.test(upper)
    || DROP_EXACT.has(upper)
    || DROP_PREFIX.some(prefix => upper.startsWith(prefix))
}

let found = { at: 0, dirs: [], bundled: {} }
let looking
let lookingForced

/** Folders searched for agent CLIs, combining PATH, login shell PATH, npm prefix, and standard user bins. */
export function searchDirs(env = process.env, home = homedir(), platform = process.platform) {
  const path = platform === 'win32' ? win32 : posix
  const dirs = String(envValue(env, 'PATH', platform) ?? '').split(path.delimiter).filter(Boolean)
  for (const extra of [
    ...found.dirs,
    path.join(home, '.local', 'bin'),
    path.join(home, '.local', 'share', 'devin', 'cli', '_versions', 'current', 'bin'),
    path.join(home, '.opencode', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    platform === 'darwin' ? path.join(home, 'Library', 'pnpm') : path.join(home, '.local', 'share', 'pnpm'),
    platform === 'win32' && typeof env.APPDATA === 'string' && env.APPDATA.trim() !== '' ? win32.join(env.APPDATA, 'npm') : '',
    platform === 'win32' && typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim() !== '' ? win32.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links') : '',
    platform === 'win32' ? win32.join(env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local'), 'agy', 'bin') : '',
    platform === 'win32' ? win32.join(home, 'scoop', 'shims') : '',
    path.join(home, 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ]) {
    if (extra !== '' && !dirs.includes(extra)) dirs.push(extra)
  }
  return dirs
}

export function cleanEnv(extra = {}, baseEnv = process.env) {
  const env = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (isDroppedEnvKey(key)) continue
    env[key] = value
  }
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  env[pathKey] = searchDirs(baseEnv).join(delimiter)
  for (const [key, value] of Object.entries(extra)) {
    setCaseInsensitiveEnv(env, key, value)
  }
  return env
}

/**
 * Add `MISE_OFFLINE=1` to background probe environments unless explicitly configured
 * to a non-empty value, preventing mise shims from attempting network fetches during discovery.
 */
export function withProbeEnv(env = cleanEnv()) {
  const next = { ...env }
  const existingKey = findEnvKey(next, 'MISE_OFFLINE')
  if (existingKey === undefined || String(next[existingKey]).trim() === '') {
    setCaseInsensitiveEnv(next, existingKey ?? 'MISE_OFFLINE', '1')
  }
  return next
}

export function probeEnv(extra = {}, baseEnv = process.env) {
  return withProbeEnv(cleanEnv(extra, baseEnv))
}

function isChildAlive(child) {
  return child !== undefined && child.exitCode == null && child.signalCode == null
}

function signalChild(child, signal, { processGroup = false, platform = process.platform, spawnKiller = spawn } = {}) {
  if (!isChildAlive(child)) return
  if (platform === 'win32') {
    const pid = child.pid
    if (Number.isSafeInteger(pid) && pid > 0) {
      try {
        const killer = spawnKiller('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true })
        killer?.unref?.()
        killer?.on?.('error', () => {
          if (isChildAlive(child)) {
            try { child.kill() } catch {}
          }
        })
        return
      } catch {}
    }
    try { child.kill() } catch {}
    return
  }
  if (processGroup && Number.isSafeInteger(child.pid) && child.pid > 0) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {}
  }
  try { child.kill(signal) } catch {}
}

export function runProbeCommand(file, args = [], {
  timeoutMs = 10_000,
  forceKillAfterMs = DEFAULT_FORCE_KILL_AFTER_MS,
  maxOutputBytes = MAX_PROBE_OUTPUT_BYTES,
  signal,
  env = probeEnv(),
  spawnOptions,
  cwd,
} = {}) {
  return new Promise((resolve) => {
    let settled = false
    let killing = false
    let timedOut = false
    let aborted = false
    let overflowed = false

    const finishEarly = (error) => {
      resolve({ ok: false, timedOut: false, aborted: signal?.aborted === true, overflowed: false, stdout: '', stderr: '', code: null, signal: null, error })
    }
    if (signal?.aborted) return finishEarly(new Error('probe aborted'))

    let child
    try {
      const processGroup = process.platform !== 'win32'
      child = spawn(file, args, {
        ...spawnOptions,
        env,
        ...(cwd !== undefined ? { cwd } : {}),
        detached: processGroup,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      return finishEarly(error)
    }

    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
    let timeoutTimer
    let forceKillTimer
    let postKillTimer

    const cleanup = () => {
      clearTimeout(timeoutTimer)
      clearTimeout(forceKillTimer)
      clearTimeout(postKillTimer)
      signal?.removeEventListener('abort', onAbort)
    }

    const finish = ({ code = null, sig = null, spawnError } = {}) => {
      if (settled) return
      settled = true
      cleanup()
      stdout += stdoutDecoder.end()
      stderr += stderrDecoder.end()
      const ok = spawnError === undefined && !timedOut && !aborted && !overflowed && code === 0 && sig === null
      const error = ok ? null : (spawnError ?? new Error(
        timedOut ? 'probe timed out'
          : aborted ? 'probe aborted'
            : overflowed ? 'probe output limit exceeded'
              : `probe exited${sig !== null ? ` on ${sig}` : code !== null ? ` with code ${code}` : ''}`,
      ))
      resolve({ ok, timedOut, aborted, overflowed, stdout, stderr, code, signal: sig, error })
    }

    const schedulePostKillClose = (fallbackSig) => {
      postKillTimer = setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        finish({ code: child.exitCode, sig: child.signalCode ?? fallbackSig })
      }, POST_KILL_CLOSE_MS)
      postKillTimer.unref?.()
    }

    const beginKill = () => {
      if (killing || settled) return
      killing = true
      clearTimeout(timeoutTimer)
      if (process.platform === 'win32') {
        signalChild(child, 'SIGKILL', { processGroup: false })
        schedulePostKillClose('SIGKILL')
        return
      }
      signalChild(child, 'SIGTERM', { processGroup: true })
      forceKillTimer = setTimeout(() => {
        if (settled) return
        signalChild(child, 'SIGKILL', { processGroup: true })
        schedulePostKillClose('SIGKILL')
      }, Math.max(0, forceKillAfterMs))
      forceKillTimer.unref?.()
    }

    const onAbort = () => {
      if (killing || settled) return
      aborted = true
      beginKill()
    }

    child.stdout?.on('data', (chunk) => {
      if (overflowed || killing || settled) return
      const size = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk)
      if (stdoutBytes + size > maxOutputBytes) {
        overflowed = true
        beginKill()
        return
      }
      stdoutBytes += size
      stdout += Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      if (overflowed || killing || settled) return
      const size = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk)
      if (stderrBytes + size > maxOutputBytes) {
        overflowed = true
        beginKill()
        return
      }
      stderrBytes += size
      stderr += Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk)
    })

    child.once('error', spawnError => finish({ spawnError }))
    child.once('close', (code, sig) => finish({ code, sig }))

    timeoutTimer = setTimeout(() => {
      if (killing || settled) return
      timedOut = true
      beginKill()
    }, timeoutMs)
    timeoutTimer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

const outputOf = async (file, args, options) => {
  const result = await runProbeCommand(file, args, { timeoutMs: 5_000, forceKillAfterMs: PROBE_FORCE_KILL_AFTER_MS, env: probeEnv(), ...options })
  return result.ok ? result.stdout : undefined
}

const PACKAGES_KEY = 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages'

async function bundledCodex(env, query, fileExists) {
  const systemRoot = envValue(env, 'SystemRoot', 'win32')
  if (!win32.isAbsolute(systemRoot)) return undefined
  const output = await query(win32.join(systemRoot, 'System32', 'reg.exe'), ['query', PACKAGES_KEY, '/s', '/f', 'OpenAI.Codex_', '/d'])
  const roots = [...(output ?? '').matchAll(/^\s*PackageRootFolder\s+REG_SZ\s+([^\r\n]+)$/gimu)]
    .map(match => match[1].trim())
    .filter(root => win32.isAbsolute(root) && /^OpenAI\.Codex_/iu.test(win32.basename(root)))
  roots.sort((a, b) => win32.basename(b).localeCompare(win32.basename(a), 'en', { numeric: true }))
  return roots.map(root => win32.join(root, 'app', 'resources', 'codex.exe')).find(fileExists)
}

async function bundledClaude(env, readDirs, fileExists) {
  const localAppData = envValue(env, 'LOCALAPPDATA', 'win32')
  if (!win32.isAbsolute(localAppData)) return undefined
  const base = win32.join(localAppData, 'Claude-Data')
  let newest
  let executable
  for (const pkg of await readDirs(base)) {
    const versions = win32.join(base, pkg, 'claude-code')
    for (const version of await readDirs(versions)) {
      const parsed = parseSemver(version)
      if (!parsed || (newest && compareSemver(parsed, newest) <= 0)) continue
      const dir = win32.join(versions, version)
      for (const build of await readDirs(dir)) {
        const root = win32.join(dir, build)
        const cli = win32.join(root, 'claude.exe')
        if (!fileExists(win32.join(root, '.verified')) || !fileExists(cli)) continue
        newest = parsed
        executable = cli
        break
      }
    }
  }
  return executable
}

/** Discover Windows Desktop-bundled Codex (Store AppModel package) and Claude Code binaries. */
export async function windowsBundledClis({ env = process.env, query = outputOf, readDirs = path => readdir(path).catch(() => []), fileExists = isFile } = {}) {
  const [codex, claude] = await Promise.all([bundledCodex(env, query, fileExists), bundledClaude(env, readDirs, fileExists)])
  return { codex, claude }
}

export function isBundledExecutable(command, path) {
  return typeof path === 'string' && Object.hasOwn(found.bundled, command) && found.bundled[command] === path
}

export function discoveredSearchState() {
  return found
}

export function resetDiscoveredSearchStateForTests(next = { at: 0, dirs: [], bundled: {} }) {
  found = next
}

/** Refresh login-shell PATH, global npm bin folder, and Windows bundled CLI locations (cached 60s). */
export function refreshSearchDirs({ force = false, platform = process.platform, scanBundled = windowsBundledClis, runOutput = outputOf } = {}) {
  const windows = platform === 'win32'
  if (!force && Date.now() - found.at < 60_000) return Promise.resolve()
  if (looking) {
    if (windows && force && !lookingForced) return looking.then(() => refreshSearchDirs({ force, platform, scanBundled, runOutput }))
    return looking
  }
  lookingForced = windows && force
  looking = Promise.all([
    windows ? undefined : runOutput(process.env.SHELL ?? '/bin/sh', ['-l', '-c', 'printf %s "$PATH"']),
    windows ? undefined : runOutput('npm', ['prefix', '-g']),
    windows ? scanBundled() : {},
  ]).then(([loginPath, prefix, bundled]) => {
    const npmBin = windows ? (process.env.APPDATA ? join(process.env.APPDATA, 'npm') : undefined)
      : prefix?.trim() ? join(prefix.trim(), 'bin') : undefined
    found = { at: Date.now(), dirs: [...(loginPath ?? '').split(delimiter).filter(Boolean), ...(npmBin ? [npmBin] : [])], bundled }
  }).finally(() => {
    looking = undefined
    lookingForced = false
  })
  return looking
}

export function findExecutable(name, { platform = process.platform, env = process.env, isFile: fileExists = isFile } = {}) {
  const windows = platform === 'win32'
  const pathJoin = windows ? win32.join : join
  const allowedExt = ['.cmd', '.exe', '.bat', '.com']
  const hasExtension = allowedExt.includes(win32.extname(name).toLowerCase())
  if (name.includes('/') || name.includes('\\')) {
    if (windows && !hasExtension) return undefined
    const path = name.startsWith('~') ? join(homedir(), name.slice(1)) : name
    return fileExists(path) ? path : undefined
  }
  const pathExt = env.PATHEXT === undefined ? allowedExt : env.PATHEXT.split(';').map(ext => ext.toLowerCase()).filter(ext => allowedExt.includes(ext))
  const extensions = windows && !hasExtension ? pathExt : ['']
  const dirs = searchDirs(env, homedir(), platform)
  const seen = windows ? new Set() : undefined
  for (const dir of dirs) {
    if (seen !== undefined) {
      if (!win32.isAbsolute(dir)) continue
      const key = win32.normalize(dir).replace(/\\+$/u, '')
      if (seen.has(key)) continue
      seen.add(key)
    }
    for (const ext of extensions) {
      const path = pathJoin(dir, `${name}${ext}`)
      if (fileExists(path)) return path
    }
  }
  if (windows && extensions.includes('.exe') && Object.hasOwn(found.bundled, name)) {
    const executable = found.bundled[name]
    if (executable && fileExists(executable)) return executable
  }
  return undefined
}

const SHIM_PROGRAM = /SET "_prog=(?:%dp0%\\)?([^"\\]+?)(?:\.exe)?"/iu
const CMD_UNSAFE = /["%!\0\p{Cc}]/u
const CMD_PLAIN = /^[\w\-.:/\\=@+,~]+$/u
const SHELL_META = /[&|<>^();\r\n]/u
const NPM_SHIM_PREAMBLE = /^endLocal\s*&\s*goto\s+#_undefined_#\s+2>NUL\s*\|\|\s*title\s+%COMSPEC%\s*&\s*/iu

function tokenizeShimLine(line) {
  const tokens = []
  let i = 0
  while (i < line.length) {
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1
    if (i >= line.length) break
    if (line[i] === '"') {
      i += 1
      const start = i
      while (i < line.length && line[i] !== '"') i += 1
      if (i >= line.length) return undefined
      tokens.push({ value: line.slice(start, i), quoted: true })
      i += 1
    } else {
      const start = i
      while (i < line.length && line[i] !== ' ' && line[i] !== '\t') {
        if (line[i] === '"' || SHELL_META.test(line[i])) return undefined
        i += 1
      }
      tokens.push({ value: line.slice(start, i), quoted: false })
    }
  }
  return tokens
}

/**
 * Unwrap an npm/pnpm `.cmd`/`.bat` shim on Windows into its target runner `.exe` + script
 * so CLI processes spawn directly without `cmd.exe` mangling multiline prompts or arguments.
 */
export function shimLaunch(shim, dir, { exists = existsSync, find = name => findExecutable(name, { platform: 'win32' }) } = {}) {
  const rawLine = String(shim ?? '').split(/\r?\n/u).filter(text => text.includes('%*')).at(-1) ?? ''
  const line = rawLine.trim().replace(NPM_SHIM_PREAMBLE, '')
  const parsed = tokenizeShimLine(line.trim())
  if (parsed === undefined || parsed.length < 2 || parsed.at(-1).value !== '%*' || parsed.at(-1).quoted) return undefined
  const tokens = parsed.slice(0, -1).map(entry => entry.value)
  if (tokens.some(token => token.includes('%*'))) return undefined
  const stripShimDir = path => path.replace(/^%~?dp0%?\\?/iu, '')
  if (tokens.slice(1).some(token => /%[^%\\/]+%/u.test(stripShimDir(token)))) return undefined

  if (tokens.length === 1) {
    const clean = stripShimDir(tokens[0])
    if (/%[^%\\/]+%/u.test(clean)) return undefined
    const target = win32.resolve(dir, clean)
    return /\.exe$/iu.test(target) ? { file: target } : undefined
  }

  const first = tokens[0]
  if (first !== '%_prog%' && (/[\\/]/u.test(first) || /\.exe$/iu.test(first))) {
    const cleanFirst = stripShimDir(first)
    if (/%[^%\\/]+%/u.test(cleanFirst)) return undefined
    const exe = win32.resolve(dir, cleanFirst)
    if (/\.exe$/iu.test(exe) && !/[/\\]node\.exe$/iu.test(exe)) {
      const scriptIdx = tokens.findIndex((tok, idx) => idx > 0 && /\.(?:[cm]?js)$/iu.test(tok))
      if (scriptIdx < 0) return { file: exe, args: tokens.slice(1).map(stripShimDir) }
    }
  }

  let scriptIdx = tokens.findIndex((tok, idx) => idx > 0 && /\.(?:[cm]?js)$/iu.test(tok))
  if (scriptIdx < 0 && tokens.length === 2 && !tokens[1].startsWith('-')) scriptIdx = 1
  if (scriptIdx < 0) return undefined
  const script = stripShimDir(tokens[scriptIdx])
  if (/%[^%\\/]+%/u.test(script)) return undefined
  const target = win32.resolve(dir, script)

  let runner
  if (first === '%_prog%') {
    const program = SHIM_PROGRAM.exec(shim)?.[1] ?? 'node'
    const localExe = win32.join(dir, `${program}.exe`)
    runner = exists(localExe) ? localExe : find(program)
  } else if (/[\\/]/u.test(first) || /\.exe$/iu.test(first)) {
    const named = win32.resolve(dir, stripShimDir(first))
    if (exists(named)) runner = named
    else {
      const program = SHIM_PROGRAM.exec(shim)?.[1] ?? 'node'
      const localExe = win32.join(dir, `${program}.exe`)
      runner = exists(localExe) ? localExe : find(program)
    }
  } else {
    const localExe = win32.join(dir, `${first}.exe`)
    runner = exists(localExe) ? localExe : find(first)
  }
  if (runner === undefined || !/\.exe$/iu.test(runner)) return undefined
  const preArgs = tokens.slice(1, scriptIdx).map(stripShimDir)
  const postArgs = tokens.slice(scriptIdx + 1).map(stripShimDir)
  if (preArgs.length === 0 && postArgs.length === 0) return { file: runner, script: target }
  return { file: runner, script: target, args: [...preArgs, target, ...postArgs] }
}

/**
 * Resolve `[file, args, options]` for launching a CLI binary or script. Unwraps Windows `.cmd`/`.bat`
 * shims via `shimLaunch` without `cmd.exe`; falls back to `cmd.exe` only for opaque batch files.
 */
export function launchCommand(executable, args = [], { platform = process.platform, readFile = readFileSync, exists = existsSync, find = findExecutable } = {}) {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/iu.test(executable)) return { file: executable, args }
  let shim = ''
  try { shim = readFile(executable, 'utf8') } catch {}
  const shimmed = shimLaunch(shim, win32.dirname(executable), { exists, find })
  if (shimmed !== undefined) {
    const prefix = shimmed.args ?? (shimmed.script === undefined ? [] : [shimmed.script])
    return { file: shimmed.file, args: [...prefix, ...args] }
  }
  if (![executable, ...args].every(arg => !CMD_UNSAFE.test(String(arg ?? '')))) {
    throw new Error(`${win32.basename(executable)} is a batch file that cannot start with these arguments. Point the agent at its .exe or Node script instead.`)
  }
  const line = [executable, ...args].map(arg => (CMD_PLAIN.test(arg) ? arg : `"${arg}"`)).join(' ')
  return { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } }
}

export function isAbsolutePath(path, platform = process.platform) {
  return platform === 'win32' ? win32.isAbsolute(path) : isAbsolute(path)
}
