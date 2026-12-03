import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { replicaHandler, startDoctorReplica } from '../../../server/doctor-replica.mjs'
import { createCloudDoctor, doctorCloudApi } from '../src/host/doctor-cloud.js'
import { doctorCheckpoints, doctorKey } from '../src/host/doctor-failover.js'
import { doctorCopy as copy } from '../src/host/doctor-tools.js'

const issuer = 'https://id.example.test'
const origin = 'https://arca.example.test'
const thread = doctorKey('thread-v1', issuer, 'convidada', 'invite-one')

function memoryKv() {
  let revision = 0
  const keys = new Map()
  const save = (key, bytes, expected) => {
    if ((keys.get(key)?.revision ?? 0) !== expected) {
      throw Object.assign(new Error('stale revision'), { code: 10071 })
    }
    const snapshot = JSON.parse(new TextDecoder().decode(bytes))
    keys.set(key, { operation: 'PUT', revision: ++revision, json: () => structuredClone(snapshot) })
  }
  return {
    get: async key => keys.get(key),
    create: async (key, bytes) => save(key, bytes, 0),
    update: async (key, bytes, expected) => save(key, bytes, expected),
    status: async () => ({}),
  }
}

function caller(send, { session, name } = {}) {
  const headers = {
    'x-doctor-issuer': issuer, 'x-doctor-subject': 'convidada', 'x-doctor-invite': 'invite-one',
    ...(session ? { 'x-doctor-session': session } : {}),
    ...(name ? { 'x-doctor-name': name } : {}),
  }
  return {
    submit: (turnId, input) => send('/v1/doctor/message', {
      method: 'POST', headers, body: JSON.stringify({ turnId, ...input }),
    }),
    stream: async (id, last = '0') => {
      const response = await send('/v1/doctor/stream?turn=' + id, {
        headers: { ...headers, 'last-event-id': last }, signal: AbortSignal.timeout(5000),
      })
      assert.equal(response.status, 200)
      return (await response.text()).split('\n\n').filter(chunk => chunk.includes('event: ')).map(chunk => {
        const field = name => chunk.split('\n').find(line => line.startsWith(name + ': '))?.slice(name.length + 2)
        return { id: field('id'), event: field('event'), data: JSON.parse(field('data')) }
      })
    },
  }
}

function setup({ cloud = () => { throw new Error('unexpected Arca request') }, ...options } = {}) {
  const kv = memoryKv()
  const store = doctorCheckpoints(kv)
  const doctor = createCloudDoctor({ store, issuer, cloudApi: doctorCloudApi(origin, cloud), pollMs: 1, ...options })
  return { store, client: identity => caller((path, init) => doctor(new Request(origin + path, init)), identity) }
}

async function assertError(response, status, error, message) {
  assert.equal(response.status, status)
  assert.match(response.headers.get('content-type'), /^application\/json/)
  assert.deepEqual(await response.json(), { error, message })
}

test('guest and malformed sessions cannot checkpoint install, retry or notify', async () => {
  const { client, store } = setup()
  const guest = client()
  for (const identity of [guest, client({ session: 'bad;cookie' })]) {
    for (const action of ['notify', 'install', 'retry']) {
      await assertError(await identity.submit(action, {
        action, ...(action === 'notify' ? { product: 'omni' } : {}),
      }), 401, 'session_required', copy.sessionRequired)
      assert.deepEqual(await store.read(thread), { revision: 0, state: null })
    }
  }
  assert.equal((await guest.submit('answer', { message: 'Quero ajuda.' })).status, 200)
  assert.equal((await guest.stream('answer')).at(-1).event, 'done')
})

test('an unavailable or claimed invite falls back to a nameless greeting', async () => {
  for (const failure of [404, 409, 410, 'transport']) {
    const { client } = setup({ cloud: url => {
      assert.equal(url, origin + '/v1/invites/invite-one')
      if (failure === 'transport') throw new TypeError('connection lost')
      return new Response(null, { status: failure })
    } })
    const guest = client()
    assert.equal((await guest.submit('hello')).status, 200)
    assert.deepEqual(await guest.stream('hello'), [
      { id: '1', event: 'text', data: { text: copy.greetingWithoutName } },
      { id: '2', event: 'done', data: {} },
    ])
    assert.equal((await guest.submit('answer', { message: 'Quero ajuda.' })).status, 200)
    assert.equal((await guest.stream('answer')).at(-1).event, 'done')
  }
})

test('a signed-in install streamed as a guest finishes without checkpointing progress', async () => {
  const { client, store } = setup()
  assert.equal((await client({ session: 'valid' }).submit('install', { action: 'install' })).status, 200)
  const guest = client()
  assert.deepEqual(await guest.stream('install'), [
    { id: '1', event: 'text', data: { text: copy.sessionRequired } },
    { id: '2', event: 'done', data: {} },
  ])
  assert.equal((await store.read(thread)).state.install, null)
  assert.equal((await guest.submit('answer', { message: 'Quero ajuda.' })).status, 200)
})

test('a permanent Arca refusal is committed and subsequent turns can run', async () => {
  const { client } = setup({ cloud: () => new Response(null, { status: 422 }) })
  const signedIn = client({ session: 'valid' })
  assert.equal((await signedIn.submit('notify', { action: 'notify', product: 'omni' })).status, 200)
  const reply = await signedIn.stream('notify')
  assert.deepEqual(reply.map(({ id, event }) => [id, event]), [['1', 'text'], ['2', 'done']])
  assert.deepEqual(await signedIn.stream('notify', '1'), reply.slice(1))
  assert.equal((await signedIn.submit('answer', { message: 'Quero ajuda.' })).status, 200)
  assert.equal((await signedIn.stream('answer')).at(-1).event, 'done')
})

const workspace = 'https://workspace.example.test/'
const welcome = { authenticated: true, deployment: { projectId: 'project', deployId: 'deploy' } }
const sseHeaders = { 'content-type': 'text/event-stream' }
const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

test('an unrecognized Arca session never starts install progress', async () => {
  const { client, store } = setup({ cloud: () => Response.json({ authenticated: false }) })
  const signedIn = client({ session: 'expired-session' })
  assert.equal((await signedIn.submit('install', { action: 'install' })).status, 200)
  assert.deepEqual((await signedIn.stream('install')).map(item => item.event), ['text', 'done'])
  assert.equal((await store.read(thread)).state.install, null)
  assert.equal((await signedIn.submit('answer', { message: 'Quero ajuda.' })).status, 200)
})

test('an expired or legacy pending turn gives way to a new turn', async () => {
  for (const expiresAt of [1, undefined]) {
    const { client, store } = setup()
    const guest = client()
    const pending = { id: 'abandoned', action: 'chat', message: '', events: [], expiresAt }
    assert.equal(await store.write(thread, 0, { turns: [pending], install: null }), true)
    assert.equal((await guest.submit('answer', { message: 'Quero ajuda.' })).status, 200)
    assert.deepEqual(await guest.stream('abandoned'), [
      { id: '1', event: 'text', data: { text: copy.turnExpired } },
      { id: '2', event: 'done', data: {} },
    ])
    assert.equal((await guest.stream('answer')).at(-1).event, 'done')
  }
})

test('malformed progress commits a recoverable final reply', async () => {
  const { client } = setup({ cloud: url => url.includes('/v1/welcome?')
    ? Response.json(welcome) : new Response(frame('progress', { stage: 0 }), { headers: sseHeaders }),
  })
  const signedIn = client({ session: 'valid' })
  assert.equal((await signedIn.submit('install', { action: 'install' })).status, 200)
  assert.deepEqual((await signedIn.stream('install')).map(item => item.event), ['deployment', 'text', 'done'])
  assert.equal((await signedIn.submit('answer', { message: 'Quero ajuda.' })).status, 200)
  assert.equal((await signedIn.stream('answer')).at(-1).event, 'done')
})

test('35 progress updates leave room for both terminal cards', async () => {
  const progress = Array.from({ length: 35 }, (_, i) => frame('progress', {
    stage: 2, card: { root: 'meter', elements: { meter: { props: { progress: i + 1 } } } },
  }))
  const deploy = ': ping\n\nevent: keepalive\ndata: ignored\n\n' + progress.join('') + frame('ready', { url: workspace })
  const { client } = setup({ cloud: url => url.includes('/v1/welcome?')
    ? Response.json(welcome) : new Response(deploy, { headers: sseHeaders }),
  })
  const signedIn = client({ session: 'valid' })
  assert.equal((await signedIn.submit('install', { action: 'install' })).status, 200)
  const reply = await signedIn.stream('install')
  const cards = reply.filter(item => item.event === 'card').map(item => item.data.elements[item.data.root])
  assert.equal(cards.length, 32)
  assert.equal(cards.at(-2).props.progress, 100)
  assert.equal(cards.at(-1).type, 'OpenProductCard')
  assert.deepEqual(reply.find(item => item.event === 'ready').data, { projectId: 'project', deployId: 'deploy', url: workspace })
  assert.equal(reply.at(-1).event, 'done')
})

test('the chat cap leaves room for an install and a confirmed zero-charge retry', async () => {
  const { client } = setup({ cloud: (url, options) => {
    if (url.includes('/v1/welcome?')) return Response.json(welcome)
    if (url.endsWith('/deploys')) {
      assert.deepEqual(JSON.parse(options.body), { retryOf: 'deploy' })
      return Response.json({ id: 'retry' })
    }
    if (url.endsWith('/deploy/stream')) {
      return new Response(frame('failed', { chargedCredits: 0 }), { headers: sseHeaders })
    }
    assert.ok(url.endsWith('/retry/stream'))
    return new Response(frame('ready', { url: workspace }), { headers: sseHeaders })
  } })
  const signedIn = client({ session: 'valid' })
  for (let i = 1; i <= 24; i++) {
    assert.equal((await signedIn.submit('chat-' + i, { message: 'Quero ajuda.' })).status, 200)
    assert.equal((await signedIn.stream('chat-' + i)).at(-1).event, 'done')
  }
  await assertError(await signedIn.submit('chat-25', { message: 'Mais uma.' }), 409, 'thread_full', copy.threadFull)
  assert.equal((await signedIn.submit('install', { action: 'install' })).status, 200)
  assert.ok((await signedIn.stream('install')).some(item => item.event === 'failed'))
  assert.equal((await signedIn.submit('retry', { action: 'retry' })).status, 200)
  assert.ok((await signedIn.stream('retry')).some(item => item.event === 'ready'))
})

test('a stalled deployment read times out, cancels its body, and resumes on reconnect', async () => {
  let canceled = false
  let ready = false
  const paths = []
  const { client } = setup({ deployIdleMs: 20, cloud: url => {
    paths.push(new URL(url).pathname)
    if (url.includes('/v1/welcome?')) return Response.json(welcome)
    const body = ready ? frame('ready', { url: workspace }) : new ReadableStream({
      start(output) { output.enqueue(new TextEncoder().encode(': keepalive\n\n')) },
      cancel() { canceled = true },
    })
    return new Response(body, { headers: sseHeaders })
  } })
  const signedIn = client({ session: 'valid' })
  assert.equal((await signedIn.submit('install', { action: 'install' })).status, 200)
  const interrupted = await signedIn.stream('install')
  assert.deepEqual(interrupted.map(item => item.event), ['deployment', 'error'])
  assert.equal(interrupted.at(-1).id, undefined)
  assert.equal(canceled, true)
  ready = true
  const resumed = await signedIn.stream('install', interrupted[0].id)
  assert.equal(resumed[0].id, '2')
  assert.equal(resumed.at(-1).event, 'done')
  assert.deepEqual(paths, ['/v1/welcome', '/v1/projects/project/deploys/deploy/stream', '/v1/projects/project/deploys/deploy/stream'])
})

test('a stale JetStream revision cannot overwrite the checkpoint', async () => {
  const kv = memoryKv()
  const active = doctorCheckpoints(kv)
  const standby = doctorCheckpoints(kv)
  assert.equal(await active.write(thread, 0, { turns: [] }), true)
  const snapshot = await standby.read(thread)
  assert.equal(await active.write(thread, snapshot.revision, { turns: ['current'] }), true)
  assert.equal(await standby.write(thread, snapshot.revision, { turns: ['stale'] }), false)
  assert.deepEqual((await standby.read(thread)).state.turns, ['current'])
})

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'doctor-cloud-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('the packaged cards load with only bots-dsh files and match the PT-BR source bytes', async t => {
  const dir = await scratch(t)
  const manifest = new URL('../package.json', import.meta.url)
  const { files } = JSON.parse(await readFile(manifest, 'utf8'))
  assert.ok(files.includes('src/host/'))
  await copyFile(manifest, join(dir, 'package.json'))
  const host = join(dir, 'src', 'host')
  await mkdir(host, { recursive: true })
  for (const file of ['doctor-tools.js', 'doctor-copy.json']) {
    await copyFile(new URL('../src/host/' + file, import.meta.url), join(host, file))
  }
  const packaged = await import(pathToFileURL(join(host, 'doctor-tools.js')).href)
  const source = new URL('../../locale-pt-br-dsh/locale/cloud-doctor.json', import.meta.url)
  assert.deepEqual(await readFile(join(host, 'doctor-copy.json')), await readFile(source))
  assert.equal(packaged.openProductCard().elements.card.props.label, copy.openLabel)
})

async function replicaConfig(t, port = 8788) {
  const dir = await scratch(t)
  const creds = join(dir, 'creds')
  await writeFile(creds, 'fake NATS credentials')
  const env = {
    DOCTOR_NATS_SERVERS: 'nats://127.0.0.1:1', DOCTOR_NATS_CREDS: creds, DOCTOR_NATS_BUCKET: 'TEST_DOCTOR',
    DOCTOR_REPLICA_ID: 'a', DOCTOR_ROUTER_ORIGIN: 'https://router.example.test', DOCTOR_FLEET_TOKEN: 'fleet-secret',
    DOCTOR_ARCA_ORIGIN: origin, DOCTOR_ISSUER: issuer, DOCTOR_PROVIDER: 'fake', DOCTOR_MODEL: 'fake-model',
    DOCTOR_HOST: '127.0.0.1', DOCTOR_PORT: String(port), DOCTOR_DEPLOY_IDLE_MS: '500',
  }
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
}

function fakeReplica() {
  const kv = memoryKv()
  const llmCalls = []
  let closed = 0
  return {
    llmCalls,
    closed: () => closed,
    ctx: { llm: {
      resolveModelInfo: async (provider, model) => assert.deepEqual([provider, model], ['fake', 'fake-model']),
      async *stream(options) {
        llmCalls.push(options)
        yield { type: 'block-end', block: { type: 'text', text: ' Team ' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    } },
    dependencies: {
      connect: async ({ servers, authenticator }) => {
        assert.deepEqual(servers, ['nats://127.0.0.1:1'])
        assert.equal(authenticator, 'fake NATS credentials')
        return { isClosed: () => closed > 0, close: async () => { closed++ } }
      },
      credsAuthenticator: bytes => bytes.toString(),
      Kvm: class {
        open(bucket, options) {
          assert.equal(bucket, 'TEST_DOCTOR')
          assert.deepEqual(options, { allow_direct: false, timeout: 1200 })
          return kv
        }
      },
    },
  }
}

async function loopbackPort() {
  const reservation = createServer()
  await new Promise((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve))
  const { port } = reservation.address()
  await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()))
  return port
}

test('startDoctorReplica serves loopback HTTP with fake NATS, DSH and router', { timeout: 5000 }, async t => {
  const port = await loopbackPort()
  await replicaConfig(t, port)
  const realFetch = globalThis.fetch
  const heartbeat = Promise.withResolvers()
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    try {
      assert.equal(url, 'https://router.example.test/internal/heartbeat')
      assert.deepEqual(JSON.parse(options.body), { id: 'a', healthy: true })
      assert.equal(options.headers.authorization, 'Bearer fleet-secret')
      heartbeat.resolve()
    } catch (error) { heartbeat.reject(error) }
    return new Response(null, { status: 204 })
  })
  const replica = fakeReplica()
  let dispose
  replica.ctx.effect = mount => { dispose = mount() }
  const send = (path, options) => realFetch('http://127.0.0.1:' + port + path, {
    ...options, headers: { ...options?.headers, authorization: 'Bearer fleet-secret' },
  })
  await startDoctorReplica(replica.ctx, replica.dependencies)
  t.after(dispose)
  await heartbeat.promise
  assert.equal((await send('/health')).status, 204)
  await assertError(await realFetch('http://127.0.0.1:' + port + '/health'), 401, 'fleet_unauthorized', copy.fleetUnauthorized)
  await assertError(await send('/v1/doctor/message', {
    method: 'POST', body: 'x'.repeat(25 * 1024),
  }), 413, 'request_too_large', copy.requestTooLarge)
  const client = caller(send, { name: 'Convidada' })
  assert.equal((await client.submit('hello')).status, 200)
  assert.match((await client.stream('hello'))[0].data.text, /Oi, Convidada!/)
  assert.equal((await client.submit('answer', { message: 'Quero ajuda.' })).status, 200)
  assert.equal((await client.stream('answer'))[0].data.text, copy.followupTeam)
  assert.equal(replica.llmCalls[0].sessionId, thread)
  assert.deepEqual(replica.llmCalls[0].tools, [])
  assert.match(replica.llmCalls[0].system, /português/i)
})

test('startDoctorReplica closes NATS when the DSH effect scope has unloaded', async t => {
  await replicaConfig(t)
  const replica = fakeReplica()
  const inactive = new Error('INACTIVE_EFFECT')
  replica.ctx.effect = () => { throw inactive }
  await assert.rejects(startDoctorReplica(replica.ctx, replica.dependencies), error => error === inactive)
  assert.equal(replica.closed(), 1)
})

test('replica handler refuses a caller when the fleet secret is absent', async () => {
  const replica = replicaHandler(() => assert.fail('unexpected dispatch'), { secret: undefined })
  const response = await replica(new Request(origin + '/v1/doctor/history', {
    headers: { authorization: 'Bearer undefined' },
  }))
  await assertError(response, 401, 'fleet_unauthorized', copy.fleetUnauthorized)
})
