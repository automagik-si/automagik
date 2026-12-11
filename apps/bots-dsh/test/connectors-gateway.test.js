import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { mailSecretName } from '../src/host/connectors/mail/presets.js'
import { createGateway, CUSTOM_AUTH_FAILED } from '../src/host/connectors/gateway.js'
import { createSecretStore, STORE_FILE, STORE_PENDING } from '../src/host/secret-store.js'
import { createRuntime } from '../index.js'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeContext } from './fake-ctx.js'
import { rosterBytes, scratch } from './fixtures/w1-format-profile.mjs'

const storeRows = home => {
  const storage = createSecretStore(home, { service: () => undefined })
  return [...storage.view(storage.snapshot()).rows.values()]
}

const pendingStoreBytes = home => {
  const path = join(home, STORE_PENDING)
  return existsSync(path) ? readFileSync(path) : undefined
}

test('a direct connector mutation cannot create a key or publish a roster during a trial', async t => {
  const home = scratch(t)
  const ctx = fakeContext({ services: { secretSources: {} } })
  t.after(() => ctx.dispose())
  const rt = createRuntime(ctx, { home, github: false })
  await rt.load()
  const before = readFileSync(rt.statePath)
  rt.stateWriteProof = () => 'held'
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Held connector sign-in reached OAuth discovery'))
  await assert.rejects(rt.connectorEndpoint('connector-add', {
    name: 'Fixture', command: 'fixture-never-exec', env: { TOKEN: 'fixture-credential-value' },
  }), /after the update commits/)
  await assert.rejects(rt.connectorEndpoint('connector-connect', { id: 'notion' }), /after the update commits/)
  assert.equal(fetch.mock.callCount(), 0)
  assert.equal(existsSync(join(home, 'connector-key')), false)
  assert.deepEqual(readFileSync(rt.statePath), before)
  assert.equal(rt.state.connectors, undefined)
})

test('a hold refuses new mail accounts and removal, and lets an admitted login finish', async t => {
  const ctx = fakeContext({ services: { secretSources: {} } })
  t.after(() => ctx.dispose())
  const home = scratch(t)
  writeFileSync(join(home, 'state.json'), rosterBytes(2))
  let proof = 'steady'
  const connect = t.mock.fn(async () => {
    proof = 'held'
    return { close: async () => {} }
  })
  const fetch = t.mock.fn(() => assert.fail('Held Google sign-in reached discovery'))
  const rt = createRuntime(ctx, { home, github: false, mail: { connect, fetch } })
  await rt.load()
  rt.stateWriteProof = () => proof
  const existing = 'existing@example.test'
  const password = 'fixture-existing-password'
  const add = address => rt.connectorEndpoint('mail-account-add', { address, provider: 'qq', password })
  await add(existing)
  const name = mailSecretName(existing, 'PASSWORD')
  assert.equal(rt.secretValue(name), password)
  const roster = readFileSync(rt.statePath)
  const secretsFile = join(home, STORE_FILE)
  const secrets = readFileSync(secretsFile)
  const pending = pendingStoreBytes(home)
  assert.equal(Object.values(JSON.parse(roster).connectors.mail.accounts)[0].address, existing)
  assert.equal(storeRows(home).find(row => row.name === name)?.value, password)

  const refused = { code: 'bot/refused', message: 'Connectors can be changed after the update commits.' }
  await assert.rejects(add('second@example.test'), refused)
  await assert.rejects(rt.connectorEndpoint('mail-account-add', { google: true }), refused)
  await assert.rejects(rt.connectorEndpoint('mail-account-remove', { address: existing }), refused)
  assert.equal(connect.mock.callCount(), 1)
  assert.equal(fetch.mock.callCount(), 0)
  assert.deepEqual(readFileSync(rt.statePath), roster)
  assert.deepEqual(readFileSync(secretsFile), secrets)
  assert.deepEqual(pendingStoreBytes(home), pending)
  assert.equal(rt.secretValue(name), password)
})

async function refreshAcrossHold(t, failRosterSave = false, staged = false) {
  const ctx = fakeContext({ services: { secretSources: {} } })
  t.after(() => ctx.dispose())
  const home = scratch(t)
  writeFileSync(join(home, 'state.json'), rosterBytes(2, staged ? {} : { roles: [] }))
  const rt = createRuntime(ctx, { home, github: false })
  await rt.load()
  rt.state.connectors = { notion: {
    oauth: { authorizationServerUrl: 'https://fixture.test' }, client: { via: 'manual', clientId: 'fake-client' },
  } }
  await rt.save({ required: true })
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_REFRESH', value: 'fixture-old-refresh', scope: [] })
  const beforeRoster = JSON.parse(readFileSync(rt.statePath))
  assert.equal(beforeRoster.version, staged ? 4 : 2)
  const expectedActivations = beforeRoster.positions === 1
    ? ['w1-positions-v1', 'w1-solver-stage-v1']
    : ['w1-solver-stage-v1']
  if (staged) {
    assert.deepEqual(beforeRoster.stateActivations, expectedActivations)
    assert.ok(beforeRoster.solverMigrationV1.bots.length > 0)
  }
  let proof = 'steady'
  rt.stateWriteProof = () => proof
  const posted = Promise.withResolvers()
  const provider = Promise.withResolvers()
  const fetch = t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input?.url ?? input)
    if (url === 'https://fixture.test/.well-known/oauth-authorization-server') {
      return Response.json({ issuer: 'https://fixture.test', authorization_endpoint: 'https://fixture.test/auth',
        token_endpoint: 'https://fixture.test/token', response_types_supported: ['code'] })
    }
    assert.equal(url, 'https://fixture.test/token')
    posted.resolve()
    return provider.promise
  })
  const refresh = rt.connectorsInternals.refreshConnector('notion')
  await Promise.race([posted.promise, refresh.then(() => assert.fail('The token request never started'))])
  proof = 'held'
  if (failRosterSave) {
    const save = rt.save.bind(rt)
    t.mock.method(rt, 'save', (...args) => {
      if (rt.secretValue('CONNECTOR_NOTION_TOKEN') === 'fixture-new-access') throw new Error('fixture roster unavailable')
      return save(...args)
    })
  }
  provider.resolve(Response.json({ access_token: 'fixture-new-access', refresh_token: 'fixture-new-refresh', token_type: 'Bearer' }))
  assert.equal(await refresh, !failRosterSave, rt.connectorsInternals.statuses.get('notion')?.error)
  const secrets = storeRows(home)
  for (const [name, value] of [['CONNECTOR_NOTION_REFRESH', 'fixture-new-refresh'], ['CONNECTOR_NOTION_TOKEN', 'fixture-new-access']]) {
    assert.equal(rt.secretValue(name), value)
    assert.equal(secrets.find(row => row.name === name)?.value, value)
  }
  const after = JSON.parse(readFileSync(rt.statePath))
  assert.deepEqual(after.connectors, beforeRoster.connectors)
  assert.equal(after.version, beforeRoster.version)
  if (staged) {
    assert.deepEqual(after.stateActivations, expectedActivations)
    assert.deepEqual(after.solverMigrationV1, beforeRoster.solverMigrationV1)
  } else assert.equal(after.stateActivations, undefined)
  assert.equal(existsSync(join(home, 'connector-key')), false)
  const requests = fetch.mock.callCount()
  assert.equal(await rt.connectorsInternals.refreshConnector('notion'), false)
  assert.equal(fetch.mock.callCount(), requests)
}

test('an admitted OAuth refresh retains the provider response across an update hold', t => refreshAcrossHold(t))
test('a roster save failure after storing an OAuth response preserves the rotated refresh token', t => refreshAcrossHold(t, true))
test('an admitted OAuth refresh retains the provider response across a hold on a staged roster', t => refreshAcrossHold(t, false, true))
test('a failed staged roster save preserves the rotated refresh token', t => refreshAcrossHold(t, true, true))

test('Gmail refresh retains rotated credentials during an update hold', async t => {
  const ctx = fakeContext({ services: { secretSources: {} } })
  t.after(() => ctx.dispose())
  const home = scratch(t)
  const seed = JSON.parse(rosterBytes(2))
  seed.bots.a.sessionId = 'reader-session'
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const address = 'reader@example.test'
  for (const key of ['AUTOMAGIK_GOOGLE_OAUTH_CLIENT_ID', 'AUTOMAGIK_GOOGLE_OAUTH_CLIENT_SECRET']) {
    const previous = process.env[key]
    process.env[key] = 'fixture'
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const fetch = async (input, options) => {
    const url = new URL(input?.url ?? input)
    if (url.hostname === 'accounts.google.com' && url.pathname === '/token') {
      return Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'Bearer' })
    }
    assert.equal(url.hostname, 'gmail.googleapis.com')
    const token = new Headers(options.headers).get('authorization')
    return token === 'Bearer new-access' ? Response.json({ messages: [] }) : new Response(null, { status: 401 })
  }
  const rt = createRuntime(ctx, { home, github: false, mail: { fetch, connect: async () => ({ close: async () => {} }) } })
  await rt.load()
  // Register the mail tools through the normal account route before exercising Gmail.
  await rt.connectorEndpoint('mail-account-add', { address: 'test@qq.com', password: 'fixture' })
  rt.state.connectors.mail.accounts.gmail = { id: 'gmail', address, auth: 'google' }
  for (const suffix of ['TOKEN', 'REFRESH']) {
    await rt.secretEndpoint('secret-set', { name: mailSecretName(address, suffix), value: 'fixture-old', scope: [] })
  }
  rt.stateWriteProof = () => 'held'
  const search = rt.teamTools.find(tool => tool.name === 'mail_search')
  const bot = Object.values(rt.state.bots)[0]
  assert.equal(await search.execute({ account: address }, { agent: { id: bot.sessionId } }), 'No matching mail.')
  const disk = storeRows(home)
  for (const [suffix, expected] of [['TOKEN', 'new-access'], ['REFRESH', 'new-refresh']]) {
    const name = mailSecretName(address, suffix)
    assert.equal(rt.secretValue(name), expected)
    assert.equal(disk.find(row => row.name === name)?.value, expected)
  }
})

for (const refreshing of [false, true]) {
  test(`an upstream stream error cannot crash the engine${refreshing ? ' during refresh' : ''}`, () => {
    const script = `
      import assert from 'node:assert/strict'
      import { createServer } from 'node:http'
      import { createGateway } from ${JSON.stringify(new URL('../src/host/connectors/gateway.js', import.meta.url).href)}
      const upstream = createServer((req, res) => {
        res.writeHead(${refreshing ? 401 : 200}, { 'content-type': 'text/event-stream' })
        res.write('data: {}\\n\\n')
        setTimeout(() => res.destroy(), 10)
      })
      await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
      const gw = createGateway({
        credential: () => ({ url: 'http://127.0.0.1:' + upstream.address().port, headers: {} }),
        readOnly: () => false,
        onUnauthorized: async () => { await new Promise(resolve => setTimeout(resolve, 30)); return false },
      })
      await gw.listen()
      try {
        const response = await fetch(gw.urlFor('svc'), { headers: gw.headers(), signal: AbortSignal.timeout(1000) })
        ${refreshing ? `// Two legal timings for the destroy: inside the refresh the gateway
        // already saw the stream error and answers 502 itself; after it, the
        // 401 headers were already forwarded and the piped body then breaks.
        // Either way the engine must answer without hanging or crashing.
        if (response.status === 502) {
          assert.match(await response.text(), /connector upstream failed/)
        } else {
          assert.equal(response.status, 401)
          await assert.rejects(response.text(), error => error.name !== 'TimeoutError' && error.name !== 'AbortError')
        }` : "await assert.rejects(response.text(), error => error.name !== 'TimeoutError' && error.name !== 'AbortError')"}
      } finally { await gw.close(); await new Promise(resolve => upstream.close(resolve)) }
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000 })
    assert.equal(result.status, 0, result.stderr || result.error?.message)
  })
}

for (const limited of [false, true]) {
  test(`a 401 that refresh cannot fix answers the call with a sign-in reason${limited ? ' (read-only list)' : ''}`, async (t) => {
    let hits = 0
    const upstream = createServer((req, res) => {
      hits += 1
      req.resume()
      req.on('end', () => { res.writeHead(401, { 'www-authenticate': 'Bearer' }); res.end() })
    })
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
    t.after(() => upstream.close())
    let refreshes = 0
    const gw = createGateway({
      credential: () => ({ url: `http://127.0.0.1:${upstream.address().port}/mcp`, headers: {} }),
      readOnly: () => limited,
      onUnauthorized: async () => { refreshes += 1; return false },
    })
    await gw.listen()
    t.after(() => gw.close())
    const method = limited ? 'tools/list' : 'tools/call'
    const response = await fetch(gw.urlFor('notion'), {
      method: 'POST',
      headers: { ...gw.headers(), accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params: { name: 'notion-search' } }),
    })
    assert.equal(response.status, 200)
    const answer = await response.json()
    assert.equal(answer.id, 7)
    assert.match(answer.error.message, /notion connector needs sign-in again.*request_connector/)
    assert.equal(refreshes, 1)
    assert.equal(hits, 1)
  })
}

test('gateway preserves MCP POST headers and bodies and reports expired sessions without replaying calls', async (t) => {
  const seen = []
  const upstream = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      seen.push({ headers: req.headers, body: Buffer.concat(chunks).toString(), url: req.url })
      res.writeHead(seen.length === 1 ? 200 : 404, {
        'content-type': seen.length === 1 ? 'text/event-stream' : 'application/json',
        'mcp-session-id': 'private-session',
      })
      res.end(seen.length === 1 ? 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n' : '{"error":"Session not found"}')
    })
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => upstream.close())
  const logs = []
  let refreshes = 0
  const gw = createGateway({
    credential: () => ({ url: `http://127.0.0.1:${upstream.address().port}/mcp?key=private-key`, headers: { Authorization: 'Bearer private-token' } }),
    readOnly: () => false,
    onUnauthorized: async () => { refreshes += 1; return false },
    log: (...args) => logs.push(args),
  })
  await gw.listen()
  t.after(() => gw.close())
  const headers = { ...gw.headers(), accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-03-26' }
  const body = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'
  const response = await fetch(gw.urlFor('notion'), { method: 'POST', headers, body })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('mcp-session-id'), 'private-session')
  assert.equal(response.headers.get('content-type'), 'text/event-stream')
  assert.match(await response.text(), /event: message/)
  assert.equal(seen[0].body, body)
  assert.equal(seen[0].headers.accept, headers.accept)
  assert.equal(seen[0].headers['mcp-protocol-version'], headers['mcp-protocol-version'])
  assert.equal(seen[0].headers.authorization, 'Bearer private-token')
  const expired = await fetch(gw.urlFor('notion'), {
    method: 'POST', headers: { ...headers, 'mcp-session-id': 'private-session' },
    body: '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"write"}}',
  })
  assert.equal(expired.status, 404)
  assert.equal((await expired.json()).error, 'Session not found')
  assert.equal(seen[1].headers['mcp-session-id'], 'private-session')
  assert.equal(seen.length, 2)
  assert.equal(refreshes, 0)
  assert.match(JSON.stringify(logs), /notion.*POST.*404/)
  assert.equal(JSON.stringify(logs).includes('private-'), false)
})

test('OAuth refresh defers provider rotation while writes are held, including during discovery', async t => {
  const ctx = fakeContext({ services: { secretSources: {} } })
  const home = scratch(t)
  writeFileSync(join(home, 'state.json'), rosterBytes(2))
  const rt = createRuntime(ctx, { home, github: false })
  t.after(() => ctx.dispose())
  await rt.load()
  await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_REFRESH', value: 'fixture-original', scope: [] })
  rt.state.connectors = { notion: { oauth: { authorizationServerUrl: 'https://as.test' }, client: { via: 'manual', clientId: 'fixture' } } }
  let held = true
  rt.stateWriteProof = () => held ? 'held' : 'steady'
  const requests = []
  t.mock.method(globalThis, 'fetch', async url => {
    const address = String(url?.url ?? url)
    requests.push(address)
    held = true
    return Response.json(address.endsWith('/token')
      ? { access_token: 'fixture-access', refresh_token: 'fixture-rotated', token_type: 'Bearer' }
      : { issuer: 'https://as.test', authorization_endpoint: 'https://as.test/auth', token_endpoint: 'https://as.test/token',
          response_types_supported: ['code'] })
  })
  assert.equal(await rt.connectorsInternals.refreshConnector('notion'), false)
  assert.deepEqual(requests, [])
  held = false
  assert.equal(await rt.connectorsInternals.refreshConnector('notion'), false)
  assert.ok(requests.some(address => address.includes('well-known')))
  assert.equal(requests.includes('https://as.test/token'), false)
  assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), 'fixture-original')
})

test('manual auth and validated legacy headers reach the upstream with gateway-owned framing', { timeout: 15000 }, async t => {
  const seen = []
  const upstream = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    seen.push({ headers: req.headers, rawHeaders: req.rawHeaders, body: Buffer.concat(chunks), url: req.url })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => upstream.close())
  const origin = `http://127.0.0.1:${upstream.address().port}`
  const home = scratch(t)
  writeFileSync(join(home, 'state.json'), rosterBytes(2))
  const ctx = fakeContext({ services: { loader: { import: async () => ({}) }, secretSources: {} } })
  ctx.plugin = () => ({ await: async () => {}, dispose() {} })
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { rt.dispose(); await ctx.dispose() })
  await rt.load()
  await rt.connectorEndpoint('connector-add', {
    name: 'Manual', url: `${origin}/mcp?base=1`, token: 'bEaReR fixture-wire-token',
    headers: { 'X-Mode': 'one', X_Mode: 'two', 'MCP-Session-Id': 'configured', 'Content-Type': 'text/plain' },
  })
  const gw = rt.connectorsInternals.gateways.gw
  const inbound = {
    ...gw.headers(), 'mcp-session-id': 'live-session', 'mcp-protocol-version': '2025-03-26',
    'content-type': 'application/json', 'x-inbound-only': 'ignore',
  }
  const body = JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'initialize', params: { marker: '日本' } })
  const send = async id => {
    const response = await fetch(`${gw.urlFor(id)}/extra?trace=2`, {
      method: 'POST', headers: inbound, body, signal: AbortSignal.timeout(3000),
    })
    assert.equal(response.status, 200)
    await response.text()
  }
  await send('manual')
  const manual = seen[0]
  assert.equal(manual.url, '/mcp/extra?base=1&trace=2')
  assert.equal(manual.headers.authorization, 'Bearer fixture-wire-token')
  assert.equal(manual.rawHeaders.filter((name, index) => index % 2 === 0 && name.toLowerCase() === 'authorization').length, 1)
  assert.equal(manual.headers['x-mode'], 'one')
  assert.equal(manual.headers.x_mode, 'two')
  assert.equal(manual.headers['mcp-session-id'], inbound['mcp-session-id'])
  assert.equal(manual.headers['mcp-protocol-version'], inbound['mcp-protocol-version'])
  assert.equal(manual.headers['content-type'], inbound['content-type'])
  assert.equal(manual.headers['content-length'], String(Buffer.byteLength(body)))
  assert.equal(manual.headers.host, new URL(origin).host)
  assert.equal(manual.headers['x-inbound-only'], undefined)
  assert.equal(manual.rawHeaders.includes(inbound.Authorization), false)
  assert.equal(manual.body.toString(), body)

  rt.state.connectors.legacy = { custom: { name: 'Legacy', url: origin, headers: {
    Host: 'configured.invalid', 'cOnTeNt-LeNgTh': '9999', 'Transfer-Encoding': 'chunked',
    cOnNeCtIoN: ' x-Drop, content-LENGTH, Mcp-Session-ID ', 'Keep-Alive': 'timeout=10',
    TE: 'trailers', Trailer: 'x-tail', Upgrade: 'websocket', 'Proxy-Connection': 'close',
    'X-Drop': 'nominated', 'Mcp-Session-ID': 'configured', 'X-Mode': 'kept',
  } } }
  await send('legacy')
  const legacy = seen[1]
  for (const name of ['host', 'content-length', 'connection', 'transfer-encoding', 'keep-alive', 'te', 'trailer', 'upgrade', 'proxy-connection']) {
    assert.equal(legacy.headers[name], manual.headers[name], name)
  }
  assert.equal(legacy.headers['mcp-session-id'], 'live-session')
  assert.equal(legacy.headers['x-mode'], 'kept')
  assert.equal(legacy.headers['x-drop'], undefined)
  assert.equal(legacy.headers.authorization, undefined)
  assert.equal(legacy.body.toString(), body)

  const headers = rt.state.connectors.legacy.custom.headers
  for (const [name, value] of [['x-mode', 'ambiguous'], ['Invalid Name', 'bad'], ['X-Bad-Value', 'bad\r\n']]) {
    headers[name] = value
    const refused = await fetch(gw.urlFor('legacy'), { headers: gw.headers(), signal: AbortSignal.timeout(3000) })
    assert.equal(refused.status, 502)
    assert.deepEqual(await refused.json(), { error: 'connector upstream failed' })
    assert.equal(seen.length, 2)
    delete headers[name]
  }
})

for (const limited of [false, true]) {
  test(`custom 401 stays actionable through mount settlement and retry${limited ? ' (read-only list)' : ''}`, { timeout: 15000 }, async t => {
    let authenticated = false
    const hits = new Map()
    const upstream = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const rpc = body ? JSON.parse(body) : undefined
      const operation = rpc?.method ?? req.method
      hits.set(operation, (hits.get(operation) ?? 0) + 1)
      res.writeHead(authenticated ? 200 : 401, {
        'content-type': 'application/json', 'www-authenticate': 'Bearer resource_metadata="https://unused.invalid"',
      })
      res.end(authenticated ? JSON.stringify({ jsonrpc: '2.0', id: rpc?.id, result: { tools: [] } }) : 'private upstream diagnostic')
    })
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
    t.after(() => upstream.close())
    const request = globalThis.fetch
    const discovery = t.mock.method(globalThis, 'fetch', () => assert.fail('Custom server tried OAuth discovery or refresh'))
    const home = scratch(t)
    writeFileSync(join(home, 'state.json'), rosterBytes(2))
    const ctx = fakeContext({ services: { loader: { import: async () => ({}) }, secretSources: {} } })
    const post = (url, headers, method, id) => request(url, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method }), signal: AbortSignal.timeout(3000),
    })
    ctx.plugin = (_plugin, config) => ({
      await: async () => {
        const response = await post(config.url, config.headers, 'initialize', 1)
        assert.equal(response.status, 200)
        const answer = await response.json()
        if (answer.error && limited) throw new Error('Mount saw a provider failure')
      },
      dispose() {},
    })
    const rt = createRuntime(ctx, { home, github: false })
    t.after(async () => { rt.dispose(); await ctx.dispose() })
    await rt.load()
    const stateOf = view => view.connectors.find(row => row.id === 'remote')
    const view = await rt.connectorEndpoint('connector-add', {
      name: 'Remote', url: `http://127.0.0.1:${upstream.address().port}/mcp`, token: 'fixture-remote-token',
    })
    assert.equal(stateOf(view).state, 'error')
    assert.equal(stateOf(view).error, CUSTOM_AUTH_FAILED)
    await rt.connectorStateChanged()
    assert.equal(stateOf(rt.connectorsView()).error, CUSTOM_AUTH_FAILED)
    assert.equal(hits.get('initialize'), 1)

    await rt.connectorEndpoint('connector-set', { id: 'remote', readOnly: limited })
    const gw = rt.connectorsInternals.gateways.gw
    const method = limited ? 'tools/list' : 'tools/call'
    const before = readFileSync(rt.statePath)
    const failed = await post(gw.urlFor('remote'), gw.headers(), method, 'same-id')
    assert.equal(failed.status, 200)
    assert.deepEqual(await failed.json(), {
      jsonrpc: '2.0', id: 'same-id', error: { code: -32001, message: CUSTOM_AUTH_FAILED },
    })
    assert.equal(hits.get(method), 1)
    const nonRpc = await request(gw.urlFor('remote'), { headers: gw.headers(), signal: AbortSignal.timeout(3000) })
    assert.equal(nonRpc.status, 401)
    assert.deepEqual(await nonRpc.json(), { error: CUSTOM_AUTH_FAILED })
    assert.equal(discovery.mock.callCount(), 0)
    assert.deepEqual(readFileSync(rt.statePath), before)
    assert.equal(stateOf(rt.connectorsView()).state, 'error')

    authenticated = true
    const recovered = await rt.connectorEndpoint('connector-retry', { id: 'remote' })
    assert.equal(stateOf(recovered).state, 'ready')
    assert.equal(stateOf(recovered).error, undefined)
    assert.equal(hits.get('initialize'), 2)

    authenticated = false
    const expired = await post(gw.urlFor('remote'), gw.headers(), method, 3)
    assert.equal((await expired.json()).error.message, CUSTOM_AUTH_FAILED)
    assert.equal(hits.get(method), 2)
    assert.equal(stateOf(rt.connectorsView()).error, CUSTOM_AUTH_FAILED)
  })
}
