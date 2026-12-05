// Process-start identity probes and lock verification to defeat PID reuse across POSIX
// (/proc on Linux, ps lstart in UTC on macOS) and Windows (native kernel32 GetProcessTimes
// via koffi with PowerShell fallback).
import { execFile as execFileCallback, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, fstatSync, ftruncateSync, linkSync, openSync, readdirSync,
  readFileSync, statSync, unlinkSync, utimesSync, writeSync,
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { basename, dirname, join, win32 } from 'node:path'

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

// The 22nd field of /proc/<pid>/stat, process start time in clock ticks since boot.
// Count fields after the last ')' because comm may contain spaces and parentheses.
// Zombie ('Z') or dead ('X'/'x') processes return null (confirmed exited).
export function procStatStart(stat, pid) {
  if (typeof stat !== 'string' || !stat.startsWith(`${pid} (`)) return undefined
  const close = stat.lastIndexOf(')')
  if (close === -1) return undefined
  const fields = stat.slice(close + 1).trim().split(/\s+/)
  const state = fields[0]
  const start = fields[19]
  if (start === undefined || !/^\d+$/.test(start)) return undefined
  if (state === 'Z' || state === 'X' || state === 'x') return null
  return start
}

// `ps -o state=,lstart=` prints BSD run-state flags followed by start time.
export function psLstart(output) {
  if (typeof output !== 'string') return undefined
  const trimmed = output.trim()
  if (trimmed === '') return undefined
  const match = /^(\S+)\s+(.+)$/.exec(trimmed)
  if (match === null) return undefined
  const [, state, start] = match
  if (state[0] === 'Z') return null
  return start
}

const SYNCHRONIZE = 0x00100000
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const WIN32_ERROR_ACCESS_DENIED = 5
const WIN32_ERROR_INVALID_PARAMETER = 87
const WAIT_OBJECT_0 = 0
const WAIT_TIMEOUT = 0x00000102
const STILL_ACTIVE = 259
export const WIN_NATIVE_UNAVAILABLE = Symbol('win-native-unavailable')

const fileTimeToBigInt = pair => (BigInt(pair[1] >>> 0) << 32n) | BigInt(pair[0] >>> 0)

// Direct Win32 kernel32.dll probe via koffi: reads the 100ns UTC FILETIME creation
// timestamp without cold-starting PowerShell. Liveness is checked via WaitForSingleObject
// (or GetExitCodeProcess when SYNCHRONIZE is denied), never via lpExitTime.
export function createWinProcessTimeProbe(koffi) {
  const kernel32 = koffi.load('kernel32.dll')
  const openProcess = kernel32.func('void * __stdcall OpenProcess(uint32 dwDesiredAccess, int32 bInheritHandle, uint32 dwProcessId)')
  const waitForSingleObject = kernel32.func('uint32 __stdcall WaitForSingleObject(void * hHandle, uint32 dwMilliseconds)')
  const getExitCodeProcess = kernel32.func('int32 __stdcall GetExitCodeProcess(void * hProcess, _Out_ uint32 * lpExitCode)')
  const getProcessTimes = kernel32.func('int32 __stdcall GetProcessTimes(void * hProcess, _Out_ uint32 * lpCreationTime, _Out_ uint32 * lpExitTime, _Out_ uint32 * lpKernelTime, _Out_ uint32 * lpUserTime)')
  const closeHandle = kernel32.func('int32 __stdcall CloseHandle(void * hObject)')
  const getLastError = kernel32.func('uint32 __stdcall GetLastError()')
  return (pid) => {
    let canWait = true
    let handle = openProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
    if (!handle) {
      const err = getLastError()
      if (err === WIN32_ERROR_INVALID_PARAMETER) return null
      if (err !== WIN32_ERROR_ACCESS_DENIED) return undefined
      canWait = false
      handle = openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
      if (!handle) {
        const retryErr = getLastError()
        if (retryErr === WIN32_ERROR_INVALID_PARAMETER || retryErr === WIN32_ERROR_ACCESS_DENIED) return null
        return undefined
      }
    }
    try {
      if (canWait) {
        const wait = waitForSingleObject(handle, 0)
        if (wait === WAIT_OBJECT_0) return null
        if (wait !== WAIT_TIMEOUT) return undefined
      } else {
        const exitCode = new Uint32Array(1)
        if (!getExitCodeProcess(handle, exitCode)) {
          return getLastError() === WIN32_ERROR_ACCESS_DENIED ? null : undefined
        }
        if (exitCode[0] !== STILL_ACTIVE) return null
      }
      const creation = new Uint32Array(2)
      const exit = new Uint32Array(2)
      const kernel = new Uint32Array(2)
      const user = new Uint32Array(2)
      if (!getProcessTimes(handle, creation, exit, kernel, user)) {
        return getLastError() === WIN32_ERROR_ACCESS_DENIED ? null : undefined
      }
      const created = fileTimeToBigInt(creation)
      return created > 0n ? created.toString() : undefined
    } finally {
      closeHandle(handle)
    }
  }
}

let winNativeProbe
let winNativeLoadWarned = false
let winNativeCallWarned = false
const defaultWarn = (...args) => console.warn(...args)

export function nativeWinFileTime(pid, { onWarn = defaultWarn, loadKoffi } = {}) {
  if (process.platform !== 'win32' && loadKoffi === undefined) return WIN_NATIVE_UNAVAILABLE
  if (loadKoffi !== undefined) {
    try {
      const probe = createWinProcessTimeProbe(loadKoffi())
      return probe(pid)
    } catch (error) {
      onWarn?.(
        'automagik: native Windows kernel32 process-start probe unavailable (%s); falling back to PowerShell',
        error?.message ?? error,
      )
      return WIN_NATIVE_UNAVAILABLE
    }
  }
  if (winNativeProbe === undefined) {
    try {
      winNativeProbe = createWinProcessTimeProbe(createRequire(import.meta.url)('koffi'))
    } catch (error) {
      winNativeProbe = null
      if (!winNativeLoadWarned) {
        winNativeLoadWarned = true
        onWarn?.(
          'automagik: native Windows kernel32 process-start probe unavailable (%s); falling back to PowerShell',
          error?.message ?? error,
        )
      }
    }
  }
  if (winNativeProbe === null) return WIN_NATIVE_UNAVAILABLE
  try {
    return winNativeProbe(pid)
  } catch (error) {
    if (!winNativeCallWarned) {
      winNativeCallWarned = true
      onWarn?.(
        'automagik: native Windows kernel32 process-start probe failed (%s); falling back to PowerShell',
        error?.message ?? error,
      )
    }
    return WIN_NATIVE_UNAVAILABLE
  }
}

const POWERSHELL_PROBE_MS = 20_000
const powershellArgs = (pid) => {
  const command = `try { $p = Get-Process -Id ${pid} -ErrorAction Stop; if ($p.HasExited) { 'EXITED' } else { $p.StartTime.ToFileTimeUtc() } } catch { $e = $_.Exception; while ($null -ne $e -and $null -ne $e.InnerException) { $e = $e.InnerException }; if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { 'EXITED' } elseif (($e -is [System.ComponentModel.Win32Exception] -and $e.NativeErrorCode -eq 5) -or $e -is [System.UnauthorizedAccessException]) { 'DENIED' } else { throw } }`
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command]
}
const powershellOptions = () => ({
  encoding: 'utf8',
  timeout: POWERSHELL_PROBE_MS,
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'ignore'],
})
const powershellCandidates = () => {
  const shell = process.env.SystemRoot
    ? win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
  return shell === 'powershell.exe' ? [shell] : [shell, 'powershell.exe']
}
const parsePowershellOutput = (output) => {
  const trimmed = String(output ?? '').trim()
  if (trimmed === 'EXITED' || trimmed === 'DENIED') return null
  return /^\d+$/.test(trimmed) ? trimmed : undefined
}

function powershellFileTime(pid, execFile = execFileSync) {
  const args = powershellArgs(pid)
  const options = powershellOptions()
  for (const candidate of powershellCandidates()) {
    try {
      return parsePowershellOutput(execFile(candidate, args, options))
    } catch (error) {
      if (error?.code !== 'ENOENT' || candidate === 'powershell.exe') return undefined
    }
  }
  return undefined
}

function execFilePromise(file, args, options) {
  return new Promise((resolve, reject) => {
    execFileCallback(file, args, options, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

async function runExecAsync(execFile, file, args, options) {
  if (execFile === undefined) return execFilePromise(file, args, options)
  const result = await execFile(file, args, options)
  return typeof result === 'string' ? result : result?.stdout ?? ''
}

async function powershellFileTimeAsync(pid, execFile) {
  const args = powershellArgs(pid)
  const options = powershellOptions()
  for (const candidate of powershellCandidates()) {
    try {
      return parsePowershellOutput(await runExecAsync(execFile, candidate, args, options))
    } catch (error) {
      if (error?.code !== 'ENOENT' || candidate === 'powershell.exe') return undefined
    }
  }
  return undefined
}

export function processStartDefault(platform, pid, { execFile, winNative, onWarn = defaultWarn } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined
  try {
    if (platform === 'linux' || platform === 'android') {
      return procStatStart(readFileSync(`/proc/${pid}/stat`, 'utf8'), pid)
    }
    if (platform === 'darwin') {
      const output = (execFile ?? execFileSync)('ps', ['-o', 'state=,lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },
      })
      return psLstart(output)
    }
    if (platform === 'win32') {
      if (winNative !== undefined || execFile === undefined) {
        const native = winNative ? winNative(pid) : nativeWinFileTime(pid, { onWarn })
        if (native !== WIN_NATIVE_UNAVAILABLE) return typeof native === 'string' ? `win:${native}` : native
      }
      const start = powershellFileTime(pid, execFile ?? execFileSync)
      return typeof start === 'string' ? `win:${start}` : start
    }
  } catch {}
  return undefined
}

export async function processStartAsync(platform, pid, { execFile, winNative, onWarn = defaultWarn } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined
  try {
    if (platform === 'linux' || platform === 'android') {
      return procStatStart(await readFile(`/proc/${pid}/stat`, 'utf8'), pid)
    }
    if (platform === 'darwin') {
      const output = await runExecAsync(execFile, 'ps', ['-o', 'state=,lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },
      })
      return psLstart(output)
    }
    if (platform === 'win32') {
      if (winNative !== undefined || execFile === undefined) {
        const native = winNative ? await winNative(pid) : nativeWinFileTime(pid, { onWarn })
        if (native !== WIN_NATIVE_UNAVAILABLE) return typeof native === 'string' ? `win:${native}` : native
      }
      const start = await powershellFileTimeAsync(pid, execFile)
      return typeof start === 'string' ? `win:${start}` : start
    }
  } catch {}
  return undefined
}

/**
 * Verify whether a stale lock holder on the same host is still the original process via
 * its recorded `pidStart` identity (defeating PID reuse and unreaped zombies).
 */
export function verifyLockIdentity(holder, {
  isAlive = pidAlive,
  platform = process.platform,
  processStart = processStartDefault,
  isGuard = false,
} = {}) {
  if (!holder || typeof holder !== 'object') return false
  if (!isAlive(holder.pid)) return false
  const startOf = (target) => {
    try {
      const start = processStart(platform, target)
      if (start === null) return null
      return typeof start === 'string' && start !== '' ? start : undefined
    } catch {
      return undefined
    }
  }
  if (typeof holder.pidStart === 'string' && holder.pidStart !== '') {
    const start = startOf(holder.pid)
    if (start === null) return false
    if (start === undefined) return isAlive(holder.pid)
    return start === holder.pidStart
  }
  if (isGuard) {
    const start = startOf(holder.pid)
    if (start === null) return false
    return isAlive(holder.pid)
  }
  return false
}

const held = new Set()
process.once('exit', () => {
  for (const release of held) {
    try { release() } catch {}
  }
})

const safeTokenKey = (tokenValue) => {
  if (typeof tokenValue === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(tokenValue)) {
    return tokenValue
  }
  return createHash('sha256').update(String(tokenValue ?? '')).digest('hex').slice(0, 24)
}

const reclaimGuardKey = (holder, targetStat) => {
  if (holder !== null && typeof holder === 'object' && typeof holder.token === 'string' && holder.token !== '') {
    return `t-${safeTokenKey(holder.token)}`
  }
  if (holder === null) {
    const id = targetStat ? `${targetStat.size}:${Math.trunc(targetStat.mtimeMs)}` : 'raw'
    return `corrupt-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`
  }
  return `legacy-${createHash('sha256').update(JSON.stringify(holder)).digest('hex').slice(0, 16)}`
}

export function homeLock(path, {
  staleMs = 60_000,
  beatMs = 15_000,
  host = hostname(),
  pid = process.pid,
  isAlive = pidAlive,
  now = Date.now,
  platform = process.platform,
  processStart = processStartDefault,
  onWarn = (...args) => console.warn(...args),
} = {}) {
  let token = randomUUID()
  let tombstoned = false
  let timer
  let ownStart
  let startKnown = false

  const readAt = (filePath) => {
    try {
      return JSON.parse(readFileSync(filePath, 'utf8'))
    } catch (error) {
      return error?.code === 'ENOENT' ? undefined : null
    }
  }
  const read = () => readAt(path)
  const statAt = (filePath) => {
    try { return statSync(filePath) } catch { return undefined }
  }
  const ageAt = (filePath) => {
    const st = statAt(filePath)
    return st === undefined ? Infinity : now() - st.mtimeMs
  }
  const startOf = (target) => {
    try {
      const start = processStart === processStartDefault
        ? processStartDefault(platform, target, { onWarn })
        : processStart(platform, target)
      if (start === null) return null
      return typeof start === 'string' && start !== '' ? start : undefined
    } catch {
      return undefined
    }
  }
  const startOfAsync = async (target) => {
    try {
      const start = processStart === processStartDefault
        ? await processStartAsync(platform, target, { onWarn })
        : await processStart(platform, target)
      if (start === null) return null
      return typeof start === 'string' && start !== '' ? start : undefined
    } catch {
      return undefined
    }
  }
  const ownProcessStart = () => {
    if (!startKnown && (pid === process.pid || processStart !== processStartDefault)) {
      const start = startOf(pid)
      if (typeof start === 'string') {
        ownStart = start
        startKnown = true
      }
    }
    return ownStart
  }
  const ownProcessStartAsync = async () => {
    if (!startKnown && (pid === process.pid || processStart !== processStartDefault)) {
      const start = await startOfAsync(pid)
      if (typeof start === 'string') {
        ownStart = start
        startKnown = true
      }
    }
    return ownStart
  }

  const liveAt = (filePath, holder, { isGuard = false, startFn = processStart } = {}) => {
    if (holder === undefined) return false
    if (holder === null || typeof holder !== 'object') return ageAt(filePath) < staleMs
    if (holder.released === true) return false
    if (holder.host !== host) return ageAt(filePath) < staleMs
    if (holder.pid === pid) return false
    if (!isAlive(holder.pid)) return false
    if (ageAt(filePath) < staleMs) return true
    const probe = startFn === processStartDefault
      ? (p, target) => processStartDefault(p, target, { onWarn })
      : startFn
    return verifyLockIdentity(holder, { isAlive, platform, processStart: probe, isGuard })
  }
  const live = (holder, startFn = processStart) => liveAt(path, holder, { startFn })
  const owns = () => {
    const current = read()
    return current?.token === token && current?.released !== true
  }

  const beat = () => {
    if (!owns()) {
      stop()
      return
    }
    const time = new Date(now())
    try { utimesSync(path, time, time) } catch {}
  }
  const stop = () => {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }

  const makeRecord = () => {
    const record = { pid, host, token, since: now() }
    const start = ownProcessStart()
    if (start !== undefined) record.pidStart = start
    return record
  }

  const activateHeld = () => {
    stop()
    timer = setInterval(beat, beatMs)
    timer.unref?.()
    held.add(release)
  }

  const createExclusiveFile = (filePath, payload) => {
    const serialized = JSON.stringify(payload)
    const tmpPath = `${filePath}.tmp.${pid}.${randomUUID()}`
    let tmpCreated = false
    try {
      let fd
      try {
        fd = openSync(tmpPath, 'wx')
        tmpCreated = true
        writeSync(fd, serialized, undefined, 'utf8')
      } finally {
        if (fd !== undefined) {
          try { closeSync(fd) } catch {}
        }
      }
      try {
        linkSync(tmpPath, filePath)
        return true
      } catch (linkError) {
        if (linkError?.code === 'EEXIST') return false
        if (linkError?.code !== 'ENOSYS' && linkError?.code !== 'EPERM' && linkError?.code !== 'EXDEV' && linkError?.code !== 'ENOTSUP') {
          throw linkError
        }
      }
    } finally {
      if (tmpCreated) {
        try { unlinkSync(tmpPath) } catch {}
      }
    }
    let fd
    let createdStat
    try {
      fd = openSync(filePath, 'wx')
      createdStat = fstatSync(fd)
    } catch (error) {
      if (fd !== undefined) {
        try { closeSync(fd) } catch {}
      }
      if (error?.code === 'EEXIST') return false
      throw error
    }
    const sameCreatedFile = () => {
      const cur = statAt(filePath)
      if (!cur || !createdStat || !createdStat.ino || !cur.ino) return false
      return cur.dev === createdStat.dev && cur.ino === createdStat.ino
    }
    try {
      writeSync(fd, serialized, undefined, 'utf8')
    } finally {
      try { closeSync(fd) } catch {}
    }
    return sameCreatedFile() && readAt(filePath)?.token === payload?.token
  }

  const tryCreateLock = () => {
    if (tombstoned) {
      token = randomUUID()
      tombstoned = false
    }
    if (!createExclusiveFile(path, makeRecord())) return false
    activateHeld()
    return true
  }

  const sameLockTarget = (expected, current, expectedStat, currentStat) => {
    if (current === undefined) return false
    if (expected === null) {
      if (current !== null) return false
      if (expectedStat && currentStat) {
        if (expectedStat.ino && currentStat.ino && (expectedStat.dev !== currentStat.dev || expectedStat.ino !== currentStat.ino)) {
          return false
        }
        if (expectedStat.mtimeMs !== currentStat.mtimeMs || expectedStat.size !== currentStat.size) {
          return false
        }
      }
      return true
    }
    if (current === null) return false
    if (typeof expected?.token === 'string' && expected.token !== '') {
      return current?.token === expected.token
    }
    return JSON.stringify(current) === JSON.stringify(expected)
  }

  const markReleasedAt = (filePath, expectedToken) => {
    let fd
    try {
      fd = openSync(filePath, 'r+')
    } catch (error) {
      if (error?.code === 'ENOENT') return 'gone'
      throw error
    }
    try {
      const parsed = JSON.parse(readFileSync(fd, 'utf8'))
      if (parsed?.token !== expectedToken) return 'replaced'
      if (parsed.released === true) return 'marked'
      const payload = Buffer.from(JSON.stringify({ ...parsed, released: true, releasedAt: now() }), 'utf8')
      ftruncateSync(fd, 0)
      writeSync(fd, payload, 0, payload.length, 0)
      return 'marked'
    } finally {
      try { closeSync(fd) } catch {}
    }
  }

  const cleanupGuardFile = (guardPath, expectedToken) => {
    if (readAt(guardPath)?.token !== expectedToken) return
    try {
      unlinkSync(guardPath)
    } catch (error) {
      if (error?.code === 'ENOENT') return
      try { markReleasedAt(guardPath, expectedToken) } catch {}
    }
  }

  const guardDir = dirname(path)
  const lockBase = basename(path)
  const guardPathOf = (guardKey, gen) => join(guardDir, gen === 0 ? `${lockBase}.reclaim.${guardKey}` : `${lockBase}.reclaim.${guardKey}.${gen}`)

  const listGuardsFor = (guardKey) => {
    const exact = `${lockBase}.reclaim.${guardKey}`
    const numberedPrefix = `${exact}.`
    let names
    try {
      names = readdirSync(guardDir)
    } catch {
      return []
    }
    const found = []
    for (const name of names) {
      if (name === exact) {
        found.push({ gen: 0, path: join(guardDir, name) })
        continue
      }
      if (!name.startsWith(numberedPrefix)) continue
      const suffix = name.slice(numberedPrefix.length)
      if (!/^[1-9]\d*$/.test(suffix)) continue
      const gen = Number(suffix)
      if (Number.isSafeInteger(gen)) found.push({ gen, path: join(guardDir, name) })
    }
    found.sort((a, b) => a.gen - b.gen)
    return found
  }

  const tryReclaimStale = (holder, holderStat, startFn = processStart) => {
    const guardKey = reclaimGuardKey(holder, holderStat)
    const reclaimToken = randomUUID()
    const guardRecord = {
      pid,
      host,
      token: reclaimToken,
      targetToken: holder?.token ?? null,
      at: now(),
      ...(ownProcessStart() !== undefined ? { pidStart: ownProcessStart() } : {}),
    }

    const existing = listGuardsFor(guardKey)
    const deadPriorGuards = []
    for (const entry of existing) {
      const guardHolder = readAt(entry.path)
      if (guardHolder === undefined) return 'retry'
      if (liveAt(entry.path, guardHolder, { isGuard: true, startFn })) return guardHolder
      deadPriorGuards.push({ gen: entry.gen, path: entry.path, holder: guardHolder, stat: statAt(entry.path) })
    }
    const nextGen = existing.length === 0 ? 0 : existing[existing.length - 1].gen + 1
    const ownGuardPath = guardPathOf(guardKey, nextGen)
    if (!createExclusiveFile(ownGuardPath, guardRecord)) return 'retry'

    let enteredCritical = false
    try {
      if (readAt(ownGuardPath)?.token !== reclaimToken) return 'retry'
      const afterGuards = listGuardsFor(guardKey)
      const priorByPath = new Map(deadPriorGuards.map(g => [g.path, g]))
      let seenOwn = false
      let matchedPriors = 0
      for (const entry of afterGuards) {
        if (entry.path === ownGuardPath) {
          seenOwn = true
          continue
        }
        const prior = priorByPath.get(entry.path)
        if (prior === undefined) return 'retry'
        const currentPrior = readAt(prior.path)
        const currentPriorStat = statAt(prior.path)
        if (currentPrior === undefined
          || liveAt(prior.path, currentPrior, { isGuard: true, startFn })
          || !sameLockTarget(prior.holder, currentPrior, prior.stat, currentPriorStat)) {
          return 'retry'
        }
        matchedPriors += 1
      }
      if (!seenOwn || matchedPriors !== deadPriorGuards.length) return 'retry'

      enteredCritical = true
      const current = read()
      if (current === undefined) {
        return tryCreateLock() ? 'claimed' : 'retry'
      }
      const currentStat = holder === null ? statAt(path) : undefined
      if (!live(current, startFn) && sameLockTarget(holder, current, holderStat, currentStat)) {
        try {
          unlinkSync(path)
        } catch (error) {
          if (error?.code !== 'ENOENT') return current ?? {}
        }
        return tryCreateLock() ? 'claimed' : 'retry'
      }
      return 'retry'
    } finally {
      if (enteredCritical) {
        for (const prior of deadPriorGuards) {
          const currentPrior = readAt(prior.path)
          const currentPriorStat = statAt(prior.path)
          if (currentPrior !== undefined
            && !liveAt(prior.path, currentPrior, { isGuard: true, startFn })
            && sameLockTarget(prior.holder, currentPrior, prior.stat, currentPriorStat)) {
            try { unlinkSync(prior.path) } catch {}
          }
        }
      }
      cleanupGuardFile(ownGuardPath, reclaimToken)
    }
  }

  function claim() {
    if (owns()) return undefined
    for (let attempt = 0; attempt < 4; attempt++) {
      if (tryCreateLock()) return undefined
      const holder = read()
      if (holder === undefined) continue
      if (live(holder)) return holder ?? {}
      const holderStat = holder === null ? statAt(path) : undefined
      const reclaimed = tryReclaimStale(holder, holderStat)
      if (reclaimed === 'claimed') return undefined
      if (reclaimed === 'retry') continue
      const latest = read()
      return latest !== undefined && latest !== null && live(latest) ? latest : (reclaimed ?? latest ?? {})
    }
    return read() ?? {}
  }

  async function claimAsync() {
    if (owns()) return undefined
    await ownProcessStartAsync()
    const resolvedStarts = new Map()
    if (startKnown) resolvedStarts.set(pid, ownStart)
    const warmStart = async (filePath, candidate) => {
      if (!candidate || typeof candidate !== 'object' || candidate.released === true || candidate.host !== host || candidate.pid === pid) return
      if (!isAlive(candidate.pid) || ageAt(filePath) < staleMs) return
      if (!resolvedStarts.has(candidate.pid)) {
        resolvedStarts.set(candidate.pid, await startOfAsync(candidate.pid))
      }
    }
    const cachedStartFn = (p, target) => (resolvedStarts.has(target) ? resolvedStarts.get(target) : startOf(target))

    for (let attempt = 0; attempt < 4; attempt++) {
      if (tryCreateLock()) return undefined
      const holder = read()
      if (holder === undefined) continue
      await warmStart(path, holder)
      if (live(holder, cachedStartFn)) return holder ?? {}
      const holderStat = holder === null ? statAt(path) : undefined
      for (const entry of listGuardsFor(reclaimGuardKey(holder, holderStat))) {
        await warmStart(entry.path, readAt(entry.path))
      }
      const reclaimed = tryReclaimStale(holder, holderStat, cachedStartFn)
      if (reclaimed === 'claimed') return undefined
      if (reclaimed === 'retry') continue
      const latest = read()
      await warmStart(path, latest)
      return latest !== undefined && latest !== null && live(latest, cachedStartFn) ? latest : (reclaimed ?? latest ?? {})
    }
    return read() ?? {}
  }

  function release() {
    stop()
    if (tombstoned) {
      held.delete(release)
      return true
    }
    const current = read()
    if (current?.token !== token || current?.released === true) {
      if (current?.token === token && current?.released === true) tombstoned = true
      held.delete(release)
      return true
    }
    let unlinkError
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        unlinkSync(path)
        held.delete(release)
        return true
      } catch (error) {
        if (error?.code === 'ENOENT') {
          held.delete(release)
          return true
        }
        unlinkError = error
        const latest = read()
        if (latest?.token !== token || latest?.released === true) {
          if (latest?.token === token && latest?.released === true) tombstoned = true
          held.delete(release)
          return true
        }
      }
    }
    try {
      const status = markReleasedAt(path, token)
      if (status === 'gone' || status === 'replaced') {
        held.delete(release)
        return true
      }
      tombstoned = true
      held.delete(release)
      onWarn?.(
        'automagik: failed to remove lock %s (%s); marked lock released so other processes are not blocked',
        path,
        unlinkError?.message ?? unlinkError,
      )
    } catch (markError) {
      onWarn?.(
        'automagik: failed to remove lock %s (%s) and failed to mark it released (%s)',
        path,
        unlinkError?.message ?? unlinkError,
        markError?.message ?? markError,
      )
    }
    return false
  }

  return { claim, claimAsync, owns, release, read }
}
