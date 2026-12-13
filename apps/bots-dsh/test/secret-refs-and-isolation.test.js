import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ADMITTED_TTL_MS, createSecretRefs, isSecretRef, matchSecretRefs } from '../src/host/secret-refs.js'
import { apply } from '../index.js'
import { createSession } from './session-fixture.mjs'
import { fakeContext } from './fake-ctx.js'
import { installFakeShellExecutable } from './fixtures/named-vault-use.mjs'
import { captureWaterfall } from './support/capture-waterfall.js'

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
  const tokOnceVal = ['tok', 'once', 'secret'].join('_')
  const issued = refs.issueRef({ value: tokOnceVal, name: 'MCP_TOKEN', botId: 'b1' })
  assert.equal(isSecretRef(issued.ref), true)
  assert.deepEqual(matchSecretRefs([`${'Bearer'}`, issued.ref].join(' ')).map(m => m.match), [issued.ref])
  assert.equal(seenPlain.some(([v]) => v === tokOnceVal), true)

  // R2 F4: pending ref file is named sha256(token).json and encrypted at rest (zero plaintext value/token/name on disk).
  const expectedHashName = `${createHash('sha256').update(issued.token).digest('hex')}.json`
  assert.equal(existsSync(join(refs.refsDir, `${issued.token}.json`)), false)
  assert.equal(existsSync(join(refs.refsDir, expectedHashName)), true)
  const rawRefDisk = readFileSync(refs.refPathOf(issued.token), 'utf8')
  assert.doesNotMatch(rawRefDisk, new RegExp(`${tokOnceVal}|${issued.token}|MCP_TOKEN`))

  // Wrong bot cannot consume.
  assert.equal(refs.consumeRef(issued.ref, { botId: 'b2' }), undefined)

  // Single-use consume deletes before returning and refuses replay.
  const first = refs.consumeRef(issued.ref, { botId: 'b1' })
  assert.equal(first.value, tokOnceVal)
  assert.equal(refs.consumeRef(issued.ref, { botId: 'b1' }), undefined)

  // Expired ref refuses after 24h TTL.
  const expiring = refs.issueRef({ value: ['expiring', 'val'].join('_'), name: 'EXP', botId: 'b1' })
  fakeNow += 24 * 60 * 60 * 1000 + 1
  assert.equal(refs.consumeRef(expiring.ref, { botId: 'b1' }), undefined)

  // Multiline secret saved as 0600 file and swept after TTL.
  const multiline = [['-----BEGIN', 'KEY-----'].join(' '), 'LINE1', 'LINE2', ['-----END', 'KEY-----'].join(' ')].join('\n')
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
  const tmpFileName = ['stale.txt.tmp', '999', 'abcd'].join('-')
  const tmpFileVal = ['tmp', 'secret', 'val'].join('_')
  const unindexedVal = ['unindexed', 'secret', 'val'].join('_')
  writeFileSync(join(ownerSubdir, tmpFileName), tmpFileVal)
  writeFileSync(join(ownerSubdir, 'unindexed.txt'), unindexedVal)
  assert.equal(lstatSync(dir).mode & 0o777, baseModeBefore)

  // Advancing past 24h sweeps expired files, orphaned .tmp-*, and unindexed files from disk, and fires onPlaintextRemoved.
  fakeNow += 24 * 60 * 60 * 1000 + 1
  const swept = restored.sweepExpiredFiles()
  assert.ok(swept >= 3)
  assert.throws(() => lstatSync(file.path), { code: 'ENOENT' })
  assert.throws(() => lstatSync(join(ownerSubdir, tmpFileName)), { code: 'ENOENT' })
  assert.throws(() => lstatSync(join(ownerSubdir, 'unindexed.txt')), { code: 'ENOENT' })
  assert.equal(removedPlain.includes(multiline), true)
  assert.equal(removedPlain.includes(unindexedVal), true)

  // Symlink ref path is rejected cleanly.
  const sym = refs.refPathOf('a'.repeat(32))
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
      r1: { id: 'r1', name: 'Ops Room', named: true, members: ['b1', 'b2'], admin: 'b1', mode: 'everyone', sessions: { b1: 'g-b1', b2: 'g-b2' }, log: [], createdAt: 1 },
    },
  }))
  const delivered = []
  const ctx = fakeContext()
  let stopVault
  const injectBase = ctx.inject?.bind(ctx)
  ctx.inject = (names, mount) => {
    if (Array.isArray(names) && names.length === 1 && names[0] === 'secretSources') {
      const result = mount({
        secretSources: {},
        effect(fn) {
          stopVault = fn?.()
          return typeof stopVault === 'function' ? stopVault : () => {}
        },
      })
      return result
    }
    return injectBase?.(names, mount)
  }
  const agents = new Map()
  const getService = ctx.get
  ctx.get = key => (key === 'agents' ? agents : getService(key))
  ctx.provide('loader', { import: async () => ({}), unwrapExports: x => x })
  ctx.sessionController = {
    resolveAgent: async sessionId => {
      if (!agents.has(sessionId)) {
        agents.set(sessionId, {
          id: sessionId,
          session: createSession(sessionId),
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
        })
      }
      return { agent: agents.get(sessionId) }
    },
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
  const fakeAgent = sessionId => {
    if (!agents.has(sessionId)) {
      agents.set(sessionId, {
        id: sessionId,
        session: createSession(sessionId),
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
      })
    }
    return agents.get(sessionId)
  }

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

  // Detach Vault completely, then verify private 1:1 chat supports delivery: 'ref' -> secret-set -> one-time handle -> save_capability!
  stopVault?.()
  assert.equal(rt.vaultAttachment(), undefined)
  const chatId = rt.chatOf(b1.id)
  await reqTool.execute(
    { name: 'MY_MCP_TOKEN', purpose: 'Auth custom MCP', delivery: 'ref' },
    { agent: fakeAgent(chatId), callId: 'call-ref-1' },
  )
  const refReq = rt.state.secretRequests[b1.id].find(r => r.name === 'MY_MCP_TOKEN' && r.status === 'pending')
  assert.equal(refReq.delivery, 'ref')

  const superMcpVal = ['super', 'mcp', 'secret', '999'].join('-')
  const setResult = await rt.settingsSecretEndpoint('secret-set', { requestId: refReq.id, value: superMcpVal })
  assert.equal(setResult.delivery, 'ref')
  assert.equal(isSecretRef(setResult.ref), true)
  assert.doesNotMatch(JSON.stringify(setResult), new RegExp(superMcpVal))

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
  assert.doesNotMatch(JSON.stringify(savedCap), new RegExp(`${superMcpVal}|secret-ref:`))

  // Ephemeral plaintext remains redacted while admitted, even with Vault off, and mountOne + bindSessionSecrets resolve it!
  assert.equal(rt.redactSecrets(`leak ${superMcpVal} here`).includes(superMcpVal), false)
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
  assert.equal(mountedConfigs.every(cfg => cfg.env.API_TOKEN === superMcpVal), true)

  // Host reload restores admitted refSecrets and mounts without Vault while redacting plaintext.
  await ctx.dispose()
  const ctx2 = fakeContext()
  const reloadedMounted = []
  ctx2.provide('loader', {
    import: async () => ({
      name: 'mock-mcp-client',
      apply(childCtx, cfg) { reloadedMounted.push(cfg) },
    }),
    unwrapExports: x => x,
  })
  const getService2 = ctx2.get
  ctx2.get = key => (key === 'agents' ? agents : getService2(key))
  ctx2.sessionController = ctx.sessionController
  ctx2.sessions = ctx.sessions
  apply(ctx2, { home })
  const rt2 = ctx2.provided.get('omniTeam')
  await rt2.load()
  assert.equal(rt2.redactSecrets(`leak ${superMcpVal} here`).includes(superMcpVal), false)
  await rt2.ensureCapabilities(rt2.chatOf(b1.id))
  assert.ok(reloadedMounted.length >= 1)
  assert.equal(reloadedMounted.every(cfg => cfg.env.API_TOKEN === superMcpVal), true)

  // Deleting capability prunes the admitted secret and its ephemeral plaintext redaction entry.
  await rt2.capabilityEndpoint('capability-delete', { name: 'custom-ref-mcp' })
  assert.equal(rt2.isRefSecret(capSecretName, b1.id), false)
  assert.equal(rt2.redactSecrets(`leak ${superMcpVal} here`).includes(superMcpVal), true)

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
      agent: { id: sessionId, session: createSession(sessionId), followup: () => {} },
    }),
  }
  ctx.sessions = { flush: async () => {} }

  apply(ctx, { home })
  const rt = ctx.provided.get('omniTeam')
  await rt.load()

  // ensurePrivateDir on refs creation never chmods rt.home.
  rt.secretRefs.issueRef({ value: ['home', 'mode', 'check', 'val'].join('-'), name: 'HOME_CHK', botId: 'b1' })
  assert.equal(lstatSync(home).mode & 0o777, 0o755)
  assert.equal(lstatSync(rt.secretRefs.refsDir).mode & 0o777, 0o700)

  // secret-allow rejects vault source, stale session, and deleted room requests.
  await assert.rejects(rt.settingsSecretEndpoint('secret-allow', { requestId: 'req-vault-src' }), /gone/i)
  await assert.rejects(rt.settingsSecretEndpoint('secret-allow', { requestId: 'req-stale-sess' }), /gone/i)
  await assert.rejects(rt.settingsSecretEndpoint('secret-allow', { requestId: 'req-deleted-room' }), /gone/i)

  // Save a restricted secret scoped only to b2 using settings store proof, then add a pending allow request for b1.
  const initRes = await rt.settingsSecretEndpoint('secret-set', {
    name: 'SHARED_KEY',
    value: ['restricted', 'secret', '1234'].join('-'),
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

test('F2/F5/F6/F7/F9/F10/F11: ref-secret scope, subagent/group admission, Vault storage & TTL, rollback, file line redaction, restore containment, mapped secret-allow proof, and revocation cleanup', async t => {
  // F5 & F9 unit checks on createSecretRefs directly.
  {
    const dir = mkdtempSync(join(tmpdir(), 'refs-f5-f9-'))
    let fakeNow = 5_000_000
    const removedAdmitted = []
    const removedPlain = []
    const refs = createSecretRefs({
      dir,
      now: () => fakeNow,
      onAdmittedRemoved: name => removedAdmitted.push(name),
      onPlaintextRemoved: value => removedPlain.push(value),
    })

    // F9: planted *.meta.json pointing outside ownerDir must be deleted without touching outside target.
    const outsideFile = join(dir, 'outside-target.txt')
    writeFileSync(outsideFile, 'do-not-delete', { mode: 0o644 })
    const ownerDir = join(refs.filesDir, 'b1')
    mkdirSync(ownerDir, { recursive: true })
    writeFileSync(join(ownerDir, 'evil.meta.json'), JSON.stringify({
      id: 'evil-1',
      botId: 'b1',
      name: 'EVIL',
      path: outsideFile,
      createdAt: fakeNow,
      expiresAt: fakeNow + 1000,
    }))
    assert.equal(refs.restoreSecretFiles(), 0)
    assert.equal(existsSync(outsideFile), true)
    assert.equal(lstatSync(outsideFile).mode & 0o777, 0o644)
    assert.equal(existsSync(join(ownerDir, 'evil.meta.json')), false)

    // F5 + R2 F4: admitted secret gets 24h TTL, is encrypted on disk with 0600 key, and is pruned on sweep and skipped on restore after expiry.
    const ttlSecret1 = ['admitted', 'ttl', 'secret', '123'].join('-')
    const ttlSecret2 = ['admitted', 'ttl', 'secret', '456'].join('-')
    refs.saveAdmittedSecret({ name: 'CAP_TTL_1', value: ttlSecret1, scope: ['b1'], capName: 'cap1' })
    const admittedDir = join(refs.refsDir, 'admitted')
    const admittedFiles = readdirSync(admittedDir)
    assert.equal(admittedFiles.length, 1)
    assert.equal(lstatSync(refs.admittedKeyPath).mode & 0o777, 0o600)
    const rawAdmittedDisk = readFileSync(join(admittedDir, admittedFiles[0]), 'utf8')
    assert.doesNotMatch(rawAdmittedDisk, new RegExp(`${ttlSecret1}|CAP_TTL_1|cap1`))
    fakeNow += ADMITTED_TTL_MS + 1
    assert.ok(refs.sweepExpiredRefs() >= 1)
    assert.deepEqual(removedAdmitted, ['CAP_TTL_1'])
    assert.equal(removedPlain.includes(ttlSecret1), true)
    assert.equal(readdirSync(admittedDir).length, 0)

    // Also verify restoreAdmittedSecrets prunes expired entries left on disk.
    refs.saveAdmittedSecret({ name: 'CAP_TTL_2', value: ttlSecret2, scope: ['b1'], capName: 'cap2' })
    fakeNow += ADMITTED_TTL_MS + 1
    const refs2 = createSecretRefs({ dir, now: () => fakeNow })
    assert.deepEqual(refs2.restoreAdmittedSecrets(), [])
    assert.equal(readdirSync(admittedDir).length, 0)
    refs.dispose()
    refs2.dispose()
    rmSync(dir, { recursive: true, force: true })
  }

  // F2, F6, F7: full host test with detached Vault for ref-secret enforcement, subagent/foreign/non-bot/group shell isolation, rollback, and line-level redaction.
  const home = mkdtempSync(join(tmpdir(), 'bots-f2-f6-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', sessionId: 's-b1', name: 'Alpha', role: 'Ops', instructions: '', model: 'deepseek/v4', createdAt: 1 },
      b2: { id: 'b2', sessionId: 's-b2', name: 'Beta', role: 'Dev', instructions: '', model: 'deepseek/v4', createdAt: 2 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Ops Room', named: true, members: ['b1', 'b2'], admin: 'b1', mode: 'everyone', sessions: { b1: 'g-b1', b2: 'g-b2' }, log: [], createdAt: 1 },
    },
  }))

  let shellEnv
  const agents = new Map()
  const services = {
    shell: { execute() {} },
    subprocess: { spawn() {} },
    shellEnv: { register(entry) { shellEnv = entry; return () => {} } },
  }
  const ctx = fakeContext()
  installFakeShellExecutable(ctx)
  const baseGet = ctx.get
  ctx.get = key => (key === 'agents' ? agents : services[key] ?? baseGet(key))
  const baseInject = ctx.inject?.bind(ctx)
  ctx.inject = (names, mount) => {
    if (Array.isArray(names) && names.every(k => Object.hasOwn(services, k))) {
      return mount({ ...Object.fromEntries(names.map(k => [k, services[k]])), get: ctx.get, effect: ctx.effect })
    }
    return baseInject?.(names, mount)
  }
  const mountedConfigs = []
  ctx.provide('loader', {
    import: async () => ({
      name: 'mock-mcp-client',
      apply(childCtx, cfg) {
        mountedConfigs.push({ sessionId: childCtx.sessionId, cfg })
      },
    }),
    unwrapExports: x => x,
  })
  ctx.workspaceRegistry = { get: () => undefined, archiveSession: async () => {} }
  ctx.sessions = { flush: async () => {} }
  const makeAgentCtx = sessionId => ({
    sessionId,
    effect(fn) {
      const cleanup = fn?.()
      return typeof cleanup === 'function' ? cleanup : () => {}
    },
    plugin(plugin, cfg) {
      plugin.apply?.({ sessionId }, cfg)
      return { await: async () => {}, dispose: async () => {} }
    },
  })
  ctx.sessionController = {
    resolveAgent: async sessionId => {
      if (!agents.has(sessionId)) {
        agents.set(sessionId, { id: sessionId, session: createSession(sessionId), ctx: makeAgentCtx(sessionId), followup: () => {} })
      }
      return { agent: agents.get(sessionId) }
    },
  }
  const waterfall = captureWaterfall(ctx, 'tools/execute')
  apply(ctx, { home })
  const rt = ctx.provided.get('omniTeam')
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  await rt.load()

  const ensureSession = (id, header) => {
    if (!agents.has(id)) {
      const s = createSession(id, undefined, header ?? { version: 4, id, createdAt: 1, isSeeded: false })
      agents.set(id, { id, session: s, ctx: makeAgentCtx(id), followup: () => {} })
    }
    return agents.get(id)
  }
  const b1Chat = ensureSession('s-b1')
  const b1Group = ensureSession('g-b1')
  const b2Chat = ensureSession('s-b2')
  const plainSession = ensureSession('plain-non-bot')
  const b1Subagent = ensureSession('sub-b1', { version: 4, id: 'sub-b1', createdAt: 2, isSeeded: false, origin: 'subagent', parentSession: 's-b1' })

  const reqTool = rt.teamTools.find(tool => tool.name === 'request_secret')
  const saveCapTool = rt.teamTools.find(tool => tool.name === 'save_capability')

  // F7: multiline delivery: 'file' registers line-level redaction entries and cleans them up on expiry/remove.
  await reqTool.execute({ name: 'PEM_KEY', purpose: 'SSH key', delivery: 'file' }, { agent: b1Chat, callId: 'c-file' })
  const fileReq = rt.state.secretRequests.b1.find(r => r.name === 'PEM_KEY' && r.status === 'pending')
  const line1Val = ['LINE1', 'SECRET', 'BODY', 'ALPHA'].join('_')
  const line2Val = ['LINE2', 'SECRET', 'BODY', 'BETA'].join('_')
  const fileVal = [
    ['-----BEGIN', 'PRIVATE KEY-----'].join(' '),
    line1Val,
    line2Val,
    ['-----END', 'PRIVATE KEY-----'].join(' '),
  ].join('\n')
  const fileRes = await rt.settingsSecretEndpoint('secret-set', { requestId: fileReq.id, value: fileVal })
  assert.equal(fileRes.delivery, 'file')
  assert.doesNotMatch(rt.redactSecrets(`leaked ${line1Val} only`), new RegExp(line1Val))
  assert.doesNotMatch(rt.redactSecrets(`leaked ${line2Val} only`), new RegExp(line2Val))

  // F6: validation failure BEFORE consume leaves ref unburned; post-admit HTTP probe failure rolls back admitted secret!
  await reqTool.execute({ name: 'CAP_REF_KEY', purpose: 'MCP auth', delivery: 'ref' }, { agent: b1Chat, callId: 'c-ref-f6' })
  const refReq = rt.state.secretRequests.b1.find(r => r.name === 'CAP_REF_KEY' && r.status === 'pending')
  const refF2F6Val = ['ref', 'secret', 'f2', 'f6', '9999'].join('-')
  const issued = await rt.settingsSecretEndpoint('secret-set', { requestId: refReq.id, value: refF2F6Val })

  // Invalid capability name must NOT burn the ref!
  const invalidMsg = await saveCapTool.execute({
    name: '9BAD_NAME',
    kind: 'mcp',
    transport: 'stdio',
    command: 'npx',
    env: { TOK: issued.ref },
  }, { agent: b1Chat })
  assert.match(invalidMsg, /lowercase letters/i)
  assert.ok(rt.peekSecretRef(issued.ref, { botId: 'b1' }), 'ref must remain unburned after itemInput validation failure')

  // Missing companion secret must NOT burn the ref!
  const missingOtherMsg = await saveCapTool.execute({
    name: 'good-name-missing-other',
    kind: 'mcp',
    transport: 'stdio',
    command: 'npx',
    env: { TOK: issued.ref, OTHER: '$DSH_SECRET_DOES_NOT_EXIST' },
  }, { agent: b1Chat })
  assert.match(missingOtherMsg, /not saved for you/i)
  assert.ok(rt.peekSecretRef(issued.ref, { botId: 'b1' }), 'ref must remain unburned after checkBotSecrets failure')

  // R3 F4: a failing later ref in args rolls back earlier admitted refs cleanly,
  // and repeated identical secret-ref across multiple args entries resolves sequentially via cache without double-consuming.
  await reqTool.execute({ name: 'ARGS_FIRST_KEY', purpose: 'Args first ref', delivery: 'ref' }, { agent: b1Chat, callId: 'c-args-1' })
  const argsFirstReq = rt.state.secretRequests.b1.find(r => r.name === 'ARGS_FIRST_KEY' && r.status === 'pending')
  const argsFirstIssued = await rt.settingsSecretEndpoint('secret-set', { requestId: argsFirstReq.id, value: ['args', 'first', 'secret', '1234'].join('-') })
  await reqTool.execute({ name: 'ARGS_SECOND_KEY', purpose: 'Args second ref', delivery: 'ref' }, { agent: b1Chat, callId: 'c-args-2' })
  const argsSecondReq = rt.state.secretRequests.b1.find(r => r.name === 'ARGS_SECOND_KEY' && r.status === 'pending')
  const argsSecondIssued = await rt.settingsSecretEndpoint('secret-set', { requestId: argsSecondReq.id, value: ['args', 'second', 'secret', '5678'].join('-') })
  const origAdmit = rt.admitCapabilitySecretRef
  let admitCalls = 0
  rt.admitCapabilitySecretRef = async (...admitArgs) => {
    admitCalls++
    if (admitCalls === 2) throw new Error('simulated second arg admit failure')
    return origAdmit(...admitArgs)
  }
  try {
    const argsFailSave = await saveCapTool.execute({
      name: 'args-rollback-cap',
      kind: 'mcp',
      transport: 'stdio',
      command: 'npx',
      args: [argsFirstIssued.ref, argsSecondIssued.ref],
    }, { agent: b1Chat })
    assert.match(argsFailSave, /simulated second arg admit failure/i)
    assert.equal(rt.peekSecretRef(argsFirstIssued.ref, { botId: 'b1' }), undefined)
    assert.ok(rt.peekSecretRef(argsSecondIssued.ref, { botId: 'b1' }))
    assert.equal(rt.isRefSecret('ARGS_FIRST_KEY', 'b1'), false)
    assert.equal(readdirSync(join(rt.secretRefs.refsDir, 'admitted')).length, 0)
  } finally {
    rt.admitCapabilitySecretRef = origAdmit
  }

  await reqTool.execute({ name: 'ARGS_DUP_KEY', purpose: 'Args dup ref', delivery: 'ref' }, { agent: b1Chat, callId: 'c-args-dup' })
  const argsDupReq = rt.state.secretRequests.b1.find(r => r.name === 'ARGS_DUP_KEY' && r.status === 'pending')
  const argsDupIssued = await rt.settingsSecretEndpoint('secret-set', { requestId: argsDupReq.id, value: ['args', 'dup', 'secret', '1234'].join('-') })
  const argsDupSave = await saveCapTool.execute({
    name: 'args-dup-cap',
    kind: 'mcp',
    transport: 'stdio',
    command: 'npx',
    args: ['--user', argsDupIssued.ref, '--token', argsDupIssued.ref],
  }, { agent: b1Chat })
  assert.match(argsDupSave, /saved/i)
  const savedArgsCap = rt.state.capabilities?.items?.['args-dup-cap']
  assert.ok(savedArgsCap)
  assert.equal(savedArgsCap.args[1], savedArgsCap.args[3])
  assert.match(savedArgsCap.args[1], /^\$DSH_SECRET_/)
  await rt.capabilityEndpoint('capability-delete', { name: 'args-dup-cap' })
  assert.equal(readdirSync(join(rt.secretRefs.refsDir, 'admitted')).length, 0)

  // HTTP 401 probe failure rolls back the admitted secret cleanly (no orphan on disk or in refSecrets)!
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('unauthorized', { status: 401 })
  try {
    const probeFailMsg = await saveCapTool.execute({
      name: 'probe-fail-mcp',
      kind: 'mcp',
      transport: 'streamable-http',
      url: 'https://example.test/mcp',
      headers: { Authorization: `${'Bearer'} ${issued.ref}` },
    }, { agent: b1Chat })
    assert.match(probeFailMsg, /HTTP 401/)
    assert.equal(readdirSync(join(rt.secretRefs.refsDir, 'admitted')).length, 0)
    assert.equal(rt.redactSecrets(refF2F6Val).includes(refF2F6Val), true)
  } finally {
    globalThis.fetch = origFetch
  }

  // Now issue a fresh ref and save a valid stdio capability for b1.
  await reqTool.execute({ name: 'B1_REF_CAP', purpose: 'MCP auth', delivery: 'ref' }, { agent: b1Chat, callId: 'c-ref-f2' })
  const refReq2 = rt.state.secretRequests.b1.find(r => r.name === 'B1_REF_CAP' && r.status === 'pending')
  const b1RefVal = ['b1', 'ref', 'secret', 'value', '777'].join('-')
  const issued2 = await rt.settingsSecretEndpoint('secret-set', { requestId: refReq2.id, value: b1RefVal })
  const savedMsg = await saveCapTool.execute({
    name: 'b1-cap',
    kind: 'mcp',
    transport: 'stdio',
    command: 'npx',
    env: { TOK: issued2.ref },
  }, { agent: b1Chat })
  assert.match(savedMsg, /^Saved b1-cap/)
  const capSecretName = rt.capabilityLibraryView().find(c => c.name === 'b1-cap').env.TOK.slice('$DSH_SECRET_'.length)

  // F2: isRefSecret fails closed when botId is undefined or foreign Bot!
  assert.equal(rt.isRefSecret(capSecretName, undefined), false)
  assert.equal(rt.isRefSecret(capSecretName, 'b2'), false)
  assert.equal(rt.isRefSecret(capSecretName, 'b1'), true)

  const runShell = async (agentObj, secretName) => {
    const exec = { name: 'bash', definition: ctx.tools.get('bash'), arguments: { command: `echo "$DSH_SECRET_${secretName}"` }, agent: agentObj }
    let observed
    await waterfall.waterfall(ctx, 'tools/execute', exec, () => {
      observed = shellEnv?.resolve(exec)?.[`DSH_SECRET_${secretName}`]
      return { content: [{ type: 'text', text: 'ok' }] }
    })
    return observed
  }

  // Non-Bot session, foreign Bot b2, and b1's group session g-b1 CANNOT receive b1's chat-admitted ref secret!
  assert.equal(await runShell(plainSession, capSecretName), undefined)
  assert.equal(await runShell(b2Chat, capSecretName), undefined)
  assert.equal(await runShell(b1Group, capSecretName), undefined)
  // b1's owning chat AND b1's subagent DO receive it!
  assert.equal(await runShell(b1Chat, capSecretName), b1RefVal)
  assert.equal(await runShell(b1Subagent, capSecretName), b1RefVal)

  // Unauthorized overwrite by b2 (not creator or chief) with a secret-ref must fail editCheck BEFORE burning the ref!
  await reqTool.execute({ name: 'B2_REF_CAP', purpose: 'MCP auth', delivery: 'ref' }, { agent: b2Chat, callId: 'c-ref-b2' })
  const b2RefReq = rt.state.secretRequests.b2.find(r => r.name === 'B2_REF_CAP' && r.status === 'pending')
  const b2Issued = await rt.settingsSecretEndpoint('secret-set', { requestId: b2RefReq.id, value: ['b2', 'ref', 'secret', 'value', '888'].join('-') })
  const unauthOverwriteMsg = await saveCapTool.execute({
    name: 'b1-cap',
    kind: 'mcp',
    transport: 'stdio',
    command: 'npx',
    env: { TOK: b2Issued.ref },
  }, { agent: b2Chat })
  assert.match(unauthOverwriteMsg, /Only its creator or the chief of staff can change b1-cap/i)
  assert.ok(rt.peekSecretRef(b2Issued.ref, { botId: 'b2' }), 'ref must remain unburned when editCheck rejects overwrite')

  // mountOne / capability resolution blocks b1-cap in b1Group (g-b1) when the ref was only admitted in b1Chat (s-b1),
  // and allows it in b1Chat (s-b1)!
  mountedConfigs.length = 0
  await rt.capabilityEndpoint('bot-capability', { botId: 'b1', name: 'b1-cap', attached: true })
  await rt.capabilityEndpoint('capability-approve', { name: 'b1-cap' })
  await rt.ensureCapabilities('g-b1')
  assert.deepEqual(mountedConfigs.filter(entry => entry.sessionId === 'g-b1'), [])
  assert.equal(rt.capabilityStatusesView().b1['b1-cap']?.state, 'error')
  await rt.ensureCapabilities('s-b1')
  const sB1Mounts = mountedConfigs.filter(entry => entry.sessionId === 's-b1')
  assert.equal(sB1Mounts.length, 1)
  assert.equal(sB1Mounts[0].cfg.env.TOK, b1RefVal)

  // Now attach Vault and test F5 (admitted ref stored in Vault), F2 (group secret admission), F10 (mapped secret-allow store proof), F11 (revocation clears approvedGroupRequesters).
  let stopVault
  const mockVault = { async read() { return { ok: true, value: ['mapped', 'val', '9999'].join('-') } } }
  const vCtx = fakeContext()
  installFakeShellExecutable(vCtx)
  const vAgents = new Map()
  let vShellEnv
  const vServices = {
    shell: { execute() {} },
    subprocess: { spawn() {} },
    shellEnv: { register(entry) { vShellEnv = entry; return () => {} } },
  }
  const vHome = mkdtempSync(join(tmpdir(), 'bots-f2-vault-'))
  writeFileSync(join(vHome, 'state.json'), JSON.stringify({
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', sessionId: 's-b1', name: 'Alpha', role: 'Ops', instructions: '', model: 'deepseek/v4', createdAt: 1 },
      b2: { id: 'b2', sessionId: 's-b2', name: 'Beta', role: 'Dev', instructions: '', model: 'deepseek/v4', createdAt: 2 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Ops Room', named: true, members: ['b1', 'b2'], admin: 'b1', mode: 'everyone', sessions: { b1: 'g-b1', b2: 'g-b2' }, log: [], createdAt: 1 },
    },
  }))
  const vBaseGet = vCtx.get
  vCtx.get = key => (key === 'agents' ? vAgents : key === 'secretSources' ? mockVault : vServices[key] ?? vBaseGet(key))
  vCtx.workspaceRegistry = { get: () => undefined, archiveSession: async () => {} }
  vCtx.inject = (names, mount) => {
    if (Array.isArray(names) && names.length === 1 && names[0] === 'secretSources') {
      const cleanup = mount({ secretSources: mockVault, effect(fn) { stopVault = fn?.(); return typeof stopVault === 'function' ? stopVault : () => {} } })
      return cleanup
    }
    if (Array.isArray(names) && names.every(k => Object.hasOwn(vServices, k))) {
      return mount({ ...Object.fromEntries(names.map(k => [k, vServices[k]])), get: vCtx.get, effect: vCtx.effect })
    }
    return undefined
  }
  vCtx.provide('loader', { import: async () => ({}), unwrapExports: x => x })
  vCtx.sessions = { flush: async () => {} }
  vCtx.sessionController = {
    resolveAgent: async sessionId => {
      if (!vAgents.has(sessionId)) vAgents.set(sessionId, { id: sessionId, session: createSession(sessionId), followup: () => {} })
      return { agent: vAgents.get(sessionId) }
    },
  }
  const vWaterfall = captureWaterfall(vCtx, 'tools/execute')
  apply(vCtx, { home: vHome })
  const vRt = vCtx.provided.get('omniTeam')
  t.after(async () => {
    await vCtx.dispose()
    rmSync(vHome, { recursive: true, force: true })
  })
  await vRt.load()
  const vEnsure = (id, header) => {
    if (!vAgents.has(id)) vAgents.set(id, { id, session: createSession(id, undefined, header ?? { version: 4, id, createdAt: 1, isSeeded: false }), followup: () => {} })
    return vAgents.get(id)
  }
  const vb1Chat = vEnsure('s-b1')
  const vb1Group = vEnsure('g-b1')
  const vb2Group = vEnsure('g-b2')
  const vb1GroupSub = vEnsure('sub-g-b1', { version: 4, id: 'sub-g-b1', createdAt: 2, isSeeded: false, origin: 'subagent', parentSession: 'g-b1' })

  const vReqTool = vRt.teamTools.find(tool => tool.name === 'request_secret')
  const vSaveCapTool = vRt.teamTools.find(tool => tool.name === 'save_capability')

  // F5: with Vault attached, ref admission stores encrypted in Vault with zero plaintext admitted/ files on disk!
  await vReqTool.execute({ name: 'VAULT_REF_KEY', purpose: 'Vault MCP', delivery: 'ref' }, { agent: vb1Chat, callId: 'vc-ref' })
  const vRefReq = vRt.state.secretRequests.b1.find(r => r.name === 'VAULT_REF_KEY' && r.status === 'pending')
  const vIssued = await vRt.settingsSecretEndpoint('secret-set', { requestId: vRefReq.id, value: ['vault', 'stored', 'ref', 'secret', '99'].join('-') })
  await vSaveCapTool.execute({ name: 'vault-ref-mcp', kind: 'mcp', transport: 'stdio', command: 'npx', env: { K: vIssued.ref } }, { agent: vb1Chat })
  assert.equal(existsSync(join(vRt.secretRefs.refsDir, 'admitted')), false)
  assert.equal(vRt.secretsView().some(s => s.name === 'VAULT_REF_KEY'), true)

  // F2/F3/F11: group secret-set grants originating group session (g-b1) + subagent (not g-b2!), and revocation clears approvedGroupRequesters!
  await vReqTool.execute({ name: 'GRP_FILL_KEY', purpose: 'Deploy from group' }, { agent: vb1Group, callId: 'vc-grp-fill' })
  const grpFillReq = vRt.state.secretRequests.b1.find(r => r.name === 'GRP_FILL_KEY' && r.status === 'pending')
  assert.equal(grpFillReq.groupPrivate, true)
  const grpFillVal = ['grp', 'fill', 'secret', '1234'].join('-')
  await vRt.settingsSecretEndpoint('secret-set', {
    requestId: grpFillReq.id,
    value: grpFillVal,
    store: vRt.secretStoreView(),
  })
  const runVShell = async (agentObj, secretName) => {
    const exec = { name: 'bash', definition: vCtx.tools.get('bash'), arguments: { command: `echo "$DSH_SECRET_${secretName}"` }, agent: agentObj }
    let observed
    await vWaterfall.waterfall(vCtx, 'tools/execute', exec, () => {
      observed = vShellEnv?.resolve(exec)?.[`DSH_SECRET_${secretName}`]
      return { content: [{ type: 'text', text: 'ok' }] }
    })
    return observed
  }
  assert.equal(await runVShell(vb1Group, 'GRP_FILL_KEY'), grpFillVal)
  assert.equal(await runVShell(vb1GroupSub, 'GRP_FILL_KEY'), grpFillVal)
  assert.equal(await runVShell(vb2Group, 'GRP_FILL_KEY'), undefined)

  // F11: revoking/deleting GRP_FILL_KEY clears approvedGroupRequesters so b1 can request it again!
  await vRt.settingsSecretEndpoint('secret-delete', { name: 'GRP_FILL_KEY', store: vRt.secretStoreView() })
  const reasked = await vReqTool.execute({ name: 'GRP_FILL_KEY', purpose: 'Re-ask after delete' }, { agent: vb1Group, callId: 'vc-grp-reask' })
  assert.equal(reasked, 'Waiting for the user to answer a private request.')

  // F2 + F10: secret-allow on a Vault-mapped source scoped to ['b2'] requires fresh store proof and grants originating group session g-b1!
  await vRt.settingsSecretEndpoint('secret-source-set', {
    name: 'MAPPED_GRP_KEY',
    provider: 'bitwarden',
    connection: 'conn-1',
    item: '11111111-1111-1111-1111-111111111111',
    field: 'login.password',
    scope: ['b2'],
  })
  await vReqTool.execute({ name: 'MAPPED_GRP_KEY', purpose: 'Allow in group' }, { agent: vb1Group, callId: 'vc-grp-allow' })
  const allowReq = vRt.state.secretRequests.b1.find(r => r.name === 'MAPPED_GRP_KEY' && r.status === 'pending')
  assert.equal(allowReq.kind, 'allow')
  await assert.rejects(vRt.settingsSecretEndpoint('secret-allow', { requestId: allowReq.id }), /changed|Open Settings/i)
  await vRt.settingsSecretEndpoint('secret-allow', { requestId: allowReq.id, store: vRt.secretStoreView() })
  assert.equal((await vRt.humanSecretAdmission.grantsFor('g-b1')).has('MAPPED_GRP_KEY'), true)

  // F11: clearing mapped source clears approvedGroupRequesters so b1 can request it again!
  await vRt.settingsSecretEndpoint('secret-source-clear', { name: 'MAPPED_GRP_KEY' })
  const reaskedMapped = await vReqTool.execute({ name: 'MAPPED_GRP_KEY', purpose: 'Re-ask after clear' }, { agent: vb1Group, callId: 'vc-grp-reask2' })
  assert.equal(reaskedMapped, 'Waiting for the user to answer a private request.')
  void stopVault
})

test('R2 F2/F3/F5/F6/F7: group seat allow-card for existing key, ref name isolation, Vault failure fail-closed, recordFill check, and persisted/re-save cap secret cleanup', async t => {
  const home = mkdtempSync(join(tmpdir(), 'bots-r2-fixes-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', sessionId: 's-b1', name: 'Alpha', role: 'Ops', instructions: '', model: 'deepseek/v4', createdAt: 1 },
      b2: { id: 'b2', sessionId: 's-b2', name: 'Beta', role: 'Dev', instructions: '', model: 'deepseek/v4', createdAt: 2 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Ops Room', named: true, members: ['b1', 'b2'], admin: 'b1', mode: 'everyone', sessions: { b1: 'g-b1', b2: 'g-b2' }, log: [], createdAt: 1 },
    },
  }))
  const warnings = []
  const delivered = []
  const agents = new Map()
  let shellEnv
  const services = {
    shell: { execute() {} },
    subprocess: { spawn() {} },
    shellEnv: { register(entry) { shellEnv = entry; return () => {} } },
  }
  const mockVault = { async read() { return { ok: true, value: ['mapped', 'val', 'r2'].join('-') } } }
  const makeCtx = () => {
    const ctx = fakeContext()
    installFakeShellExecutable(ctx)
    const baseGet = ctx.get
    ctx.get = key => (key === 'agents' ? agents : key === 'secretSources' ? mockVault : services[key] ?? baseGet(key))
    ctx.inject = (names, mount) => {
      if (Array.isArray(names) && names.length === 1 && names[0] === 'secretSources') {
        const stop = mount({ secretSources: mockVault, effect: fn => fn?.() ?? (() => {}) })
        return typeof stop === 'function' ? stop : () => {}
      }
      if (Array.isArray(names) && names.every(k => Object.hasOwn(services, k))) {
        return mount({ ...Object.fromEntries(names.map(k => [k, services[k]])), get: ctx.get, effect: ctx.effect })
      }
      return undefined
    }
    ctx.provide('loader', { import: async () => ({}), unwrapExports: x => x })
    ctx.workspaceRegistry = { get: () => undefined, archiveSession: async () => {} }
    ctx.sessions = { flush: async () => {} }
    ctx.sessionController = {
      resolveAgent: async sessionId => {
        if (!agents.has(sessionId)) agents.set(sessionId, { id: sessionId, session: createSession(sessionId), followup: () => {} })
        return { agent: agents.get(sessionId) }
      },
    }
    return ctx
  }

  const ctx = makeCtx()
  const waterfall = captureWaterfall(ctx, 'tools/execute')
  apply(ctx, { home })
  const rt = ctx.provided.get('omniTeam')
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  const origWarn = rt.warn
  rt.warn = (...args) => { warnings.push(args); return origWarn?.(...args) }
  rt.deliver = async msg => { delivered.push(msg) }
  await rt.load()

  const ensure = id => {
    if (!agents.has(id)) agents.set(id, { id, session: createSession(id), followup: () => {} })
    return agents.get(id)
  }
  const b1Chat = ensure('s-b1')
  const b1Group = ensure('g-b1')
  const reqTool = rt.teamTools.find(tool => tool.name === 'request_secret')
  const saveCapTool = rt.teamTools.find(tool => tool.name === 'save_capability')

  // R2 F2: key already saved with scope:'all' in own-chat STILL queues a kind:'allow' private card in group when seat grant is missing!
  const ownScopeVal = ['own', 'scope', 'all', 'val', '123'].join('-')
  await rt.settingsSecretEndpoint('secret-set', {
    name: 'OWN_SCOPE_ALL_KEY',
    value: ownScopeVal,
    scope: 'all',
    store: rt.secretStoreView(),
  })
  const grpAskExisting = await reqTool.execute({ name: 'OWN_SCOPE_ALL_KEY', purpose: 'Need in group' }, { agent: b1Group, callId: 'c-r2-f2' })
  assert.equal(grpAskExisting, 'Waiting for the user to answer a private request.')
  const allowExistingReq = rt.state.secretRequests.b1.find(r => r.name === 'OWN_SCOPE_ALL_KEY' && r.status === 'pending')
  assert.equal(allowExistingReq.kind, 'allow')
  await rt.settingsSecretEndpoint('secret-allow', { requestId: allowExistingReq.id, store: rt.secretStoreView() })
  assert.equal((await rt.humanSecretAdmission.grantsFor('g-b1')).has('OWN_SCOPE_ALL_KEY'), true)
  const runShell = async (agentObj, secretName) => {
    const exec = { name: 'bash', definition: ctx.tools.get('bash'), arguments: { command: `echo "$DSH_SECRET_${secretName}"` }, agent: agentObj }
    let observed
    await waterfall.waterfall(ctx, 'tools/execute', exec, () => {
      observed = shellEnv?.resolve(exec)?.[`DSH_SECRET_${secretName}`]
      return { content: [{ type: 'text', text: 'ok' }] }
    })
    return observed
  }
  assert.equal(await runShell(b1Group, 'OWN_SCOPE_ALL_KEY'), ownScopeVal)
  // Once seat grant exists, asking again reports already accessible.
  assert.equal(await reqTool.execute({ name: 'OWN_SCOPE_ALL_KEY', purpose: 'Again' }, { agent: b1Group, callId: 'c-r2-f2-2' }),
    'You already have access to that key in your private environment.')

  // R2 F3: ref delivery refuses mapped/stored/feature key names, and admitCapabilitySecretRef renames collisions against sources & feature names + keeps ref values out of rt.secretValue().
  await rt.settingsSecretEndpoint('secret-source-set', {
    name: 'MAPPED_ONLY_KEY',
    provider: 'bitwarden',
    connection: 'conn-1',
    item: '22222222-2222-2222-2222-222222222222',
    field: 'login.password',
    scope: 'all',
  })
  const refMappedReply = await reqTool.execute({ name: 'MAPPED_ONLY_KEY', purpose: 'Try shadow', delivery: 'ref' }, { agent: b1Chat })
  assert.match(refMappedReply, /send the key's name/i)
  const fileMappedReply = await reqTool.execute({ name: 'MAPPED_ONLY_KEY', purpose: 'Try shadow file', delivery: 'file' }, { agent: b1Chat })
  assert.match(fileMappedReply, /send the key's name/i)

  // Even if a ref was issued with a name matching a mapped key or reserved feature secret, admitCapabilitySecretRef renames it to CAP_...
  const directMappedRef = rt.secretRefs.issueRef({ value: ['shadow', 'attempt', 'val'].join('-'), name: 'MAPPED_ONLY_KEY', botId: 'b1' })
  const admittedMapped = await rt.admitCapabilitySecretRef(directMappedRef.ref, { botId: 'b1', capName: 'shadow-test', sessionId: 's-b1' })
  assert.match(admittedMapped.name, /^CAP_SHADOW_TEST_/)
  assert.notEqual(admittedMapped.name, 'MAPPED_ONLY_KEY')
  assert.equal(rt.secretValue('MAPPED_ONLY_KEY'), undefined)

  rt.state.connectors ??= {}
  rt.state.connectors.slack = { custom: {} }
  const directFeatureRef = rt.secretRefs.issueRef({ value: ['feature', 'shadow', 'val'].join('-'), name: 'CONNECTOR_SLACK_TOKEN', botId: 'b1' })
  const admittedFeature = await rt.admitCapabilitySecretRef(directFeatureRef.ref, { botId: 'b1', capName: 'feat-test', sessionId: 's-b1' })
  assert.match(admittedFeature.name, /^CAP_FEAT_TEST_/)
  assert.notEqual(admittedFeature.name, 'CONNECTOR_SLACK_TOKEN')

  // R2 F5: when Vault is attached and writing fails (e.g., whitespace-padded value under MIN_VALUE after trim, or read-only/store failure), fail save & warn rather than silently downgrading to admitted/.
  const badRef = rt.secretRefs.issueRef({ value: '   x', name: 'SHORT_TRIM_REF', botId: 'b1' })
  warnings.length = 0
  const failSaveMsg = await saveCapTool.execute({
    name: 'fail-vault-ref',
    kind: 'mcp',
    transport: 'stdio',
    command: 'npx',
    env: { TOK: badRef.ref },
  }, { agent: b1Chat })
  assert.match(failSaveMsg, /at least 4/i)
  assert.equal(warnings.length > 0, true)
  assert.equal(existsSync(join(rt.secretRefs.refsDir, 'admitted')), false)

  // R2 F6: when recordFill fails (e.g. session cannot be flushed), Bot is NOT told "you may use it now" / "Use it as $DSH_SECRET_".
  const origFlush = ctx.sessions.flush
  ctx.sessions.flush = async () => false
  delivered.length = 0
  await reqTool.execute({ name: 'FAIL_GRANT_ALLOW_KEY', purpose: 'Allow fail test' }, { agent: b1Group, callId: 'c-f6' })
  const f6Req = rt.state.secretRequests.b1.find(r => r.name === 'FAIL_GRANT_ALLOW_KEY' && r.status === 'pending')
  // Create stored secret first, or reuse OWN_SCOPE_ALL_KEY via direct request push for b2 in r1.
  await rt.settingsSecretEndpoint('secret-cancel', { requestId: f6Req.id })
  await rt.settingsSecretEndpoint('secret-set', { name: 'GRANT_FAIL_KEY', value: ['grant', 'fail', 'secret', '123'].join('-'), scope: ['b2'], store: rt.secretStoreView() })
  rt.state.secretRequests.b1.push({
    id: 'req-f6-allow',
    name: 'GRANT_FAIL_KEY',
    purpose: 'Allow when flush fails',
    kind: 'allow',
    sessionId: 'g-b1',
    roomId: 'r1',
    groupPrivate: true,
    status: 'pending',
    askedAt: Date.now(),
  })
  delivered.length = 0
  const allowFailRes = await rt.settingsSecretEndpoint('secret-allow', { requestId: 'req-f6-allow', store: rt.secretStoreView() })
  assert.equal(allowFailRes.granted, false)
  assert.equal(delivered.some(d => /Use it as \$DSH_SECRET_|you may use it now/i.test(d.text)), false)
  ctx.sessions.flush = origFlush

  // R2 F7: Vault-admitted capability secrets persist in state.capabilitySecrets, survive restart, retire on re-save, and delete on capability-delete!
  await reqTool.execute({ name: 'CAP_PERSIST_1', purpose: 'Cap 1', delivery: 'ref' }, { agent: b1Chat, callId: 'c-f7-1' })
  const refReq1 = rt.state.secretRequests.b1.find(r => r.name === 'CAP_PERSIST_1' && r.status === 'pending')
  const issued1 = await rt.settingsSecretEndpoint('secret-set', { requestId: refReq1.id, value: ['cap', 'persist', 'val', '111'].join('-') })
  await saveCapTool.execute({ name: 'persist-cap', kind: 'mcp', transport: 'stdio', command: 'npx', env: { K: issued1.ref } }, { agent: b1Chat })
  assert.equal(rt.secretsView().some(s => s.name === 'CAP_PERSIST_1'), true)
  assert.deepEqual(rt.state.capabilitySecrets['persist-cap'], ['CAP_PERSIST_1'])

  // Re-save persist-cap with a new secret ref -> CAP_PERSIST_1 is retired from Vault!
  await reqTool.execute({ name: 'CAP_PERSIST_2', purpose: 'Cap 2', delivery: 'ref' }, { agent: b1Chat, callId: 'c-f7-2' })
  const refReq2 = rt.state.secretRequests.b1.find(r => r.name === 'CAP_PERSIST_2' && r.status === 'pending')
  const issued2 = await rt.settingsSecretEndpoint('secret-set', { requestId: refReq2.id, value: ['cap', 'persist', 'val', '222'].join('-') })
  await saveCapTool.execute({ name: 'persist-cap', kind: 'mcp', transport: 'stdio', command: 'npx', env: { K: issued2.ref } }, { agent: b1Chat })
  await new Promise(resolve => setImmediate(resolve))
  await rt.loadSecrets()
  assert.equal(rt.secretsView().some(s => s.name === 'CAP_PERSIST_1'), false)
  assert.equal(rt.secretsView().some(s => s.name === 'CAP_PERSIST_2'), true)
  assert.deepEqual(rt.state.capabilitySecrets['persist-cap'], ['CAP_PERSIST_2'])

  // Restart host, then delete persist-cap -> CAP_PERSIST_2 is deleted from Vault!
  await ctx.dispose()
  const ctx2 = makeCtx()
  apply(ctx2, { home })
  const rt2 = ctx2.provided.get('omniTeam')
  await rt2.load()
  await rt2.loadSecrets()
  assert.equal(rt2.secretsView().some(s => s.name === 'CAP_PERSIST_2'), true)
  await rt2.capabilityEndpoint('capability-delete', { name: 'persist-cap' })
  await new Promise(resolve => setImmediate(resolve))
  await rt2.loadSecrets()
  assert.equal(rt2.secretsView().some(s => s.name === 'CAP_PERSIST_2'), false)
  assert.equal(rt2.state.capabilitySecrets?.['persist-cap'], undefined)

  await ctx2.dispose()
})

test('admitCapabilitySecretRef handles malformed vault-sources.json without hanging and does not retain refSecrets on saveAdmittedSecret failure', async t => {
  // 1. Vault attached + malformed vault-sources.json (sourcesBroken truthy): fails closed cleanly instead of hanging.
  {
    const home = mkdtempSync(join(tmpdir(), 'bots-broken-vault-'))
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      mainBotIds: ['b1'],
      bots: {
        b1: { id: 'b1', sessionId: 's-b1', name: 'Alpha', role: 'Ops', instructions: '', model: 'deepseek/v4', createdAt: 1 },
      },
      rooms: {},
    }))
    writeFileSync(join(home, 'vault-sources.json'), '{malformed json')

    const warnings = []
    const ctx = fakeContext()
    const agents = new Map()
    const mockVault = { async read() { return { ok: false } } }
    const baseGet = ctx.get
    ctx.get = key => (key === 'agents' ? agents : key === 'secretSources' ? mockVault : baseGet(key))
    ctx.inject = (names, mount) => {
      if (Array.isArray(names) && names.length === 1 && names[0] === 'secretSources') {
        const stop = mount({ secretSources: mockVault, effect: fn => fn?.() ?? (() => {}) })
        return typeof stop === 'function' ? stop : () => {}
      }
      return undefined
    }
    ctx.provide('loader', { import: async () => ({}), unwrapExports: x => x })
    ctx.sessions = { flush: async () => {} }
    ctx.sessionController = {
      resolveAgent: async sessionId => {
        if (!agents.has(sessionId)) agents.set(sessionId, { id: sessionId, session: createSession(sessionId), followup: () => {} })
        return { agent: agents.get(sessionId) }
      },
    }

    apply(ctx, { home })
    const rt = ctx.provided.get('omniTeam')
    t.after(async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true })
    })
    const origWarn = rt.warn
    rt.warn = (...args) => { warnings.push(args); return origWarn?.(...args) }
    await rt.load()

    const issued = rt.secretRefs.issueRef({ value: ['broken', 'vault', 'secret', '123'].join('-'), name: 'BROKEN_VAULT_KEY', botId: 'b1' })
    await assert.rejects(
      rt.admitCapabilitySecretRef(issued.ref, { botId: 'b1', capName: 'broken-cap', sessionId: 's-b1' }),
      /unavailable to save this key/i,
    )
    assert.equal(warnings.some(args => String(args[0] ?? '').includes('could not store capability ref secret')), true)
    assert.equal(rt.isRefSecret('BROKEN_VAULT_KEY', 'b1'), false)
    // R3 F5: unhealthy Vault check runs before consuming the one-time ref, so the ref stays unburned.
    assert.ok(rt.peekSecretRef(issued.ref, { botId: 'b1' }))
  }

  // 2. Vault detached + malformed vault-sources.json (sourcesBroken truthy): renames to fresh CAP_... without hanging.
  // 3. saveAdmittedSecret failure (non-0600 admitted.key): does not retain an unpersisted entry in refSecrets.
  {
    const home = mkdtempSync(join(tmpdir(), 'bots-broken-off-'))
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      mainBotIds: ['b1'],
      bots: {
        b1: { id: 'b1', sessionId: 's-b1', name: 'Alpha', role: 'Ops', instructions: '', model: 'deepseek/v4', createdAt: 1 },
      },
      rooms: {},
    }))
    writeFileSync(join(home, 'vault-sources.json'), '{malformed json')

    const ctx = fakeContext()
    const agents = new Map()
    const baseGet = ctx.get
    ctx.get = key => (key === 'agents' ? agents : baseGet(key))
    ctx.provide('loader', { import: async () => ({}), unwrapExports: x => x })
    ctx.sessions = { flush: async () => {} }
    ctx.sessionController = {
      resolveAgent: async sessionId => {
        if (!agents.has(sessionId)) agents.set(sessionId, { id: sessionId, session: createSession(sessionId), followup: () => {} })
        return { agent: agents.get(sessionId) }
      },
    }

    apply(ctx, { home })
    const rt = ctx.provided.get('omniTeam')
    t.after(async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true })
    })
    await rt.load()

    const issuedOff = rt.secretRefs.issueRef({ value: ['broken', 'off', 'secret', '456'].join('-'), name: 'BROKEN_OFF_KEY', botId: 'b1' })
    const admittedOff = await rt.admitCapabilitySecretRef(issuedOff.ref, {
      botId: 'b1',
      capName: 'broken-off-cap',
      sessionId: 's-b1',
    })
    assert.equal(admittedOff.storage, 'ref')
    assert.match(admittedOff.name, /^CAP_BROKEN_OFF_CAP_[A-F0-9]{8}$/)
    assert.notEqual(admittedOff.name, 'BROKEN_OFF_KEY')
    assert.equal(rt.isRefSecret(admittedOff.name, 'b1'), true)
  }

  // 3. saveAdmittedSecret failure (non-0600 admitted.key) with clean vault-sources: does not retain an unpersisted entry in refSecrets.
  {
    const home = mkdtempSync(join(tmpdir(), 'bots-save-admitted-fail-'))
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      mainBotIds: ['b1'],
      bots: {
        b1: { id: 'b1', sessionId: 's-b1', name: 'Alpha', role: 'Ops', instructions: '', model: 'deepseek/v4', createdAt: 1 },
      },
      rooms: {},
    }))

    const ctx = fakeContext()
    const agents = new Map()
    const baseGet = ctx.get
    ctx.get = key => (key === 'agents' ? agents : baseGet(key))
    ctx.provide('loader', { import: async () => ({}), unwrapExports: x => x })
    ctx.sessions = { flush: async () => {} }
    ctx.sessionController = {
      resolveAgent: async sessionId => {
        if (!agents.has(sessionId)) agents.set(sessionId, { id: sessionId, session: createSession(sessionId), followup: () => {} })
        return { agent: agents.get(sessionId) }
      },
    }

    apply(ctx, { home })
    const rt = ctx.provided.get('omniTeam')
    t.after(async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true })
    })
    await rt.load()

    mkdirSync(rt.secretRefs.refsDir, { recursive: true, mode: 0o700 })
    writeFileSync(rt.secretRefs.admittedKeyPath, Buffer.alloc(32, 7), { mode: 0o644 })
    chmodSync(rt.secretRefs.admittedKeyPath, 0o644)
    const unpersistedVal = ['unpersisted', 'secret', '789'].join('-')
    const issuedFail = rt.secretRefs.issueRef({ value: unpersistedVal, name: 'UNPERSISTED_KEY', botId: 'b1' })
    await assert.rejects(
      rt.admitCapabilitySecretRef(issuedFail.ref, { botId: 'b1', capName: 'fail-persist', sessionId: 's-b1' }),
      /unsafe permissions/i,
    )
    assert.equal(rt.isRefSecret('UNPERSISTED_KEY', 'b1'), false)
    assert.equal(rt.redactSecrets(unpersistedVal).includes(unpersistedVal), true)
  }
})
