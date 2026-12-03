import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { timingSafeEqual } from 'node:crypto'
import router, { DoctorVoter, LEASE_MS } from '../src/index.ts'
import { createCloudDoctor, doctorCloudApi } from '../../bots-dsh/src/host/doctor-cloud.js'
import { doctorCheckpoints } from '../../bots-dsh/src/host/doctor-failover.js'
import { doctorCopy } from '../../bots-dsh/src/host/doctor-tools.js'
import { replicaHandler } from '../../../server/doctor-replica.mjs'

// workerd supplies this WebCrypto extension. The rest runs against Web Fetch
// and Streams, with the network, storage and clock under test control.
const originalCompare = crypto.subtle.timingSafeEqual
if (!originalCompare) Object.defineProperty(crypto.subtle, 'timingSafeEqual', { value: timingSafeEqual })
afterEach(() => mock.restore())

const textDecoder = new TextDecoder()
const issuer = 'https://id.example.test'
const proxyToken = 'proxy-secret'
const fleetToken = 'fleet-secret'

function setupRoute(transport) {
  let now = 100_000
  spyOn(Date, 'now').mockImplementation(() => now)
  spyOn(globalThis, 'fetch').mockImplementation(transport)
  const data = new Map()
  const votes = []
  const storage = {
    async transaction(callback) {
      await votes.shift()?.()
      return callback({
        get: key => structuredClone(data.get(key)),
        put: (key, value) => data.set(key, structuredClone(value)),
      })
    },
  }
  const env = {
    DOCTOR_PROXY_TOKEN: proxyToken, DOCTOR_FLEET_TOKEN: fleetToken,
    DOCTOR_REPLICAS: { a: 'https://a.example.test', b: 'https://b.example.test' },
  }
  let object = new DoctorVoter({ storage }, env)
  env.VOTER = { idFromName: name => name, get: () => object }
  const request = (path, { method = 'GET', body, secret = proxyToken, headers = {}, ...options } = {}) =>
    router.fetch(new Request('https://edge.example.test' + path, {
      ...options, method, headers: { authorization: 'Bearer ' + secret, ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }), env)
  const beat = (id, healthy = true) => request('/internal/heartbeat', {
    method: 'POST', body: { id, healthy }, secret: fleetToken,
  })
  return {
    request, beat, votes,
    advance: ms => { now += ms },
    restartVoter: () => { object = new DoctorVoter({ storage }, env) },
  }
}

describe('Doctor voter', () => {
  test('leases elect a standby seconds after the active replica stops heartbeating', async () => {
    const route = setupRoute(url => Response.json(new URL(url).hostname))
    await route.beat('a')
    await route.beat('b')
    expect(await (await route.request('/v1/doctor/history')).json()).toBe('a.example.test')
    route.advance(LEASE_MS - 1)
    await route.beat('b')
    route.advance(1)
    route.restartVoter()
    expect(await (await route.request('/v1/doctor/history')).json()).toBe('b.example.test')
    await route.beat('a')
    expect(await (await route.request('/v1/doctor/history')).json()).toBe('b.example.test')
  })

  test('explicitly unhealthy replicas are evicted before their leases expire', async () => {
    const route = setupRoute(url => Response.json(new URL(url).hostname))
    await route.beat('a')
    await route.beat('b')
    await route.request('/v1/doctor/history')
    await route.beat('a', false)
    expect(await (await route.request('/v1/doctor/history')).json()).toBe('b.example.test')
    await route.beat('b', false)
    const offline = await route.request('/v1/doctor/stream')
    expect(offline.status).toBe(503)
    expect(offline.headers.get('retry-after')).toBe('1')
  })

  test('failed headers fail over immediately with the same POST and evict the failed origin', async () => {
    const calls = []
    const route = setupRoute(async (url, options) => {
      calls.push({ url, body: JSON.parse(textDecoder.decode(options.body)), headers: options.headers })
      if (url.startsWith('https://a.')) return new Response(null, { status: 503 })
      return Response.json({ turnId: 'one' })
    })
    await route.beat('a')
    await route.beat('b')
    const opts = {
      method: 'POST', body: { turnId: 'one' },
      headers: { 'x-doctor-subject': 'convidada', 'x-forwarded-host': 'other.example.test' },
    }
    expect(await (await route.request('/v1/doctor/message', opts)).json()).toEqual({ turnId: 'one' })
    await route.beat('a')
    await route.request('/v1/doctor/message', opts)
    expect(calls.map(call => new URL(call.url).hostname)).toEqual(['a.example.test', 'b.example.test', 'b.example.test'])
    for (const call of calls) {
      expect(call.body).toEqual(opts.body)
      expect(call.headers.get('authorization')).toBe('Bearer ' + fleetToken)
      expect(call.headers.get('x-doctor-subject')).toBe('convidada')
      expect(call.headers.has('x-forwarded-host')).toBe(false)
    }
  })

  for (const status of [500, 502, 503, 504, 520, 521, 530, 302]) {
    test('fails over on origin status ' + status, async () => {
      const route = setupRoute(url => url.startsWith('https://a.')
        ? new Response(null, { status }) : Response.json('standby'))
      await route.beat('a')
      await route.beat('b')
      expect(await (await route.request('/v1/doctor/history')).json()).toBe('standby')
    })
  }

  test('fails over when stream ingress serves an HTML error', async () => {
    const route = setupRoute(url => url.startsWith('https://a.')
      ? new Response('<html>Not found</html>', { status: 404, headers: { 'content-type': 'text/html' } })
      : new Response(': Doctor\n\n', { headers: { 'content-type': 'text/event-stream' } }))
    await route.beat('a')
    await route.beat('b')
    expect(await (await route.request('/v1/doctor/stream')).text()).toBe(': Doctor\n\n')
  })

  test('a header timeout fails over to the standby', async () => {
    const route = setupRoute((url, { signal }) => {
      if (url.startsWith('https://b.')) return Response.json('standby')
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    await route.beat('a')
    await route.beat('b')
    expect(await (await route.request('/v1/doctor/history')).json()).toBe('standby')
  })

  test('a canceled caller does not evict the active replica', async () => {
    const abort = new AbortController()
    const route = setupRoute(url => {
      if (!abort.signal.aborted) {
        abort.abort()
        throw abort.signal.reason
      }
      return Response.json(new URL(url).hostname)
    })
    await route.beat('a')
    await route.beat('b')
    await route.request('/v1/doctor/history', { signal: abort.signal })
    expect(await (await route.request('/v1/doctor/history')).json()).toBe('a.example.test')
  })

  test('a local retry keeps the active replica re-elected by a concurrent request', async () => {
    let failed = false
    const route = setupRoute(async url => {
      if (failed) return Response.json(new URL(url).hostname)
      failed = true
      route.votes.push(undefined, async () => {
        route.advance(3000)
        await route.beat('b')
        expect(await (await route.request('/v1/doctor/history')).json()).toBe('b.example.test')
      })
      return new Response(null, { status: 503 })
    })
    await route.beat('b')
    expect((await route.request('/v1/doctor/history')).status).toBe(503)
    await route.beat('a')
    expect(await (await route.request('/v1/doctor/history')).json()).toBe('b.example.test')
  })

  test('origin failure sets backoff after its lease expires during the fetch', async () => {
    let calls = 0
    const route = setupRoute(() => {
      if (++calls > 1) return Response.json('recovered')
      route.advance(LEASE_MS)
      return new Response(null, { status: 503 })
    })
    await route.beat('a')
    expect((await route.request('/v1/doctor/history')).status).toBe(503)
    await route.beat('a')
    expect((await route.request('/v1/doctor/history')).status).toBe(503)
    expect(calls).toBe(1)
    route.advance(3000)
    expect(await (await route.request('/v1/doctor/history')).json()).toBe('recovered')
  })

  test('routes incremental SSE bytes and the reconnect cursor', async () => {
    let output
    const route = setupRoute((url, options) => {
      expect(url).toBe('https://a.example.test/v1/doctor/stream?turn=one')
      expect(options.headers.get('last-event-id')).toBe('7')
      return new Response(new ReadableStream({ start(controller) { output = controller } }), {
        headers: { 'content-type': 'text/event-stream' },
      })
    })
    await route.beat('a')
    const response = await route.request('/v1/doctor/stream?turn=one', { headers: { 'last-event-id': '7' } })
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    const reader = response.body.getReader()
    output.enqueue(new TextEncoder().encode('id: 8\nevent: text\ndata: {"text":"Oi"}\n\n'))
    expect(textDecoder.decode((await reader.read()).value)).toContain('id: 8')
    output.close()
    expect((await reader.read()).done).toBe(true)
  })

  test('rejects unauthenticated requests, unlisted replicas and open proxy paths', async () => {
    const route = setupRoute(() => { throw new Error('no outbound fetch expected') })
    expect((await route.request('/v1/doctor/stream', { secret: fleetToken })).status).toBe(401)
    expect((await route.request('/internal/heartbeat', { method: 'POST', body: { id: 'a', healthy: true } })).status).toBe(401)
    expect((await route.beat('https://unlisted.example.test')).status).toBe(400)
    expect((await route.request('/metrics')).status).toBe(404)
  })
})

function memoryKv() {
  let seq = 0
  const keys = new Map()
  const commit = (key, value, rev) => {
    if ((keys.get(key)?.revision ?? 0) !== rev) throw Object.assign(new Error('wrong revision'), { code: 10164 })
    const snapshot = JSON.parse(textDecoder.decode(value))
    keys.set(key, { revision: ++seq, operation: 'PUT', json: () => structuredClone(snapshot) })
  }
  return {
    get: async key => keys.get(key),
    create: async (key, value) => commit(key, value, 0),
    update: async (key, value, rev) => commit(key, value, rev),
  }
}

test('a later JetStream revision rejects a stale replica checkpoint', async () => {
  const kv = memoryKv()
  const active = doctorCheckpoints(kv)
  const standby = doctorCheckpoints(kv)
  expect(await active.write('thread', 0, { turns: ['greeting'] })).toBe(true)
  const saved = await standby.read('thread')
  expect(await active.write('thread', saved.revision, { turns: ['greeting', 'answer'] })).toBe(true)
  expect(await standby.write('thread', saved.revision, { turns: ['greeting', 'stale'] })).toBe(false)
  expect((await standby.read('thread')).state).toEqual({ turns: ['greeting', 'answer'] })
})

test('replica health fails closed when shared checkpoints are unavailable', async () => {
  const replica = replicaHandler(() => { throw new Error('health must not dispatch Doctor') }, {
    secret: fleetToken, check: async () => false,
  })
  const url = 'https://a.example.test/health'
  expect((await replica(new Request(url))).status).toBe(401)
  expect((await replica(new Request(url, { headers: { authorization: 'Bearer ' + fleetToken } }))).status).toBe(503)
})

function createFleet({ cloud = () => { throw new Error('unexpected Arca request') } } = {}) {
  const kv = memoryKv()
  const alive = new Map()
  const requests = new Map()
  const origins = new Map(['a', 'b'].map(id => [id,
    replicaHandler(createCloudDoctor({
      store: doctorCheckpoints(kv), issuer, pollMs: 1,
      classify: async () => 'routine',
      cloudApi: doctorCloudApi('https://arca.example.test', cloud),
    }), { secret: fleetToken, check: async () => true }),
  ]))
  const route = setupRoute((url, options) => {
    const id = new URL(url).hostname.split('.')[0]
    if (alive.get(id) === false) throw new TypeError('connection lost')
    const socket = new AbortController()
    requests.set(id, socket)
    return origins.get(id)(new Request(url, {
      ...options, signal: AbortSignal.any([socket.signal, options.signal]),
    }))
  })
  function request(path, options = {}, sub = 'convidada') {
    return route.request(path, {
      ...options,
      headers: {
        'x-doctor-issuer': issuer, 'x-doctor-subject': sub, 'x-doctor-invite': 'invite-one',
        'x-doctor-name': encodeURIComponent('Convidada'), 'x-doctor-session': sub + '-session',
        ...options.headers,
      },
    })
  }
  const submit = (id, input, sub) => request('/v1/doctor/message', {
    method: 'POST', body: { ...input, turnId: id },
  }, sub)
  const stream = (id, last, sub) => request('/v1/doctor/stream?turn=' + id, {
    headers: last ? { 'last-event-id': String(last) } : {},
  }, sub)
  const history = sub => request('/v1/doctor/history', {}, sub)
  return {
    ...route, submit, stream, history,
    stop(id) {
      alive.set(id, false)
      requests.get(id)?.abort()
    },
  }
}

function events(sse) {
  return sse.split('\n\n').filter(frame => frame.includes('event: ')).map(frame => {
    const [id, event, data] = ['id', 'event', 'data'].map(key => frame.split('\n')
      .find(line => line.startsWith(key + ': '))?.slice(key.length + 2))
    return { id: Number(id), event, data: JSON.parse(data) }
  })
}

const spec = (event, type) => {
  expect(event.event).toBe('card')
  const { root, elements } = event.data
  expect(Object.keys(elements)).toEqual([root])
  expect(elements[root].type).toBe(type)
  expect(elements[root].children).toEqual([])
  return elements[root].props
}

function deploymentStream(event, data, keepOpen = false) {
  const body = new ReadableStream({
    start(output) {
      output.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
      if (!keepOpen) output.close()
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

test('replicas preserve the invitee interview and isolate history and turns by verified subject', async () => {
  const fleet = createFleet()
  await fleet.beat('a')
  await fleet.beat('b')
  async function turn(id, input) {
    expect((await fleet.submit(id, input)).status).toBe(200)
    return events(await (await fleet.stream(id)).text())
  }
  const intro = await turn('hello')
  expect(intro[0].data.text).toContain('Oi, Convidada!')
  expect((await turn('first', { message: 'Quero organizar minha rotina.' }))[0].data.text).toBe(doctorCopy.followupRoutine)
  fleet.stop('a')
  const family = await turn('second', { message: 'Quero organizar minhas reuniões.' })
  expect(spec(family[1], 'FamilyMenuCard').items).toEqual(['Automagik', 'Genie', 'Omni', 'Mykes'])
  expect((await (await fleet.history('convidada')).json()).turns.map(item => item.id)).toEqual(['hello', 'first', 'second'])
  expect((await (await fleet.history('ana')).json()).turns).toEqual([])
  expect((await fleet.stream('first', 0, 'ana')).status).toBe(404)
  expect((await fleet.submit('first', { message: 'uma resposta diferente' })).status).toBe(409)
})

test('a lost live stream resumes the same deploy and cursor on the standby', async () => {
  let ready = false
  const writes = []
  const fleet = createFleet({ cloud: async (url, options) => {
    expect(options.headers.get('cookie')).toBe('__Host-arca_session=convidada-session')
    const path = new URL(url).pathname
    if (path === '/v1/welcome') return Response.json({ authenticated: true })
    if (path === '/v1/templates') return Response.json({ templates: [{ id: 'automagik' }] })
    if (path === '/v1/projects' || path === '/v1/projects/proj/deploys') {
      writes.push(options.headers.get('idempotency-key'))
      return Response.json({ id: path.endsWith('/deploys') ? 'deploy' : 'proj' })
    }
    expect(path).toBe('/v1/projects/proj/deploys/deploy/stream')
    expect(options.headers.get('accept')).toBe('text/event-stream')
    if (ready) return deploymentStream('ready', { url: 'https://workspace.example.test' })
    return deploymentStream('progress', {
      stage: 2,
      card: { root: 'progress', elements: { progress: { props: { progress: 50, status: '<script>never render</script>' } } } },
    }, true)
  } })
  await fleet.beat('a')
  await fleet.beat('b')
  await fleet.submit('hello')
  await (await fleet.stream('hello')).text()
  await fleet.submit('install', { action: 'install' })
  const running = (await fleet.stream('install')).body.getReader()
  let transcript = ''
  while (!transcript.includes(doctorCopy.stepInstall)) {
    const part = await running.read()
    expect(part.done).toBe(false)
    transcript += textDecoder.decode(part.value)
  }
  const before = events(transcript)
  expect(spec(before.at(-1), 'InstallProgressCard')).toMatchObject({ progress: 50, status: doctorCopy.stepInstall })
  expect(before.find(event => event.event === 'deployment').data).toEqual({ projectId: 'proj', deployId: 'deploy' })
  fleet.stop('a')
  await running.cancel()
  ready = true
  const resumed = events(await (await fleet.stream('install', before.at(-1).id)).text())
  expect(resumed[0].id).toBe(before.at(-1).id + 1)
  expect(resumed.find(event => event.event === 'ready').data.url).toBe('https://workspace.example.test/')
  expect(spec(resumed.find(event => event.data.elements?.card.type === 'OpenProductCard'), 'OpenProductCard').label).toBe('Abrir Automagik')
  expect(resumed.at(-1).event).toBe('done')
  expect(new Set(writes).size).toBe(2)
  expect(writes).toHaveLength(2)
  expect((await (await fleet.history('convidada')).json()).turns[0].events[0].data.text).toContain('Convidada')
})

test('idempotency survives a lost deploy response, and only confirmed zero-charge failures offer a new attempt', async () => {
  const keys = []
  let settled = false
  let chargeConfirmed = false
  const fleet = createFleet({ cloud: async (url, options) => {
    const path = new URL(url).pathname
    if (path === '/v1/welcome') return Response.json({ authenticated: true })
    if (path === '/v1/templates') return Response.json({ templates: [{ product: 'automagik', id: 'template' }] })
    if (path === '/v1/projects') return Response.json({ id: 'proj' })
    if (path === '/v1/projects/proj/deploys') {
      keys.push(options.headers.get('idempotency-key'))
      if (!settled) {
        settled = true
        throw new TypeError('lost Arca response after commit')
      }
      const body = JSON.parse(options.body)
      return Response.json({ id: body.retryOf === 'deploy' ? 'retry' : 'deploy' })
    }
    if (path.endsWith('/retry/stream')) return deploymentStream('ready', { url: 'https://workspace.example.test/' })
    return deploymentStream('failed', chargeConfirmed ? { chargedCredits: 0 } : {})
  } })
  await fleet.beat('a')
  await fleet.beat('b')
  await fleet.submit('install', { action: 'install' })
  expect(events(await (await fleet.stream('install')).text()).at(-1).event).toBe('error')
  fleet.stop('a')
  const uncertain = events(await (await fleet.stream('install', 1)).text())
  expect(uncertain.find(event => event.event === 'failed').data).not.toHaveProperty('chargedCredits')
  expect(spec(uncertain.at(-2), 'ErrorRecoveryCard').recovery).toBe(doctorCopy.retryStatus)
  expect(keys[0]).toBe(keys[1])
  chargeConfirmed = true
  await fleet.submit('check', { action: 'retry' })
  const checked = events(await (await fleet.stream('check')).text())
  expect(checked.find(event => event.event === 'failed').data.chargedCredits).toBe(0)
  expect(spec(checked.at(-2), 'ErrorRecoveryCard').error).toBe(doctorCopy.errorFailed)
  expect(keys).toHaveLength(2)
  await fleet.submit('retry', { action: 'retry' })
  expect(events(await (await fleet.stream('retry')).text()).some(event => event.event === 'ready')).toBe(true)
  expect(keys[2]).not.toBe(keys[1])
})

test('em breve notifications are bound to the invite and never select install', async () => {
  const calls = []
  const fleet = createFleet({ cloud: async (url, options) => {
    calls.push([new URL(url).pathname, JSON.parse(options.body)])
    return Response.json({ subscribed: true })
  } })
  await fleet.beat('a')
  expect((await fleet.submit('nope', { action: 'notify', product: 'automagik' })).status).toBe(400)
  await fleet.submit('notify-omni', { action: 'notify', product: 'omni' })
  expect(events(await (await fleet.stream('notify-omni')).text())[0].data.text).toContain('aviso quando Omni')
  expect(calls).toEqual([['/v1/family/omni/notify', { inviteCode: 'invite-one' }]])
})
