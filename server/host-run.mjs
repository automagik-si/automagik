// The package service runs as the profile owner. The gate is a separate host service.
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { herdrCoreSocket, toolchainChildEnv } from './toolchain.mjs'

const stat = path => lstatSync(path, { throwIfNoEntry: false })
function launch(file, args, env, stop, stdio) {
  const child = spawn(file, args, { env, stdio, detached: true })
  const done = new Promise(resolve => {
    child.once('error', () => resolve(1))
    child.once('exit', code => resolve(code ?? 1))
  })
  done.then(() => stop.abort())
  return async () => {
    if (!child.pid) return
    const signal = sig => {
      try { process.kill(-child.pid, sig) } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    signal('SIGTERM')
    const timer = setTimeout(() => signal('SIGKILL'), 30_000)
    try { await done } finally { clearTimeout(timer); signal('SIGKILL') }
  }
}

function supervisor(home) {
  for (const slot of ['current', 'kept']) {
    const file = join(home, 'update/web/supervisor', slot, 'supervisor/main.js')
    try {
      const mark = execFileSync(process.execPath, [file, '--self-check'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
      })
      if (mark.trim() === 'automagik-supervisor-ok') return file
    } catch {}
  }
  throw new Error('No usable supervisor copy')
}

export async function runHost(mode, runtime, env = process.env) {
  const { DSH_HOME: home, AUTOMAGIK_LAUNCH_DIR: view, AUTOMAGIK_HOST_CLIENT: client,
    XDG_RUNTIME_DIR: parent, AUTOMAGIK_CORE: core } = env
  if (!['direct', 'run'].includes(mode) || ![home, view, client, parent, core, runtime].every(p => p && isAbsolute(p))) {
    throw new Error('Expected package mode, runtime link and absolute service paths')
  }
  const main = supervisor(home)
  const run = mkdtempSync(join(parent, 'host-'))
  const session = randomUUID().slice(0, 18)
  const socket = herdrCoreSocket(session, run)
  const childEnv = { ...env, HC_SESSION: session, XDG_RUNTIME_DIR: run, HC_SOCKET: socket,
    HC_RUNTIME: join(run, 'herdr-core'), PATH: join(runtime, 'node_modules/.bin') + ':' + env.PATH }
  delete childEnv.HC_TERMINAL_SOCKET
  const controller = new AbortController()
  const { signal } = controller
  let stopping = false
  const stop = () => { stopping = true; controller.abort() }
  const children = []
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, stop)
  try {
    mkdirSync(childEnv.HC_RUNTIME, { mode: 0o700 })
    children.push(launch(core, ['serve'], toolchainChildEnv(childEnv), controller, 'ignore'))
    const deadline = Date.now() + 15_000
    while (!stat(socket)?.isSocket()) {
      if (Date.now() > deadline) throw new Error('Core startup timed out')
      await wait(100, undefined, { signal })
    }
    const launchFile = join(view, 'launch-url')
    const stale = stat(launchFile)
    const dsh = join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
    children.push(launch(process.execPath, [main, mode, '--dsh-home', home, '--profile', 'web', '--',
      process.execPath, dsh, 'web', '--no-open', '--host', '127.0.0.1', '--port', '3081'],
    childEnv, controller, ['ignore', 'inherit', 'inherit']))
    const readyBy = Date.now() + 120_000
    while (!signal.aborted) {
      const entry = stat(launchFile)
      const stateFile = join(home, 'update/web/state.json')
      const phase = stat(stateFile) && JSON.parse(readFileSync(stateFile)).phase
      if (entry?.isFile() && (!stale || entry.ino !== stale.ino || entry.ctimeMs !== stale.ctimeMs)
        && (!phase || ['healthy', 'rolledBack', 'notUpdated'].includes(phase))) {
        // The host can exercise a signed-in tool through its gate without giving
        // this service access to Cloud settings. A failed canary never signals ready.
        await new Promise((resolve, reject) => {
          const probe = spawn(client, ['ready', session], { env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore',
            signal, timeout: 60_000, killSignal: 'SIGKILL' })
          probe.once('error', reject)
          probe.once('exit', code => code === 0 ? resolve() : reject(new Error('Tool readiness check failed')))
        })
        signal.throwIfAborted()
        console.log('automagik-host: ready')
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
        break
      }
      if (Date.now() > readyBy) throw new Error('DSH startup timed out')
      await wait(200, undefined, { signal })
    }
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    for (const sig of ['SIGTERM', 'SIGINT']) process.off(sig, stop)
    await Promise.all(children.map(end => end()))
    rmSync(run, { recursive: true, force: true })
  }
  return stopping ? 0 : 1
}

if (import.meta.main) process.exitCode = await runHost(...process.argv.slice(2))
