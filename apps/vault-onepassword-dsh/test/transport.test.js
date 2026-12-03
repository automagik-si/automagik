import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { test } from 'node:test'
import { createLifecycle } from '@automagik/vault-dsh/lifecycle'
import { createTransport } from '../src/transport.js'
import { canary, reference, vaultId } from './fixtures/fake-sdk.mjs'

const token = (...parts) => ['ops', 'synthetic', ...parts].join('_')
const sdk = new URL('./fixtures/fake-sdk.mjs', import.meta.url).href
const unavailable = { ok: false, code: 'unavailable' }
const locked = { ok: false, code: 'locked' }

function setup(t, options) {
  const workers = []
  const closed = []
  let transport
  const state = createLifecycle({ idleLock: false, cleanup: () => transport.cleanup() })
  transport = createTransport({
    state, sdk,
    spawnWorker(url, settings) {
      const worker = options?.spawnWorker?.(url, settings) ?? new Worker(url, settings)
      workers.push(worker)
      const exit = new Promise(resolve => worker.once('exit', resolve))
      closed.push(exit)
      return worker
    },
    timers: options?.timers,
  })
  t.after(() => state.dispose())
  return { state, ...transport, workers, closed }
}

function manualTimers() {
  const pending = new Set()
  return {
    pending,
    setTimeout(callback, ms) {
      // Keep Node alive while the unref'ed worker handles a request under the manual clock.
      const entry = { callback, ms, keepAlive: setTimeout(() => {}, ms) }
      pending.add(entry)
      return entry
    },
    clearTimeout(entry) {
      clearTimeout(entry.keepAlive)
      pending.delete(entry)
    },
  }
}

async function until(predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return
    await delay(5)
  }
  assert.fail('condition did not arrive')
}

for (const phase of ['open', 'resolve']) {
  for (const reason of ['crash', 'exit', 'timeout', 'abort']) {
    test(`${reason} during ${phase} settles pending requests and closes the worker`, { timeout: 5000 }, async t => {
      const timers = manualTimers()
      const worker = setup(t, { timers })
      const signal = worker.state.signal
      const auth = token(phase, { crash: 'crash', exit: 'exit' }[reason] ?? 'hang')
      let requests
      if (phase === 'open') {
        requests = [worker.open(auth)]
      } else {
        assert.equal((await worker.open(auth)).ok, true)
        requests = [worker.resolve(reference), worker.resolve(reference)]
      }
      if (reason === 'abort' || reason === 'timeout') {
        await until(() => timers.pending.size === requests.length)
        if (reason === 'abort') void worker.state.lock()
        else {
          const [timer] = timers.pending
          assert.equal(timer.ms, phase === 'open' ? 15000 : 10000)
          timer.callback()
        }
      }
      for (const result of await Promise.all(requests)) {
        assert.deepEqual(result, reason === 'abort' ? locked : unavailable)
      }
      assert.equal(timers.pending.size, 0)
      await worker.closed[0]
      await until(() => signal.aborted)
      assert.equal(worker.workers.length, 1)
    })
  }
}

test('the old worker is joined before replacement and its delayed exit cannot lock the new generation', { timeout: 5000 }, async t => {
  let first
  let releaseExit
  const { promise: finishTermination, resolve: allowTermination } = Promise.withResolvers()
  t.after(allowTermination)
  const worker = setup(t, {
    spawnWorker(url, settings) {
      const real = new Worker(url, settings)
      if (first) return real
      first = real
      const facade = new EventEmitter()
      facade.stdout = real.stdout
      facade.stderr = real.stderr
      facade.unref = () => real.unref()
      facade.postMessage = message => real.postMessage(message)
      facade.terminate = async () => {
        const code = await real.terminate()
        await finishTermination
        return code
      }
      real.on('message', message => facade.emit('message', message))
      real.on('error', error => facade.emit('error', error))
      real.on('exit', code => { releaseExit = () => facade.emit('exit', code) })
      return facade
    },
  })
  assert.equal((await worker.open(token('resolve', 'hang'))).ok, true)
  const oldRequest = worker.resolve(reference)
  const closing = worker.state.invalidate()
  const newSignal = worker.state.signal
  const replacement = worker.open(token('resolve', 'normal'))
  assert.deepEqual(await oldRequest, locked)
  await until(() => releaseExit)
  worker.workers[0].emit('message', { id: 2, ok: true, data: { secret: canary } })
  assert.equal(worker.workers.length, 1)
  allowTermination()
  await closing
  assert.equal((await replacement).ok, true)
  releaseExit()
  assert.equal(newSignal.aborted, false)
  assert.equal((await worker.resolve(reference)).data.secret, 'example-value')
})

test('an unexpected crash of the current worker clears its activation without respawning', async t => {
  const worker = setup(t)
  const signal = worker.state.signal
  assert.equal((await worker.open(token('resolve', 'reject'))).ok, true)
  worker.state.set(true, 'connection')
  assert.deepEqual(await worker.resolve(reference), unavailable)
  await until(() => signal.aborted)
  assert.equal(worker.state.connection, undefined)
  assert.equal(worker.workers.length, 1)
})

test('a worker uses an empty environment and discards fake SDK stdout, stderr, and error text', async t => {
  const captured = []
  const worker = setup(t, {
    spawnWorker(url, options) {
      assert.deepEqual(options, {
        execArgv: [], env: {}, stdout: true, stderr: true,
        resourceLimits: { maxOldGenerationSizeMb: 256 }, workerData: { sdk },
      })
      return new Worker(url, options)
    },
  })
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write
    stream.write = function (chunk, ...args) {
      captured.push(String(chunk))
      return write.call(this, chunk, ...args)
    }
    t.after(() => { stream.write = write })
  }
  assert.deepEqual(await worker.open(token('open', 'noise'), { verifyOnly: true }), unavailable)
  assert.deepEqual(await worker.closed[0], 1)
  assert.equal(captured.join('').includes(canary), false)
})

test('worker output never enters the parent streams with NODE_DEBUG=stream', () => {
  const host = fileURLToPath(new URL('./fixtures/stream-debug-host.mjs', import.meta.url))
  const { status, error, stdout, stderr } = spawnSync(process.execPath, [host], {
    env: { NODE_DEBUG: 'stream' }, encoding: 'utf8', timeout: 10000,
  })
  assert.equal(error?.code, undefined)
  assert.equal(status, 0)
  assert.equal(stdout === JSON.stringify(unavailable), true)
  const bytes = Array.from(Buffer.from(canary), byte => byte.toString(16)).join(' ')
  assert.equal((stdout + stderr).includes(canary) || stderr.includes(bytes), false)
})

test('a verification worker is disposable and a listing sends only the projected SDK data', async t => {
  const worker = setup(t)
  const auth = token('resolve', 'normal')
  assert.equal((await worker.open(auth, { verifyOnly: true })).ok, true)
  await worker.closed[0]
  assert.deepEqual(await worker.listVaults(), locked)
  assert.equal((await worker.open(auth)).ok, true)
  assert.deepEqual(await worker.listVaults(), { ok: true, data: [{ id: vaultId, title: 'Shared project' }] })
  assert.equal(JSON.stringify(await worker.listItems(vaultId)).includes(canary), false)
})
