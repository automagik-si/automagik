import { execFile, spawn } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync, rmSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { isIP } from 'node:net'
import { constants } from 'node:os'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { writeBytesAtomic } from './store.js'

const CHILD_STOP_MS = 30_000
const LAUNCH_URL = /dsh web: (https?:\/\/\S*token=\S+)/
const HEALTH_MS = 60_000
export const LISTENER_UNKNOWN = 'AUTOMAGIK_SUPERVISOR_LISTENER_UNKNOWN'
const MAX_LINE = 64 * 1024

export function webOption(args, option) {
  let value
  for (let index = 0; index < args.length && args[index] !== '--'; index++) {
    if (args[index] === option) value = args[++index]
    else if (args[index].startsWith(option + '=')) value = args[index].slice(option.length + 1)
  }
  return value
}

export function localListener(args) {
  const host = webOption(args, '--host') ?? '127.0.0.1'
  const port = webOption(args, '--port') ?? '3080'
  const protocol = webOption(args, '--tls-cert') ? 'https:' : 'http:'
  const publicUrl = webOption(args, '--public-url')
  const ip = isIP(host)
  if ((!ip && host !== 'localhost') || !/^\d+$/.test(port) || Number(port) > 65535
    || (Number(port) === 0 && publicUrl !== undefined)) return null
  const address = ip === 6 ? '[' + host + ']' : host
  return announcement => {
    let boundPort = Number(port)
    if (boundPort === 0) {
      // With --port 0, only an announcement of the listener itself supplies its port.
      const bound = URL.parse(announcement)
      if (bound?.protocol === protocol) boundPort = Number(bound.port || (protocol === 'https:' ? 443 : 80))
    }
    return boundPort ? protocol + '//' + address + ':' + boundPort + '/' : null
  }
}

function redactCredentials(line) {
  // Query values can carry credentials under arbitrary keys, including encoded keys.
  return line.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, url => {
    const query = url.indexOf('?')
    const fragment = url.indexOf('#')
    if (query === -1 || (fragment !== -1 && fragment < query)) return url
    const end = fragment === -1 ? url.length : fragment
    const values = url.slice(query + 1, end).split('&').map(field => {
      const equal = field.indexOf('=')
      return equal === -1 ? (field ? '<redacted>' : '') : field.slice(0, equal + 1) + '<redacted>'
    })
    return url.slice(0, query + 1) + values.join('&') + url.slice(end)
  }).replace(/token=(?!<redacted>)(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s&"'<>]*)/gi, 'token=<redacted>')
}

export async function forwardChildOutput(input, output, onLaunchUrl, onLine) {
  const forward = async line => {
    const match = LAUNCH_URL.exec(line)
    if (match) await onLaunchUrl(match[1])
    const redacted = redactCredentials(line)
    try { onLine?.(redacted) } catch {}
    return output.write(redacted + '\n')
  }
  input.setEncoding('utf8')
  let line = ''
  let discard = false
  for await (const chunk of input) {
    let start = 0
    while (start < chunk.length) {
      const newline = chunk.indexOf('\n', start)
      const end = newline === -1 ? chunk.length : newline
      if (line.length + end - start > MAX_LINE) {
        line = ''
        discard = true
      }
      if (!discard) line += chunk.slice(start, end)
      if (newline === -1) break
      if (!discard && !await forward(line.replace(/\r$/, ''))) await once(output, 'drain')
      line = ''
      discard = false
      start = end + 1
    }
  }
  if (line && !await forward(line)) await once(output, 'drain')
}

export function startChild([node, ...args], env, onExit, hooks = {}) {
  const view = env.AUTOMAGIK_LAUNCH_DIR
  if (view) {
    if (!isAbsolute(view)) throw new Error('Expected an absolute launch directory')
    mkdirSync(view, { recursive: true, mode: 0o700 })
    const info = lstatSync(view)
    if (!info.isDirectory() || info.uid !== process.getuid()) throw new Error('Invalid launch directory')
    chmodSync(view, 0o700)
    rmSync(join(view, 'launch-url'), { force: true })
  }
  const processChild = spawn(node, args, { env, stdio: ['inherit', 'pipe', 'pipe'] })
  const child = { launchUrl: null, listener: localListener(args.slice(1)), result: null, expectedExit: false }
  let stopping
  const capture = url => {
    if (child.launchUrl !== null || child.result || child.expectedExit) return
    if (view) {
      try { writeBytesAtomic(join(view, 'launch-url'), url + '\n') }
      catch { processChild.kill('SIGTERM'); return }
    }
    child.launchUrl = url
    try { hooks.onLaunchUrl?.(url) } catch {}
    return child.onLaunchUrl?.()
  }
  for (const [stream, output] of [[processChild.stdout, process.stdout], [processChild.stderr, process.stderr]]) {
    // A closed log sink must not leave an unhandled rejection or stall DSH.
    void forwardChildOutput(stream, output, capture, hooks.onLine).catch(() => stream.resume())
  }
  child.exited = new Promise(resolve => {
    const finish = (code, signal) => {
      if (child.result) return
      child.result = { code: code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1), signal }
      resolve(child.result)
      onExit(child)
    }
    processChild.once('exit', finish)
    processChild.once('error', () => finish(1, null))
  })
  child.detach = () => {
    processChild.unref()
    processChild.stdout.unref()
    processChild.stderr.unref()
  }
  child.stop = (signal = 'SIGTERM') => {
    if (child.result) return child.exited
    child.expectedExit = true
    if (!stopping) {
      processChild.kill(signal)
      const timer = setTimeout(() => processChild.kill('SIGKILL'), CHILD_STOP_MS)
      stopping = child.exited.finally(() => clearTimeout(timer))
    }
    return stopping
  }
  return child
}

export async function answers(child, { signal, fetch = globalThis.fetch, timeout = HEALTH_MS } = {}) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)].filter(Boolean))
  while (!deadline.aborted && !child.result) {
    const listener = child.launchUrl && child.listener?.(child.launchUrl)
    if (listener) {
      try {
        // Only the socket's HTTP response is needed in delivery 5a. Keep the token in memory.
        const response = await fetch(listener, {
          redirect: 'manual', signal: AbortSignal.any([deadline, AbortSignal.timeout(1000)]),
        })
        void response.body?.cancel().catch(() => {})
        return !child.result && !deadline.aborted
      } catch {}
    }
    await wait(250, undefined, { signal: deadline }).catch(() => {})
  }
  return false
}

const exec = promisify(execFile)

export async function readCommand(command, args, { cwd, env, signal, timeout = 10_000 } = {}) {
  try {
    const { stdout } = await exec(command, args, { cwd, env, signal, timeout, maxBuffer: 256 * 1024 })
    return stdout.trim()
  } catch {
    throw new Error('Supervisor subprocess failed')
  }
}

export function runCommand(node, args, { cwd, env, signal, timeout = 120_000 } = {}) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    let child
    try { child = spawn(node, args, { cwd, env, stdio: 'ignore', detached: true }) } catch (error) {
      reject(error)
      return
    }
    const stop = () => {
      if (!child.pid) return
      try { process.kill(-child.pid, 'SIGKILL') } catch (error) {
        if (error.code !== 'ESRCH') child.kill('SIGKILL')
      }
    }
    const timer = setTimeout(stop, timeout)
    signal?.addEventListener('abort', stop, { once: true })
    child.once('error', reject)
    child.once('close', code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      if (code === 0 && !signal?.aborted) resolve()
      else reject(new Error('Supervisor subprocess failed'))
    })
  })
}
