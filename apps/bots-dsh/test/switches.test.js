import { apply as registerBash } from '@deepseek-ai/dsh-tool-bash-persistent'
import { apply as registerTerminal } from '@deepseek-ai/dsh-tool-terminal'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { FILE_TOOLS, filesDenyMirror, switchesOf, switchPatch } from '../src/shared/computer-settings.js'

test('ordinary Bot switch defaults and legacy computer settings', () => {
  assert.deepEqual(switchesOf({}), { terminal: true, files: true, computerUse: 'off' })
  assert.deepEqual(switchesOf({ shell: false, ...filesDenyMirror({}, false, undefined, 64), computer: { level: 'view' } }),
    { terminal: false, files: false, computerUse: 'view' })
  const apps = { editor: { name: 'Editor', grantedAt: 1 } }
  assert.deepEqual(switchPatch({ shell: false, computer: { level: 'background', apps } }),
    { shell: false, level: 'background', apps })
})

test('switch patch refuses ambiguous or invalid values', () => {
  for (const input of [
    { switches: null },
    { switches: { files: 'false' } },
    { switches: { unexpected: true } },
    { switches: { computerUse: true } },
    { switches: { terminal: true }, shell: false },
    { apps: [], computer: { apps: {} } },
  ]) assert.throws(() => switchPatch(input), { code: 'bot/invalid' })
})

test('Files mirror preserves explicit denies through repeated off and on writes', () => {
  const explicit = ['read_image', 'schedule_edit']
  const off = filesDenyMirror({ denyTools: explicit }, false, undefined, 24)
  assert.deepEqual(off.denyTools, [...explicit, ...FILE_TOOLS.filter(name => name !== 'read_image')])
  assert.ok(!off.filesMirror.added.includes('read_image'))
  assert.deepEqual(filesDenyMirror(off, false, undefined, 24), off)
  assert.deepEqual(filesDenyMirror(off, true, undefined, 24), { denyTools: explicit, filesMirror: undefined })
  const replaced = filesDenyMirror(off, false, ['read', 'schedule_create'], 24)
  assert.deepEqual(filesDenyMirror(replaced, true, undefined, 24),
    { denyTools: ['read', 'schedule_create'], filesMirror: undefined })
})

test('Files mirror refuses a denial list it cannot represent', () => {
  assert.throws(() => filesDenyMirror({}, false, ['schedule_edit'], FILE_TOOLS.length),
    /needs 1 more denied-tool slots/)
})

test('a replacement app grants object is copied and must carry a valid grant record', () => {
  const apps = { editor: { name: 'Editor', grantedAt: 1 } }
  const patch = switchPatch({ apps })
  assert.deepEqual(patch.apps, apps)
  assert.notEqual(patch.apps.editor, apps.editor)
  assert.throws(() => switchPatch({ apps: { editor: true } }), /valid app grants/)
})

test('owner switch writes persist provenance before acknowledgment and refuse Bot actors', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-switches-'))
  const path = join(home, 'state.json')
  writeFileSync(path, JSON.stringify({
    version: 2, revision: 1, mainBotIds: ['b'],
    bots: { b: { id: 'b', name: 'Test Bot', sessionId: 'b', denyTools: ['read_image'] } },
  }))
  const ctx = fakeContext()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  const patch = { switches: { files: false } }
  const before = readFileSync(path)
  await assert.rejects(rt.updateBot('b', patch, 'b'), /Only the owner/)
  assert.deepEqual(readFileSync(path), before)

  const save = rt.saveCopy
  rt.saveCopy = async () => { throw new Error('write refused') }
  await assert.rejects(rt.updateBot('b', patch), /write refused/)
  assert.equal(switchesOf(rt.botOf('b')).files, true)
  assert.deepEqual(readFileSync(path), before)

  rt.saveCopy = save
  await rt.updateBot('b', patch)
  let saved = JSON.parse(readFileSync(path, 'utf8')).bots.b
  assert.equal(switchesOf(saved).files, false)
  assert.ok(saved.denyTools.includes('read_image'))
  assert.ok(!saved.filesMirror.added.includes('read_image'))

  await rt.updateBot('b', { switches: { files: true } })
  saved = JSON.parse(readFileSync(path, 'utf8')).bots.b
  assert.equal(switchesOf(saved).files, true)
  assert.deepEqual(saved.denyTools, ['read_image'])
  assert.equal(saved.filesMirror, undefined)
})

test('a saved Omni link reports its legacy switch limits before provider registration', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-legacy-switches-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 2, revision: 1, mainBotIds: ['b'],
    bots: { b: { id: 'b', name: 'Operator', sessionId: 'b' } },
  }))
  writeFileSync(join(home, 'omni.json'), '{}')
  const ctx = fakeContext()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  assert.equal(rt.omniLinked(), false)
  assert.equal(rt.omniRolePolicyReady('b'), false)
  assert.deepEqual(rt.effectiveBotSwitches(rt.botOf('b')),
    { terminal: true, files: 'partial', computerUse: 'off', filesHeldByOmni: ['read', 'write', 'edit', 'glob', 'grep'] })
  await rt.updateBot('b', { shell: true })
  await assert.rejects(rt.updateBot('b', { switches: { files: true } }), /holds read, write, edit, glob and grep/)
  assert.equal(rt.botOf('b').filesMirror, undefined)
  await rt.updateBot('b', { switches: { files: false } })
  assert.equal(rt.effectiveBotSwitches(rt.botOf('b')).files, false)
  const channels = { config: { omni: { url: 'https://fixture.invalid' } } }
  ctx.provide('omniChannels', channels)
  const terminal = () => rt.effectiveBotSwitches(rt.botOf('b')).terminal
  assert.equal(terminal(), 'unknown')
  const agent = { id: 'b', session: { id: 'b' } }
  ctx.provide('agents', { get: id => id === 'b' ? agent : undefined })
  ctx.tools.schemas = viewed => {
    assert.equal(viewed, agent)
    return [...ctx.registeredTools.values()]
  }
  registerBash(ctx, {})
  assert.equal(terminal(), false)
  ctx.systemPrompt.getSectionOrder = () => 0
  registerTerminal(ctx)
  const terminalNames = [...ctx.registeredTools.keys()].filter(name => name.startsWith('terminal_'))
  assert.ok(terminalNames.includes('terminal_send'))
  assert.equal(terminal(), 'partial')
  await rt.updateBot('b', { denyTools: [...FILE_TOOLS, ...terminalNames] })
  assert.equal(terminal(), false)
  await rt.updateBot('b', { denyTools: FILE_TOOLS })
  assert.equal(terminal(), 'partial')
  const schemaView = ctx.tools.schemas
  ctx.tools.schemas = () => { throw new Error('inventory unavailable') }
  assert.equal(terminal(), 'unknown')
  ctx.tools.schemas = schemaView
  channels.omniNamed = () => false
  assert.equal(terminal(), true)
  channels.omniNamed = () => true
  assert.equal(terminal(), 'partial')
  await rt.updateBot('b', { switches: { terminal: false } })
  assert.equal(terminal(), false)
  channels.omniNamed = () => { throw new Error('link is unavailable') }
  assert.equal(terminal(), false)
  await assert.rejects(rt.updateBot('b', { switches: { terminal: true } }), /could not confirm Omni linkage/)
  assert.equal(rt.effectiveBotSwitches(rt.botOf('b')).files, 'unknown')
  await assert.rejects(rt.updateBot('b', { switches: { files: true } }), /could not confirm Omni linkage/)
})

test('computer persistence failures roll back widening and retain safe local narrowing', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-computer-settings-'))
  const path = join(home, 'state.json')
  writeFileSync(path, JSON.stringify({
    version: 2, revision: 1, mainBotIds: ['b'],
    bots: { b: { id: 'b', name: 'Test Bot', sessionId: 'b',
      computer: { level: 'background', apps: { Editor: { name: 'Editor', grantedAt: 1 } } } } },
  }))
  const revoked = []
  const ctx = fakeContext({ services: { cuaAccess: {
    applications: async () => ({ allowedApps: [{ id: 'fake-editor', name: 'Editor' }] }),
    revoke: async id => { revoked.push(id) },
  } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  const before = readFileSync(path)
  const save = rt.save
  rt.save = async options => {
    assert.deepEqual(options, { required: true, durable: true })
    throw new Error('write refused')
  }
  const setLevel = level => rt.computerEndpoint('set-level', { botId: 'b', level })
  const revoke = () => rt.computerEndpoint('revoke-app', { botId: 'b', appKey: 'Editor' })
  await assert.rejects(setLevel('foreground'), /setting was not saved/)
  assert.equal(rt.computerLevelOf(rt.botOf('b')), 'background')
  await assert.rejects(setLevel('off'), /setting was not saved/)
  assert.equal(rt.computerLevelOf(rt.botOf('b')), 'off')
  await assert.rejects(revoke(), /revocation was not saved/)
  assert.equal(rt.botOf('b').computer.apps, undefined)
  assert.deepEqual(revoked, ['fake-editor'])
  assert.deepEqual(readFileSync(path), before)
  rt.save = save
  assert.equal(await revoke(), true)
  const saved = JSON.parse(readFileSync(path, 'utf8')).bots.b.computer
  assert.deepEqual(saved, {})
  assert.deepEqual(revoked, ['fake-editor', 'fake-editor'])
})

test('a predecessor denial edit makes advisory Files provenance stale', () => {
  const off = filesDenyMirror({ denyTools: ['read_image'] }, false, undefined, 64)
  const edited = { ...off, denyTools: ['read_image', 'schedule_edit'] }
  assert.equal(switchesOf(edited).files, false)
  assert.throws(() => filesDenyMirror(edited, true, undefined, 64), /denial provenance is stale/)
  assert.throws(() => filesDenyMirror(edited, true, ['schedule_edit'], 64), /Advanced denied tools/)
  assert.deepEqual(edited.denyTools, ['read_image', 'schedule_edit'])
})

test('Omni readiness requires a live provider and committed positions', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-omni-readiness-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 2, revision: 1, mainBotIds: ['b'],
    bots: { b: { id: 'b', name: 'Test Bot', sessionId: 'b' } },
  }))
  let identity
  let servedAttempt
  let provider
  const services = { get omniChannels() { return provider } }
  const ctx = fakeContext({ services })
  let route
  ctx.connection.fetch.register = options => { if (options.path === '/api/omni-ui') route = options; return () => {} }
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  const rt = createRuntime(ctx, { home })
  assert.equal(rt.omniRolePolicyReady('b'), false)
  await rt.load()
  const dispose = rt.hooks.role({ id: 'omni', name: 'Omni' })
  assert.equal(rt.omniRolePolicyReady('b'), false)
  if (typeof rt.commitOmniOperator !== 'function') return
  const prepare = async () => (await route.fetch(new Request('http://localhost/api/omni-ui', {
    method: 'POST', body: JSON.stringify({ endpoint: 'prepare-omni-operator', payload: {
      botId: 'b', linkAttempt: 'fixture', switches: { terminal: false, files: false, computerUse: 'off' },
    } }),
  }))).json()
  provider = { omniNamed: () => false, operatorPolicyIdentity: () => identity,
    prepareOperator: () => true, operatorPolicyReady: attempt => attempt === servedAttempt }
  assert.equal((await prepare()).ok, false)
  const current = { version: '1.0.0', source: 'fixture-source', archive: 'fixture-archive' }
  identity = current
  const prepared = await prepare()
  assert.equal(prepared.ok, true)
  await rt.commitOmniOperator(prepared.value.token, 'fixture')
  assert.equal(rt.omniRolePolicyReady('b'), false)
  servedAttempt = 'fixture'
  identity = { ...current, archive: 'wrong-archive' }
  assert.equal(rt.omniRolePolicyReady('b'), false)
  identity = current
  assert.equal(rt.omniRolePolicyReady('b'), true)
  const proof = rt.stateWriteProof
  rt.stateWriteProof = () => 'held'
  assert.equal(rt.omniRolePolicyReady('b'), false)
  rt.stateWriteProof = proof
  dispose()
  assert.equal(rt.omniRolePolicyReady('b'), false)
})

test('the Advanced editor can echo, add or remove denials while Files is off', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-files-editor-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 2, revision: 1, mainBotIds: ['b'],
    bots: { b: { id: 'b', name: 'Test Bot', sessionId: 'b', denyTools: ['read_image', 'bash'] } },
  }))
  const ctx = fakeContext()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  const checked = []
  rt.assertDenyTools = async (_id, names) => { checked.push([...names]) }
  await rt.updateBot('b', { switches: { files: false } })
  const bot = rt.botOf('b')
  const mirrored = structuredClone(bot.filesMirror)
  await rt.updateBot('b', { denyTools: [...bot.denyTools] })
  assert.deepEqual(checked.at(-1), ['read_image', 'bash'])
  assert.deepEqual(bot.filesMirror, mirrored)
  await rt.updateBot('b', { denyTools: [...bot.denyTools, 'schedule_edit'] })
  assert.deepEqual(checked.at(-1), ['read_image', 'bash', 'schedule_edit'])
  await rt.updateBot('b', { denyTools: bot.denyTools.filter(name => name !== 'bash') })
  assert.deepEqual(checked.at(-1), ['read_image', 'schedule_edit'])
  assert.equal(switchesOf(bot).files, false)
  await rt.updateBot('b', { switches: { files: true } })
  assert.equal(switchesOf(bot).files, true)
  assert.deepEqual(bot.denyTools, ['read_image', 'schedule_edit'])
  assert.equal(bot.filesMirror, undefined)
})

test('combined Computer switches contain only narrowing before a failed write and can retry', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-combined-computer-'))
  const path = join(home, 'state.json')
  const Editor = { name: 'Editor', grantedAt: 1 }
  const Other = { name: 'Other', grantedAt: 2 }
  writeFileSync(path, JSON.stringify({
    version: 2, revision: 1, mainBotIds: ['b'],
    bots: {
      b: { id: 'b', name: 'Test Bot', sessionId: 'b', computer: { level: 'background', apps: { Editor, Other } } },
      c: { id: 'c', name: 'Other Bot', sessionId: 'c', computer: { apps: { Other } } },
    },
  }))
  const revoked = []
  const masked = new Set()
  const registered = new Set()
  const agent = {
    id: 'b',
    session: { id: 'b' },
    ctx: { tools: {
      restrict({ deny }) {
        for (const name of deny) masked.add(name)
        return () => { for (const name of deny) masked.delete(name) }
      },
      register({ name }) {
        registered.add(name)
        return () => registered.delete(name)
      },
    } },
  }
  const services = {
    agents: { list: () => [agent] },
    computerUse: {},
    loader: { import: async name => ({ name }) },
    cuaAccess: {
      applications: async () => ({ allowedApps: [{ id: 'fake-editor', name: 'Editor' }, { id: 'fake-other', name: 'Other' }] }),
      revoke: async id => { revoked.push(id) },
    },
  }
  const ctx = fakeContext({ services })
  ctx.sessionController = { resolveAgent: async () => ({ agent }) }
  ctx.tools.schemas = () => [{ name: 'cua' }, { name: 'bash' }]
  ctx.plugin = () => ({ await: async () => {}, dispose: async () => {} })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  await rt.updateBot('b', { apps: { Editor, Other } })
  assert.deepEqual(revoked, [])
  const before = readFileSync(path)
  const save = rt.saveCopy
  rt.saveCopy = async () => { throw new Error('synthetic durable failure') }
  const requested = { switches: { terminal: false, computerUse: 'foreground' }, apps: { Other } }
  await assert.rejects(rt.updateBot('b', requested), /restricted here.*not saved.*other changes were not applied/)
  assert.deepEqual(revoked, ['fake-editor'])
  assert.deepEqual(rt.botOf('b').computer, { level: 'background', apps: { Other } })
  assert.deepEqual(rt.botOf('c').computer.apps, { Other })
  assert.notEqual(rt.botOf('b').shell, false)
  assert.deepEqual(readFileSync(path), before)
  rt.saveCopy = save
  await rt.updateBot('b', requested)
  const saved = JSON.parse(readFileSync(path, 'utf8')).bots
  assert.equal(saved.b.shell, false)
  assert.deepEqual(saved.b.computer, { level: 'foreground', apps: { Other } })
  assert.deepEqual(saved.c.computer.apps, { Other })
  assert.deepEqual(revoked, ['fake-editor'])

  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'ready')
  assert.deepEqual([...masked], ['bash'])
  assert.ok(registered.has('computer_handoff'))
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const run = async (method, args, provider) => {
    const exec = { name: `cua_driver_native__${method}`, arguments: args, agent, callId: method }
    const verdict = await gate(exec, async () => ({ kind: 'allow' }))
    assert.equal(verdict.kind, 'allow')
    return track(exec, () => provider(exec.signal))
  }
  const appId = 'com.example.Other'
  await rt.updateBot('b', { apps: { [appId]: { ...Other, id: appId } } })
  await run('list_apps', {}, async () => ({ apps: [{
    pid: 42, name: 'Other', bundle_id: appId, launch_path: '/Applications/Other.app',
  }] }))
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const working = run('get_window_state', { pid: 42 }, async signal => {
    entered.resolve(signal)
    await release.promise
    return signal.aborted
  })
  const signal = await Promise.race([entered.promise, working])
  assert.equal(signal.aborted, false)
  try {
    await rt.updateBot('b', { switches: { computerUse: 'off' } })
    assert.equal(signal.aborted, true)
  } finally {
    release.resolve()
  }
  assert.equal(await working, true)
  assert.deepEqual([...masked].sort(), ['bash', 'cua'])
  assert.ok(!registered.has('computer_handoff'))
  await rt.updateBot('b', { switches: { computerUse: 'view' } })
  assert.deepEqual([...masked], ['bash'])
  assert.ok(registered.has('computer_handoff'))
})

test('explicit revoke retries the shared provider decision without changing other Bot grants', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-shared-revoke-'))
  const shared = { name: 'Editor', grantedAt: 1 }
  const other = { name: 'Other', grantedAt: 2 }
  const path = join(home, 'state.json')
  writeFileSync(path, JSON.stringify({ version: 2, revision: 1, mainBotIds: ['b'], bots: {
    b: { id: 'b', name: 'First', sessionId: 'b', computer: { apps: { Editor: shared, Other: other } } },
    c: { id: 'c', name: 'Second', sessionId: 'c', computer: { apps: { Editor: shared, Other: other } } },
  } }))
  const revoked = []
  const ctx = fakeContext({ services: { cuaAccess: {
    applications: async () => ({ allowedApps: [{ id: 'shared-provider', name: 'Editor' }, { id: 'other-provider', name: 'Other' }] }),
    revoke: async id => revoked.push(id),
  } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  const save = rt.save
  rt.save = async () => { throw new Error('refused by fixture') }
  const revoke = () => rt.computerEndpoint('revoke-app', { botId: 'b', appKey: 'Editor' })
  await assert.rejects(revoke(), /revocation was not saved/)
  assert.deepEqual(rt.botOf('b').computer.apps, { Other: other })
  assert.deepEqual(revoked, ['shared-provider'])
  rt.save = save
  await revoke()
  assert.deepEqual(revoked, ['shared-provider', 'shared-provider'])
  const { bots } = JSON.parse(readFileSync(path, 'utf8'))
  assert.deepEqual(bots.b.computer.apps, { Other: other })
  assert.deepEqual(bots.c.computer.apps, { Editor: shared, Other: other })
})

test('createBot with files: false disables FILE_TOOLS and sets filesMirror cleanly at creation', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-create-files-off-'))
  const ctx = fakeContext()
  const workspaces = new Map()
  let sessions = 0
  Object.assign(ctx, {
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async path => [...workspaces.values()].find(w => w.path === path),
      create: async path => {
        const w = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(w.id, w)
        return w
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, followup: () => {} } }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  const bot = await rt.createBot({ name: 'Omni', kind: 'omni', main: true, shell: false, files: false, pickModel: true })
  assert.equal(bot.shell, false)
  assert.deepEqual(switchesOf(bot), { terminal: false, files: false, computerUse: 'off' })
  assert.ok(FILE_TOOLS.every(name => bot.denyTools?.includes(name)))
  assert.ok(bot.filesMirror !== undefined)

  // T10: child created by a Files-off creator with files: false preserves generated provenance so enabling Files removes FILE_TOOLS.
  const child = await rt.createBot({ name: 'Child', createdBy: bot.id, shell: false, files: false, pickModel: true })
  assert.deepEqual(switchesOf(child), { terminal: false, files: false, computerUse: 'off' })
  assert.ok(FILE_TOOLS.every(name => child.filesMirror?.added?.includes(name)), 'inherited generated FILE_TOOLS must remain in filesMirror.added')
  const reenabled = filesDenyMirror(child, true, undefined, 64)
  assert.deepEqual(reenabled.denyTools, [], 'enabling Files on child must remove inherited generated FILE_TOOLS')
})
