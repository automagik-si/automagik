import assert from 'node:assert/strict'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createSecretRefs, isSecretRef, matchSecretRefs } from '../src/host/secret-refs.js'
import { apply } from '../index.js'
import { Session } from '@deepseek-ai/dsh-session'
import { fakeContext } from './fake-ctx.js'

test('secret-refs issues one-time handles and 0600 multiline files with 24h TTL and symlink protection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secret-refs-'))
  let fakeNow = 1_000_000
  const seenPlain = []
  const refs = createSecretRefs({
    dir,
    now: () => fakeNow,
    onPlaintext: (value, name) => seenPlain.push([value, name]),
  })

  // Issue one-time secret-ref:<32hex>
  const issued = refs.issueRef({ value: 'tok_once_secret', name: 'MCP_TOKEN', botId: 'b1' })
  assert.equal(isSecretRef(issued.ref), true)
  assert.deepEqual(matchSecretRefs(`Bearer ${issued.ref}`).map(m => m.match), [issued.ref])
  assert.equal(seenPlain.some(([v]) => v === 'tok_once_secret'), true)

  // Wrong bot cannot consume.
  assert.equal(refs.consumeRef(issued.ref, { botId: 'b2' }), undefined)

  // Single-use consume deletes before returning and refuses replay.
  const first = refs.consumeRef(issued.ref, { botId: 'b1' })
  assert.equal(first.value, 'tok_once_secret')
  assert.equal(refs.consumeRef(issued.ref, { botId: 'b1' }), undefined)

  // Expired ref refuses after 24h TTL.
  const expiring = refs.issueRef({ value: 'expiring_val', name: 'EXP', botId: 'b1' })
  fakeNow += 24 * 60 * 60 * 1000 + 1
  assert.equal(refs.consumeRef(expiring.ref, { botId: 'b1' }), undefined)

  // Multiline secret saved as 0600 file and swept after TTL.
  const multiline = '-----BEGIN KEY-----\nLINE1\nLINE2\n-----END KEY-----'
  const file = refs.savePastedFile({ value: multiline, name: 'SSH_PEM', botId: 'b1' })
  const stat = lstatSync(file.path)
  assert.equal(stat.mode & 0o777, 0o600)
  assert.equal(readFileSync(file.path, 'utf8'), multiline)

  // Restart restoration tracks plaintext of unexpired files.
  const removedPlain = []
  const restoredPlain = []
  const restored = createSecretRefs({
    dir,
    now: () => fakeNow,
    onPlaintext: value => restoredPlain.push(value),
    onPlaintextRemoved: value => removedPlain.push(value),
  })
  assert.equal(restored.restoreSecretFiles(), 1)
  assert.deepEqual(restoredPlain, [multiline])

  // Orphaned .tmp-* and unindexed files on disk are cleaned by sweepExpiredFiles without touching base dir mode.
  const baseModeBefore = lstatSync(dir).mode & 0o777
  const ownerSubdir = join(restored.filesDir, 'b1')
  writeFileSync(join(ownerSubdir, 'stale.txt.tmp-999-abcd'), 'tmp_secret_val')
  writeFileSync(join(ownerSubdir, 'unindexed.txt'), 'unindexed_secret_val')
  assert.equal(lstatSync(dir).mode & 0o777, baseModeBefore)

  // Advancing past 24h sweeps expired files, orphaned .tmp-*, and unindexed files from disk, and fires onPlaintextRemoved.
  fakeNow += 24 * 60 * 60 * 1000 + 1
  const swept = restored.sweepExpiredFiles()
  assert.ok(swept >= 3)
  assert.throws(() => lstatSync(file.path), { code: 'ENOENT' })
  assert.throws(() => lstatSync(join(ownerSubdir, 'stale.txt.tmp-999-abcd')), { code: 'ENOENT' })
  assert.throws(() => lstatSync(join(ownerSubdir, 'unindexed.txt')), { code: 'ENOENT' })
  assert.equal(removedPlain.includes(multiline), true)
  assert.equal(removedPlain.includes('unindexed_secret_val'), true)

  // Symlink ref path is rejected cleanly.
  const sym = join(refs.refsDir, 'a'.repeat(32) + '.json')
  writeFileSync(join(dir, 'outside.txt'), '{}')
  symlinkSync(join(dir, 'outside.txt'), sym)
  assert.equal(refs.consumeRef('secret-ref:' + 'a'.repeat(32)), undefined)

  refs.dispose()
  restored.dispose()
  rmSync(dir, { recursive: true, force: true })
})

test('group secret isolation routes group asks privately to Inbox and supports secret-ref in save_capability', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bots-group-sec-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', sessionId: 's-b1', name: 'Alpha', role: 'Ops', instructions: '', model: 'deepseek/v4', createdAt: 1 },
      b2: { id: 'b2', sessionId: 's-b2', name: 'Beta', role: 'Dev', instructions: '', model: 'deepseek/v4', createdAt: 2 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Ops Room', named: true, members: ['b1', 'b2'], admin: 'b1', mode: 'everyone', sessions: { b1: 'g-b1', b2: 'g-b2' }, log: [] },
    },
  }))
  const delivered = []
  const ctx = fakeContext({ services: { secretSources: {} } })
  ctx.provide('loader', { import: async () => ({}), unwrapExports: x => x })
  ctx.sessionController = {
    resolveAgent: async sessionId => ({
      agent: {
        id: sessionId,
        session: Session.create(sessionId),
        ctx: {
          effect(fn) {
            const cleanup = fn?.()
            return typeof cleanup === 'function' ? cleanup : () => {}
          },
          plugin(plugin, cfg) {
            plugin.apply?.({}, cfg)
            return { await: async () => {}, dispose: async () => {} }
          },
        },
        followup: message => delivered.push({ sessionId, text: message.content?.[0]?.text ?? '', source: message.source }),
      },
    }),
  }
  ctx.sessions = { flush: async () => {} }
  let route
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }

  apply(ctx, { home })
  const rt = ctx.provided.get('omniTeam')
  await rt.load()
  const baseDeliver = rt.deliver
  rt.deliver = async (msg, opts) => {
    delivered.push(msg)
    return baseDeliver ? baseDeliver(msg, opts).catch(() => {}) : undefined
  }
  const b1 = rt.botOf('b1')
  const room = rt.roomOf('r1')
  const groupSessionId = room.sessions[b1.id]

  const reqTool = rt.teamTools.find(tool => tool.name === 'request_secret')
  const saveCapTool = rt.teamTools.find(tool => tool.name === 'save_capability')
  const fakeAgent = sessionId => ({ id: sessionId, session: Session.create(sessionId) })

  // Group rejects ref/file delivery directly.
  const deniedGroupRef = await reqTool.execute(
    { name: 'GROUP_REF', purpose: 'Not allowed', delivery: 'ref' },
    { agent: fakeAgent(groupSessionId) },
  )
  assert.match(deniedGroupRef, /only be requested in your own private chat/i)

  // Group vault request isolates to private Inbox with zero group leakage.
  let concluded = false
  const groupReply = await reqTool.execute(
    { name: 'PROD_API_KEY', purpose: 'Deploy service X' },
    { agent: fakeAgent(groupSessionId), callId: 'call-grp-1', concludeTurn: () => { concluded = true } },
  )
  assert.equal(concluded, true)
  assert.equal(groupReply, 'Waiting for the user to answer a private request.')
  assert.doesNotMatch(groupReply, /PROD_API_KEY|Deploy service X/)

  // Derived Inbox sees it with groupPrivate: true (and channel live state includes inbox).
  const inbox = rt.inboxView()
  const inboxItem = inbox.items.find(item => item.kind === 'secret' && item.name === 'PROD_API_KEY')
  assert.ok(inboxItem)
  assert.equal(inboxItem.groupPrivate, true)
  assert.equal(inboxItem.roomId, room.id)

  const liveRes = await (await route.fetch(new Request('http://localhost/api/omni-ui', { method: 'POST', body: JSON.stringify({ endpoint: 'state', payload: {} }) }))).json()
  assert.ok(liveRes.value.inbox)
  assert.equal(liveRes.value.inbox.items.some(i => i.requestId === inboxItem.requestId && i.groupPrivate === true), true)

  // Owner cancels privately from Inbox: group notice has zero secret name/purpose.
  delivered.length = 0
  await rt.settingsSecretEndpoint('secret-cancel', { requestId: inboxItem.requestId })
  const groupDelivery = delivered.find(d => d.roomId === room.id)
  assert.ok(groupDelivery)
  assert.doesNotMatch(groupDelivery.text, /PROD_API_KEY|Deploy service X/)

  // Private 1:1 chat supports delivery: 'ref' -> secret-set -> one-time handle -> save_capability!
  const chatId = rt.chatOf(b1.id)
  await reqTool.execute(
    { name: 'MY_MCP_TOKEN', purpose: 'Auth custom MCP', delivery: 'ref' },
    { agent: fakeAgent(chatId), callId: 'call-ref-1' },
  )
  const refReq = rt.state.secretRequests[b1.id].find(r => r.name === 'MY_MCP_TOKEN' && r.status === 'pending')
  assert.equal(refReq.delivery, 'ref')

  const setResult = await rt.settingsSecretEndpoint('secret-set', { requestId: refReq.id, value: 'super-mcp-secret-999' })
  assert.equal(setResult.delivery, 'ref')
  assert.equal(isSecretRef(setResult.ref), true)
  assert.doesNotMatch(JSON.stringify(setResult), /super-mcp-secret-999/)

  // Passing the one-time ref to save_capability consumes it cleanly into $DSH_SECRET_... without storing plaintext.
  const saveMsg = await saveCapTool.execute({
    name: 'custom-ref-mcp',
    kind: 'mcp',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@example/mcp'],
    env: { API_TOKEN: setResult.ref },
  }, { agent: fakeAgent(chatId) })
  assert.match(saveMsg, /^Saved custom-ref-mcp/)
  const savedCap = rt.capabilityLibraryView().find(c => c.name === 'custom-ref-mcp')
  assert.match(savedCap.env.API_TOKEN, /^\$DSH_SECRET_/)
  assert.doesNotMatch(JSON.stringify(savedCap), /super-mcp-secret-999|secret-ref:/)

  // Ephemeral plaintext remains redacted while admitted, even with Vault off, and mountOne + bindSessionSecrets resolve it!
  assert.equal(rt.redactSecrets('leak super-mcp-secret-999 here').includes('super-mcp-secret-999'), false)
  const capSecretName = savedCap.env.API_TOKEN.slice('$DSH_SECRET_'.length)
  assert.equal(rt.isRefSecret(capSecretName, b1.id), true)
  const sessionMatchesCopy = await rt.bindSessionSecrets([capSecretName], chatId)
  assert.equal(sessionMatchesCopy(capSecretName), true)

  // Mount the capability (with Vault completely detached/off) and verify resolved env reaches the MCP client!
  const mountedConfigs = []
  ctx.provide('loader', {
    import: async () => ({
      name: 'mock-mcp-client',
      apply(childCtx, cfg) {
        mountedConfigs.push(cfg)
      },
    }),
    unwrapExports: x => x,
  })
  // Attach capability to b1 and ensure capabilities for b1's session.
  await rt.capabilityEndpoint('bot-capability', { botId: b1.id, name: 'custom-ref-mcp', attached: true })
  await rt.capabilityEndpoint('capability-approve', { name: 'custom-ref-mcp' })
  await rt.ensureCapabilities(chatId)
  assert.ok(mountedConfigs.length >= 1)
  assert.equal(mountedConfigs.every(cfg => cfg.env.API_TOKEN === 'super-mcp-secret-999'), true)

  // Host reload restores admitted refSecrets and mounts without Vault while redacting plaintext.
  await ctx.dispose()
  const ctx2 = fakeContext({ services: { secretSources: {} } })
  const reloadedMounted = []
  ctx2.provide('loader', {
    import: async () => ({
      name: 'mock-mcp-client',
      apply(childCtx, cfg) { reloadedMounted.push(cfg) },
    }),
    unwrapExports: x => x,
  })
  ctx2.sessionController = ctx.sessionController
  ctx2.sessions = ctx.sessions
  apply(ctx2, { home })
  const rt2 = ctx2.provided.get('omniTeam')
  await rt2.load()
  assert.equal(rt2.redactSecrets('leak super-mcp-secret-999 here').includes('super-mcp-secret-999'), false)
  await rt2.ensureCapabilities(rt2.chatOf(b1.id))
  assert.ok(reloadedMounted.length >= 1)
  assert.equal(reloadedMounted.every(cfg => cfg.env.API_TOKEN === 'super-mcp-secret-999'), true)

  // Deleting capability prunes the admitted secret and its ephemeral plaintext redaction entry.
  await rt2.capabilityEndpoint('capability-delete', { name: 'custom-ref-mcp' })
  assert.equal(rt2.isRefSecret(capSecretName, b1.id), false)
  assert.equal(rt2.redactSecrets('leak super-mcp-secret-999 here').includes('super-mcp-secret-999'), true)

  // Replaying the same secret-ref fails cleanly.
  const replayMsg = await saveCapTool.execute({
    name: 'custom-ref-mcp-2',
    kind: 'mcp',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@example/mcp'],
    env: { API_TOKEN: setResult.ref },
  }, { agent: fakeAgent(chatId) })
  assert.match(replayMsg, /missing, expired, or already used/i)

  await ctx2.dispose()
  rmSync(home, { recursive: true, force: true })
})

test('ensurePrivateDir leaves rt.home permissions untouched and secret-allow validates source, session, and store proof', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'bots-allow-proof-'))
  const home = join(parent, 'home')
  mkdirSync(home, { mode: 0o755 })
  chmodSync(home, 0o755)

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', sessionId: 's-b1', name: 'Alpha', role: 'Ops', instructions: '', model: 'deepseek/v4', createdAt: 1 },
      b2: { id: 'b2', sessionId: 's-b2', name: 'Beta', role: 'Dev', instructions: '', model: 'deepseek/v4', createdAt: 2 },
    },
    rooms: {},
    secretRequests: {
      b1: [
        { id: 'req-vault-src', name: 'SHARED_KEY', purpose: 'Vault source', kind: 'allow', source: 'vault', sessionId: 's-b1', status: 'pending', askedAt: 1 },
        { id: 'req-stale-sess', name: 'SHARED_KEY', purpose: 'Stale part', kind: 'allow', sessionId: 'old-part-sess', status: 'pending', askedAt: 2 },
        { id: 'req-deleted-room', name: 'SHARED_KEY', purpose: 'Gone room', kind: 'allow', sessionId: 'old-grp-sess', roomId: 'gone-room', groupPrivate: true, status: 'pending', askedAt: 3 },
      ],
    },
  }))

  const ctx = fakeContext({ services: { secretSources: {} } })
  let savedDoc
  const mockVault = {
    async read() { return { ok: true, value: 'v' } },
  }
  const secretSources = mockVault
  ctx.services = { ...ctx.services, secretSources }
  ctx.provide('secretSources', mockVault)
  ctx.provide('loader', { import: async () => ({}), unwrapExports: x => x })
  ctx.sessionController = {
    resolveAgent: async sessionId => ({
      agent: { id: sessionId, session: Session.create(sessionId), followup: () => {} },
    }),
  }
  ctx.sessions = { flush: async () => {} }

  apply(ctx, { home })
  const rt = ctx.provided.get('omniTeam')
  await rt.load()

  // ensurePrivateDir on refs creation never chmods rt.home.
  rt.secretRefs.issueRef({ value: 'home-mode-check-val', name: 'HOME_CHK', botId: 'b1' })
  assert.equal(lstatSync(home).mode & 0o777, 0o755)
  assert.equal(lstatSync(rt.secretRefs.refsDir).mode & 0o777, 0o700)

  // secret-allow rejects vault source, stale session, and deleted room requests.
  await assert.rejects(rt.settingsSecretEndpoint('secret-allow', { requestId: 'req-vault-src' }), /gone/i)
  await assert.rejects(rt.settingsSecretEndpoint('secret-allow', { requestId: 'req-stale-sess' }), /gone/i)
  await assert.rejects(rt.settingsSecretEndpoint('secret-allow', { requestId: 'req-deleted-room' }), /gone/i)

  // Save a restricted secret scoped only to b2 using settings store proof, then add a pending allow request for b1.
  const initRes = await rt.settingsSecretEndpoint('secret-set', {
    name: 'SHARED_KEY',
    value: 'restricted-secret-1234',
    scope: ['b2'],
    store: rt.secretStoreView(),
  })
  assert.equal(initRes.name, 'SHARED_KEY')
  void savedDoc

  rt.state.secretRequests.b1.push({
    id: 'req-valid',
    name: 'SHARED_KEY',
    purpose: 'Needs scope proof',
    kind: 'allow',
    sessionId: 's-b1',
    status: 'pending',
    askedAt: 4,
  })
  await rt.save()

  // Omitting body.store or passing stale store must fail when secret-allow needs to widen scope!
  await assert.rejects(rt.settingsSecretEndpoint('secret-allow', { requestId: 'req-valid' }), /changed|Open Settings/i)
  await assert.rejects(
    rt.settingsSecretEndpoint('secret-allow', { requestId: 'req-valid', store: { storeId: 'wrong', storeRev: 'wrong' } }),
    /changed|Open Settings/i,
  )

  // Valid fresh store proof succeeds and adds b1 to SHARED_KEY scope.
  const allowed = await rt.settingsSecretEndpoint('secret-allow', {
    requestId: 'req-valid',
    store: rt.secretStoreView(),
  })
  assert.equal(allowed.allowed, true)
  const row = rt.secretsView().find(s => s.name === 'SHARED_KEY')
  assert.deepEqual(row.scope.sort(), ['b1', 'b2'])

  await ctx.dispose()
  rmSync(parent, { recursive: true, force: true })
})
