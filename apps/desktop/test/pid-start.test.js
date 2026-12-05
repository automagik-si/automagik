import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  createWinProcessTimeProbe, homeLock, nativeWinFileTime, pidAlive, processStartAsync,
  processStartDefault, procStatStart, psLstart, verifyLockIdentity, WIN_NATIVE_UNAVAILABLE,
} from '../src/pid-start.js'

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'automagik-pid-start-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  return home
}

function fakeExecFile(steps) {
  const calls = []
  const execFile = (file, args, options) => {
    calls.push({ file, args, options })
    const step = steps[calls.length - 1]
    if (step instanceof Error) throw step
    if (typeof step === 'string') return step
    throw Object.assign(new Error(`spawnSync ${file} ENOENT`), { code: 'ENOENT' })
  }
  return { calls, execFile }
}

test('procStatStart parses start time around spaces/parens in comm and detects zombies', () => {
  const tail = ' S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 424242 19 20'
  assert.equal(procStatStart(`101 (node)${tail}`, 101), '424242')
  assert.equal(procStatStart(`101 (Automagik (v2))${tail}`, 101), '424242')
  assert.equal(procStatStart(`101 (node)${tail.replace(' S ', ' Z ')}`, 101), null)
  assert.equal(procStatStart(`101 (node)${tail.replace(' S ', ' X ')}`, 101), null)
  assert.equal(procStatStart(`101 (node)${tail}`, 102), undefined)
  assert.equal(procStatStart('101 (node) S 1 2 3', 101), undefined)
})

test('psLstart parses macOS ps lstart, flags zombies, and drops empty lines', () => {
  assert.equal(psLstart('Ss+  Wed Dec  3 10:20:30 2025    \n'), 'Wed Dec  3 10:20:30 2025')
  assert.equal(psLstart('Z+   Wed Dec  3 10:20:30 2025\n'), null)
  assert.equal(psLstart('\n'), undefined)
  assert.equal(psLstart('Ss+\n'), undefined)
})

test('native Windows kernel32 probe uses WaitForSingleObject, GetExitCodeProcess, and GetProcessTimes', () => {
  const makeFakeKoffi = ({
    open = () => ({ h: 1 }),
    waitResult = 0x102,
    exitCodeOk = 1,
    exitCode = 259,
    lastError = 0,
    timesOk = 1,
    creation = 133820577300000000n,
    exit = 0xdeadbeefcafebaben,
  } = {}) => {
    const closed = []
    let currentError = lastError
    const api = {
      OpenProcess: (access, inherit, pid) => (typeof open === 'function'
        ? open({ access, inherit, pid, setError: code => { currentError = code } })
        : open),
      WaitForSingleObject: () => waitResult,
      GetExitCodeProcess: (_h, lpExitCode) => {
        if (!exitCodeOk) return 0
        lpExitCode[0] = exitCode
        return 1
      },
      GetProcessTimes: (_h, lpCreation, lpExit) => {
        if (!timesOk) return 0
        lpCreation[0] = Number(creation & 0xffffffffn)
        lpCreation[1] = Number((creation >> 32n) & 0xffffffffn)
        lpExit[0] = Number(exit & 0xffffffffn)
        lpExit[1] = Number((exit >> 32n) & 0xffffffffn)
        return 1
      },
      CloseHandle: (h) => { closed.push(h); return 1 },
      GetLastError: () => currentError,
    }
    return {
      closed,
      koffi: {
        load(dll) {
          assert.equal(dll, 'kernel32.dll')
          return {
            func: sig => api[/\b(OpenProcess|WaitForSingleObject|GetExitCodeProcess|GetProcessTimes|CloseHandle|GetLastError)\b/u.exec(sig)[1]],
          }
        },
      },
    }
  }

  const live = makeFakeKoffi()
  const { calls, execFile } = fakeExecFile(['999\n'])
  assert.equal(processStartDefault('win32', 101, { winNative: createWinProcessTimeProbe(live.koffi), execFile }), 'win:133820577300000000')
  assert.equal(live.closed.length, 1)
  assert.equal(calls.length, 0)

  const exited = makeFakeKoffi({ waitResult: 0 })
  assert.equal(processStartDefault('win32', 101, { winNative: createWinProcessTimeProbe(exited.koffi), execFile }), null)
  assert.equal(exited.closed.length, 1)

  const limited = makeFakeKoffi({
    open: ({ access, setError }) => (access === 0x00101000 ? (setError(5), null) : { h: 2 }),
    exitCode: 0,
  })
  assert.equal(processStartDefault('win32', 101, { winNative: createWinProcessTimeProbe(limited.koffi), execFile }), null)
  assert.equal(limited.closed.length, 1)

  assert.equal(processStartDefault('win32', 101, { winNative: createWinProcessTimeProbe(makeFakeKoffi({ open: () => null, lastError: 87 }).koffi), execFile }), null)
  assert.equal(processStartDefault('win32', 101, { winNative: createWinProcessTimeProbe(makeFakeKoffi({ open: () => null, lastError: 5 }).koffi), execFile }), null)
  assert.equal(processStartDefault('win32', 101, { winNative: createWinProcessTimeProbe(makeFakeKoffi({ open: () => null, lastError: 1450 }).koffi), execFile }), undefined)

  const fb = fakeExecFile(['133820577300000000\n'])
  assert.equal(processStartDefault('win32', 101, { winNative: () => WIN_NATIVE_UNAVAILABLE, execFile: fb.execFile }), 'win:133820577300000000')
  assert.equal(fb.calls.length, 1)

  const noKoffi = fakeExecFile(['133820577300000001\n'])
  assert.equal(processStartDefault('win32', 101, { execFile: noKoffi.execFile }), 'win:133820577300000001')
  assert.equal(noKoffi.calls.length, 1)
})

test('macOS ps probe pins UTC and fails closed on timeout', () => {
  const { calls, execFile } = fakeExecFile(['Ss+  Wed Dec  3 10:20:30 2025\n'])
  assert.equal(processStartDefault('darwin', 101, { execFile }), 'Wed Dec  3 10:20:30 2025')
  assert.equal(calls[0].file, 'ps')
  assert.equal(calls[0].options.env.LC_ALL, 'C')
  assert.equal(calls[0].options.env.TZ, 'UTC0')

  const timedOut = fakeExecFile([Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT', killed: true }), 'Ss  Wed Dec  3 10:20:30 2025\n'])
  assert.equal(processStartDefault('darwin', 101, { execFile: timedOut.execFile }), undefined)
  assert.equal(timedOut.calls.length, 1)
})

test('verifyLockIdentity and homeLock protect stalled holders and defeat PID reuse', (t) => {
  assert.equal(pidAlive(0), false)
  assert.equal(pidAlive(-1), false)
  assert.equal(verifyLockIdentity({ pid: 101, pidStart: 's1' }, {
    isAlive: () => true,
    processStart: () => 's1',
  }), true)
  assert.equal(verifyLockIdentity({ pid: 101, pidStart: 's1' }, {
    isAlive: () => true,
    processStart: () => 's2',
  }), false, 'mismatched pidStart means PID reuse')
  assert.equal(verifyLockIdentity({ pid: 101, pidStart: 's1' }, {
    isAlive: () => true,
    processStart: () => null,
  }), false, 'zombie returns null -> confirmed exited')
  assert.equal(verifyLockIdentity({ pid: 101, pidStart: 's1' }, {
    isAlive: () => true,
    processStart: () => undefined,
  }), true, 'unreadable probe keeps live PID safe')

  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'crashed', pidStart: 'start-of-101' }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  const lock = homeLock(path, {
    pid: 202,
    isAlive: () => true,
    processStart: (_p, target) => (target === 101 ? 'start-of-reuser' : 'start-of-202'),
  })
  t.after(() => lock.release())
  assert.equal(lock.claim(), undefined)
  assert.equal(lock.owns(), true)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).pidStart, 'start-of-202')
  lock.release()
  assert.equal(existsSync(path), false)
})

test('real child process identity keeps stalled lock and frees it on SIGKILL', async (t) => {
  const path = join(tempHome(t), 'state.lock')
  const lockModule = new URL('../src/pid-start.js', import.meta.url).href
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { homeLock } from ${JSON.stringify(lockModule)}
    const lock = homeLock(${JSON.stringify(path)})
    if (lock.claim() !== undefined) process.exit(3)
    process.stdout.write('held')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  `], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { try { child.kill('SIGKILL') } catch {} })
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve)
    child.once('exit', code => reject(new Error(`child exited early: ${code}`)))
  })
  const written = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(written.pid, child.pid)
  assert.equal(typeof written.pidStart, 'string')

  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  const probe = homeLock(path)
  t.after(() => probe.release())
  assert.equal(probe.claim()?.pid, child.pid)
  assert.equal(probe.owns(), false)

  child.kill('SIGKILL')
  await new Promise(resolve => child.once('exit', resolve))
  assert.equal(probe.claim(), undefined)
  assert.equal(probe.owns(), true)
})

test('homeLock stays backward-compatible with legacy locks lacking pidStart', (t) => {
  const path = join(tempHome(t), 'legacy.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'legacy-token', since: Date.now() }))
  const freshProbe = homeLock(path, { pid: 202, isAlive: () => true })
  t.after(() => freshProbe.release())
  assert.equal(freshProbe.claim()?.token, 'legacy-token')
  assert.equal(freshProbe.owns(), false)

  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  const staleProbe = homeLock(path, {
    pid: 202,
    isAlive: () => true,
    processStart: () => 'start-of-202',
  })
  t.after(() => staleProbe.release())
  assert.equal(staleProbe.claim(), undefined)
  assert.equal(staleProbe.owns(), true)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).pidStart, 'start-of-202')
})

test('koffi is declared in desktop dependencies, unpacked from asar, and loads native kernel32 probe on Windows', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(typeof pkg.dependencies?.koffi, 'string')
  const builder = readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8')
  assert.match(builder, /asarUnpack:[\s\S]*node_modules\/koffi\/\*\*[\s\S]*node_modules\/@koromix\/koffi-\*\/\*\*/)

  const koffi = createRequire(import.meta.url)('koffi')
  assert.equal(typeof koffi.load, 'function')

  if (process.platform === 'win32') {
    const probe = createWinProcessTimeProbe(koffi)
    const raw = probe(process.pid)
    assert.match(String(raw), /^\d+$/)
    const syncStart = processStartDefault('win32', process.pid)
    assert.equal(syncStart, `win:${raw}`)
    const asyncStart = await processStartAsync('win32', process.pid)
    assert.equal(asyncStart, syncStart)
    assert.equal(processStartDefault('win32', 999_999_999), null)
  }
})

test('nativeWinFileTime logs via onWarn when koffi is unavailable and falls back cleanly', () => {
  const warnings = []
  const warn = (fmt, ...args) => warnings.push([fmt, ...args])
  assert.equal(
    nativeWinFileTime(101, { loadKoffi: () => { throw new Error('missing koffi') }, onWarn: warn }),
    WIN_NATIVE_UNAVAILABLE,
  )
  assert.equal(warnings.length, 1)
  assert.match(warnings[0][0], /unavailable/)
  assert.equal(warnings[0][1], 'missing koffi')

  assert.equal(
    nativeWinFileTime(101, {
      loadKoffi: () => ({ load: () => { throw new Error('kernel32 load error') } }),
      onWarn: warn,
    }),
    WIN_NATIVE_UNAVAILABLE,
  )
  assert.equal(warnings.length, 2)
  assert.equal(warnings[1][1], 'kernel32 load error')
})

test('processStartAsync resolves Windows PowerShell fallback and macOS ps asynchronously', async () => {
  const winCalls = []
  const winStart = await processStartAsync('win32', 101, {
    winNative: () => WIN_NATIVE_UNAVAILABLE,
    execFile: async (file, args, options) => {
      winCalls.push({ file, args, options })
      return '133820577300000002\n'
    },
  })
  assert.equal(winStart, 'win:133820577300000002')
  assert.equal(winCalls.length, 1)

  const macCalls = []
  const macStart = await processStartAsync('darwin', 101, {
    execFile: async (file, args, options) => {
      macCalls.push({ file, args, options })
      return 'Ss+  Wed Dec  3 10:20:30 2025\n'
    },
  })
  assert.equal(macStart, 'Wed Dec  3 10:20:30 2025')
  assert.equal(macCalls.length, 1)
})

test('homeLock.claimAsync protects stalled holders and defeats PID reuse asynchronously', async (t) => {
  const path = join(tempHome(t), 'async.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'crashed', pidStart: 'start-of-101' }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)

  const stalled = homeLock(path, {
    pid: 202,
    isAlive: () => true,
    processStart: async (_p, target) => (target === 101 ? 'start-of-101' : 'start-of-202'),
  })
  t.after(() => stalled.release())
  assert.equal((await stalled.claimAsync())?.pid, 101)
  assert.equal(stalled.owns(), false)

  const reused = homeLock(path, {
    pid: 202,
    isAlive: () => true,
    processStart: async (_p, target) => (target === 101 ? 'start-of-reuser' : 'start-of-202'),
  })
  t.after(() => reused.release())
  assert.equal(await reused.claimAsync(), undefined)
  assert.equal(reused.owns(), true)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).pidStart, 'start-of-202')
  reused.release()
  assert.equal(existsSync(path), false)
})
