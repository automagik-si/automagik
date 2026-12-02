import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const original = Symbol.for('cordis.original')
const concrete = value => value?.[original] ?? value
const collects = mode => mode !== null && typeof mode === 'object' && Number.isSafeInteger(mode.maxBytes)
const activeCaptures = new Set()

function atCodePoint(text, index) {
  const unit = text.charCodeAt(index)
  return unit >= 0xdc00 && unit <= 0xdfff ? index - 1 : index
}

// Mask before capture so truncation, late readers and full-output spill use the
// same sanitized stream. Both sides of the output frontier carry bounded context.
function capture(stream, collector, mask, lookahead, failure) {
  const decoder = new StringDecoder('utf8')
  let context = ''
  let pending = ''
  let broken = false
  const write = (chunk, final) => {
    if (broken) return
    try {
      const text = context + pending + chunk
      const from = context.length
      const stop = final ? text.length : Math.max(from, atCodePoint(text, text.length - lookahead))
      let cursor = from
      const output = []
      for (const [start, end, label] of mask.ranges(text)) {
        if (start >= stop) break
        if (end <= from) continue
        if (start > cursor) output.push(text.slice(cursor, start))
        if (start >= from) output.push(label)
        cursor = Math.min(end, stop)
      }
      if (cursor < stop) output.push(text.slice(cursor, stop))
      const sanitized = output.join('')
      if (sanitized !== '') collector.push(Buffer.from(sanitized))
      context = final ? '' : text.slice(atCodePoint(text, Math.max(0, stop - lookahead)), stop)
      pending = text.slice(stop)
    } catch {
      // Never pass raw output through after a capture failure. The launch still
      // owns its process and both pipes until completion.
      broken = true
      context = pending = ''
      failure()
    }
  }
  const data = chunk => write(decoder.write(chunk), false)
  const error = () => failure()
  const closed = new Promise(resolve => {
    const finish = () => {
      stream.off('data', data)
      stream.off('error', error)
      write(decoder.end(), true)
      collector.seal()
      mask = undefined
      resolve()
    }
    if (stream.closed) finish()
    else {
      stream.on('error', error)
      stream.on('data', data)
      stream.once('close', finish)
    }
  })
  return closed
}

function replace(service, method, transform) {
  const saved = service?.[method]
  if (typeof saved !== 'function') return
  const descriptor = Object.getOwnPropertyDescriptor(service, method)
  const wrap = function (...args) { return transform(() => Reflect.apply(saved, this, args), saved, this, ...args) }
  Object.defineProperty(service, method, { configurable: true, writable: true, value: wrap })
  return {
    current: () => service[method] === wrap,
    dispose() {
      if (!this.current()) return
      if (descriptor === undefined) delete service[method]
      else Object.defineProperty(service, method, descriptor)
    },
  }
}

export function installSecretShellCapture(ctx, { currentFrame, redact, failed }) {
  const launches = new AsyncLocalStorage()
  let mounted
  ctx.inject?.(['shell', 'subprocess'], sub => {
    let output
    try { output = require(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-subprocess-local/output'))) } catch { return }
    const shell = concrete(sub.shell)
    const subprocess = concrete(sub.subprocess)
    const current = () => concrete(sub.get('shell')) === shell && concrete(sub.get('subprocess')) === subprocess
      && shellHook?.current() && spawnHook?.current()
    const shellHook = replace(shell, 'execute', (run, _saved, _receiver, spec) => {
      const frame = currentFrame()
      if (frame?.collected !== true) return run()
      if (frame.command !== spec.command || frame.launched || !current() || !frame.current()) throw failed()
      frame.launched = true
      if ([...frame.values].some(([name, value]) => spec.dshEnv?.[name] !== value)) throw failed()
      const launch = { frame, open: true }
      return launches.run(launch, async () => {
        try { return await run() } finally { launch.open = false }
      })
    })
    const spawnHook = replace(subprocess, 'spawn', (run, saved, receiver, spec) => {
      const launch = launches.getStore()
      if (launch === undefined) return run()
      const { frame } = launch
      if (!launch.open || !current() || !frame.current() || !collects(spec.stdio.stdout) || !collects(spec.stdio.stderr)
        || [...frame.values].some(([name, value]) => spec.env?.[name] !== value)) throw failed()
      launch.open = false
      const spill = output.prepareManagedProcessBinding({ onSpillFailure: () => ctx.logger.warn('Secret command output spill failed') })
      const collector = (channel) => {
        const mode = spec.stdio[channel]
        return new output.OutputCollector(mode.maxBytes, channel, mode.spill && { ...spill, dir: spill.spillDir, maxBytes: mode.spill.maxBytes,
          onFailure: spill.onSpillFailure })
      }
      const stdout = collector('stdout')
      const stderr = collector('stderr')
      const { mask, lookahead } = frame.capture()
      const process = Reflect.apply(saved, receiver, [{ ...spec, stdio: { ...spec.stdio, stdout: 'pipe', stderr: 'pipe' } }])
      if (!process.stdout || !process.stderr) {
        process.terminate()
        void process.done.catch(() => {})
        throw failed()
      }
      const captureLifetime = { mask }
      activeCaptures.add(captureLifetime)
      let errored = false
      const failure = () => { errored = true }
      const outputClosed = [capture(process.stdout, stdout, mask, lookahead, failure), capture(process.stderr, stderr, mask, lookahead, failure)]
      const reported = process.done.then(value => ({ value }), error => ({ error: redact(error, mask), failed: true }))
      // The provider outcome can settle on a grace timer while a raw pipe is
      // open. Keep the matcher through confirmed range exit and both drains.
      const rangeExited = Promise.resolve().then(() => process.waitForExit()).catch(() => false)
      const done = Promise.all([reported, rangeExited, ...outputClosed]).then(([report, exited]) => {
        if (!exited) throw failed()
        activeCaptures.delete(captureLifetime)
        captureLifetime.mask = undefined
        if (errored) throw failed()
        if (report.failed) throw report.error
        return report.value
      })
      return { ...process, stdout: undefined, stderr: undefined, collected: { stdout, stderr }, done }
    })
    const lifetime = { current }
    mounted = lifetime
    sub.effect(() => () => {
      if (mounted === lifetime) mounted = undefined
      spawnHook?.dispose()
      shellHook?.dispose()
    }, 'ds-bot: secret shell capture')
  })
  return () => mounted?.current() === true
}
