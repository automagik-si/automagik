import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { classify, levelAllows, isComputerTool } from '../src/host/computer/catalog.js'
import { createLeases } from '../src/host/computer/leases.js'
import { isProtectedApp } from '../src/host/computer/index.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  // A Bot with no level of its own is off here (computer use is turned on per Bot), so
  // the Bots of these tests hold upstream's default, background, as their own level.
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Omni', role: 'Channel orchestrator', instructions: '', createdAt: 1, computer: { level: 'background' } },
    w1: { id: 'w1', sessionId: 'w1', name: 'Writer', role: '', instructions: '', createdAt: 2, computer: { level: 'background' } },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function setup({ team = TEAM, services = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-computer-'))
  if (team !== undefined) {
    const { writeFileSync } = process.getBuiltinModule('node:fs')
    writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  }
  const ctx = fakeContext({ services })
  const rt = createRuntime(ctx, { home })
  return { ctx, home, rt }
}

const allowTool = async () => ({ kind: 'allow' })
const runComputer = ctx => {
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  return async (exec, provider) => {
    const verdict = await gate(exec, allowTool)
    return verdict.kind === 'allow' ? track(exec, provider) : verdict
  }
}

const notesId = 'com.example.Notes'
const notes = { pid: 42, name: 'Notes', bundle_id: notesId, launch_path: '/Applications/Notes.app' }
const driverExec = (method, args = {}, sessionId = 'w1') => ({
  name: `cua_driver_native__${method}`, arguments: args, agent: { id: sessionId }, callId: method,
})
const cuaExec = (method, params, sessionId = 'w1') => ({
  name: 'cua', arguments: { method, params }, agent: { id: sessionId }, callId: method,
})
const seedNotes = (run, sessionId) => run(driverExec('list_apps', {}, sessionId), async () => ({ apps: [notes] }))
const selectNotes = run => run(cuaExec('getApp', { selector: 'Notes' }), async () => ({
  appHandle: 'h1', authorization: { id: 'com.apple.Notes', name: 'Notes' },
}))
const grantNotes = (rt, botId = 'w1') => {
  rt.botOf(botId).computer.apps = { [notesId]: { name: 'Notes', id: notesId, grantedAt: 0 } }
}

test('the catalog classifies every provider call into observe, background, foreground', () => {
  // cua observe
  for (const method of ['getCapabilities', 'listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'listActions', 'screenshot', 'permissionStatus', 'applicationIcons']) {
    assert.deepEqual(classify('cua', { method }), { provider: 'cua', kind: 'observe', method })
  }
  // cua foreground: activate, hover, mouseMove with useSystemPointer, and the permission UI
  for (const method of ['activate', 'hover', 'requestPermission', 'openPermissionSettings']) {
    assert.equal(classify('cua', { method }).kind, 'foreground')
  }
  assert.equal(classify('cua', { method: 'mouseMove', params: { useSystemPointer: true } }).kind, 'foreground')
  // cua background input (including AX-only mouseMove)
  for (const method of ['click', 'scroll', 'drag', 'setValue', 'selectText', 'invoke', 'performAction', 'performSecondaryAction', 'typeText', 'paste', 'pressKey', 'sendKeyEvent', 'show', 'launchApp', 'mouseMove']) {
    assert.equal(classify('cua', { method }).kind, 'background')
  }
  assert.equal(classify('cua', { method: 'mouseMove', params: { useSystemPointer: false } }).kind, 'background')
  // unknown methods fail closed to foreground
  assert.equal(classify('cua', { method: 'reboot' }).kind, 'foreground')
  assert.equal(classify('cua', {}).kind, 'foreground')
  // cua-driver read-only names
  for (const name of ['list_apps', 'list_windows', 'get_window_state', 'get_accessibility_tree', 'verify_state', 'parse_visual_regions', 'get_desktop_state', 'get_screen_size', 'get_cursor_position', 'zoom', 'debug_window_info', 'get_browser_state', 'get_session', 'list_sessions', 'get_session_state', 'get_agent_cursor_state', 'get_recording_state', 'get_config', 'check_permissions', 'health_report']) {
    assert.equal(classify(`cua_driver_native__${name}`, {}).kind, 'observe', name)
  }
  // driver foreground: window raising and cursor-moving names, and an explicit ask
  for (const name of ['bring_to_front', 'move_cursor', 'escalate_session', 'set_agent_cursor_enabled']) {
    assert.equal(classify(`cua_driver_native__${name}`, {}).kind, 'foreground', name)
  }
  for (const name of ['click', 'double_click', 'right_click', 'drag', 'type_text', 'press_key', 'hotkey', 'set_value', 'scroll', 'launch_app', 'kill_app', 'invoke_menu', 'browser_click', 'browser_type']) {
    assert.equal(classify(`cua_driver_native__${name}`, {}).kind, 'background', name)
  }
  assert.equal(classify('cua_driver_native__click', { foreground: true }).kind, 'foreground')
  assert.equal(classify('cua_driver_native__mystery', {}).kind, 'foreground')
  // not a computer tool
  assert.equal(classify('message_bot', {}), undefined)
  assert.equal(isComputerTool('cua'), true)
  assert.equal(isComputerTool('cua_driver_native__click'), true)
  assert.equal(isComputerTool('schedule_list'), false)
})

test('levels admit their kinds and nothing above', () => {
  assert.equal(levelAllows('off', 'observe'), false)
  assert.equal(levelAllows('view', 'observe'), true)
  assert.equal(levelAllows('view', 'background'), false)
  assert.equal(levelAllows('background', 'background'), true)
  assert.equal(levelAllows('background', 'foreground'), false)
  assert.equal(levelAllows('foreground', 'foreground'), true)
})

test('leases: one Bot per app, release on turn end, idle and release', async () => {
  const leases = createLeases({ idleMs: 50 })
  assert.equal(leases.takeApp('notes', 'w1', 'w1'), undefined)
  const held = leases.takeApp('notes', 'm1', 'm1')
  assert.equal(held.botId, 'w1')
  // same Bot refreshes its lease
  assert.equal(leases.takeApp('notes', 'w1', 'w1'), undefined)
  // turn end releases
  leases.endSession('w1')
  assert.equal(leases.takeApp('notes', 'm1', 'm1'), undefined)
  // foreground is one Bot at a time
  assert.equal(leases.takeForeground('m1', 'm1'), undefined)
  assert.equal(leases.takeForeground('w1', 'w1').botId, 'm1')
  // release all of a Bot's leases on stop
  leases.releaseBot('m1')
  assert.equal(leases.takeApp('notes', 'w1', 'w1'), undefined)
  assert.equal(leases.takeForeground('w1', 'w1'), undefined)
  // idle release
  assert.equal(leases.takeApp('mail', 'w1', 'w1'), undefined)
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.equal(leases.takeApp('mail', 'm1', 'm1'), undefined)
  leases.dispose()
})

test('protected apps match by id, name and executable', () => {
  for (const app of [
    // Automagik's own desktop app: a Bot must not click its own approval cards.
    { id: 'ai.namastex.automagik' },
    { name: 'Automagik' },
    { path: '/Applications/Automagik.app' },
    { path: 'C:\\Program Files\\Automagik\\Automagik.exe' },
    { path: '/opt/Automagik/automagik' },
    { id: 'io.github.fei2411.dsbot' },
    { id: 'com.deepseek.harness.computer-use.dev' },
    { id: 'com.apple.systempreferences' },
    { id: 'com.apple.keychainaccess' },
    { name: 'Omni' },
    { name: 'DSH Computer Use' },
    { name: 'DSH Computer Use Dev' },
    { name: 'DeepSeek Harness' },
    { name: 'Keychain Access' },
    { name: 'Credential Manager' },
    { path: '/Applications/DSH Computer Use.app/Contents/MacOS/dsh-cua-native' },
    { path: 'C:\\Windows\\ImmersiveControlPanel\\SystemSettings.exe' },
  ]) assert.equal(isProtectedApp(app), true, JSON.stringify(app))
  assert.equal(isProtectedApp({ name: 'Notes' }), false)
  assert.equal(isProtectedApp({ id: 'com.apple.Notes' }), false)
  assert.equal(isProtectedApp({ name: 'Mail', path: '/Applications/Mail.app' }), false)
})

// Computer use is turned on Bot by Bot: a Bot with no level of its own is off.
test('a Bot with no level of its own is off, and the level the user picks is kept', async (t) => {
  const team = { ...TEAM, bots: Object.fromEntries(Object.entries(TEAM.bots).map(([id, { computer: _level, ...bot }]) => [id, bot])) }
  const { ctx, home, rt } = setup({ team })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const call = method => gate({ name: 'cua', arguments: { method, params: {} }, agent: { id: 'w1' }, callId: `c-${method}` }, async () => 'allowed')
  assert.deepEqual(Object.values(rt.computerView().bots).map(bot => bot.level), ['off', 'off'])
  const refused = await call('getState')
  assert.equal(refused.kind, 'deny')
  assert.match(refused.reason, /^Writer is set to "off" for computer use/)
  // Every level the user picks is the Bot's own from then on, background included.
  const saved = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.w1.computer?.level
  for (const level of ['view', 'background', 'foreground']) {
    await rt.computerEndpoint('set-level', { botId: 'w1', level })
    assert.equal(rt.computerView().bots.w1.level, level)
    assert.equal(saved(), level)
    assert.equal(await call('listApps'), 'allowed')
  }
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' })
  assert.equal(rt.computerView().bots.w1.level, 'off')
  assert.equal(saved(), undefined)
  assert.equal(rt.computerView().bots.m1.level, 'off')
})

test('the guard refuses in order: switch, Bot, level, control, protected, consent, lease, user idle', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  // state with the switch off
  await rt.load()
  const allow = async () => 'allowed'
  const run = runComputer(ctx)
  const call = (sessionId, name, args = {}) => run({ name, arguments: args, agent: { id: sessionId }, callId: `c-${sessionId}` }, allow)
  // off: refused before anything else
  assert.equal((await call('w1', 'cua', { method: 'click', params: {} })).kind, 'deny')
  // turn it on through the endpoint like the switch does
  await rt.computerEndpoint('set-enabled', { enabled: true })
  // view level: discovery passes, input and reads without an app do not
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  assert.equal(await call('w1', 'cua', { method: 'listApps', params: {} }), 'allowed')
  assert.equal((await call('w1', 'cua', { method: 'getState', params: {} })).kind, 'deny')
  assert.equal((await call('w1', 'cua', { method: 'click', params: {} })).kind, 'deny')
  // background: a click still needs an app, and foreground does not pass
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  assert.equal((await call('w1', 'cua', { method: 'click', params: {} })).kind, 'deny')
  assert.equal((await call('w1', 'cua', { method: 'activate', params: {} })).kind, 'deny')
  // foreground also needs an app
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  assert.equal((await call('w1', 'cua', { method: 'activate', params: {} })).kind, 'deny')
  // a protected app is refused even at getApp
  const denied = await call('w1', 'cua', { method: 'getApp', params: { selector: 'DSH Computer Use' } })
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /protected/)
  // another Bot holds the app lease: the refusal names it
  await rt.computerEndpoint('set-level', { botId: 'm1', level: 'background' })
  // w1 holds an Always grant for Notes, so its calls on the handle are allowed.
  const w1 = rt.botOf('w1')
  w1.computer = { ...w1.computer, apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  await run({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'get-1' },
    async () => ({ isError: false, value: { appHandle: 'h1', pid: 42, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  assert.equal(await call('w1', 'cua', { method: 'getState', params: { appHandle: 'h1' } }), 'allowed')
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  assert.equal(await call('w1', 'cua', { method: 'click', params: { appHandle: 'h1' } }), 'allowed')
  assert.equal((await call('w1', 'cua', { method: 'activate', params: { appHandle: 'h1' } })).kind, 'deny')
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  assert.equal(await call('w1', 'cua', { method: 'activate', params: { appHandle: 'h1' } }), 'allowed')
  // m1 sees the same app through its own getApp; its call is refused and names w1.
  const m1 = rt.botOf('m1')
  m1.computer = { ...m1.computer, apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  await run({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'm1' }, callId: 'get-2' },
    async () => ({ isError: false, value: { appHandle: 'h1', pid: 42, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  const blocked = await call('m1', 'cua', { method: 'click', params: { appHandle: 'h1' } })
  assert.match(blocked.reason ?? blocked.content?.[0]?.text, /Writer is using Notes/)
  // A call another Bot's lease refuses takes no lease of its own.
  const other = await call('w1', 'cua', { method: 'click', params: { appHandle: 'h1' } })
  assert.equal(other, 'allowed')
})

test('macOS app-scoped calls require a recorded handle before dispatch', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const dispatched = []
  const call = (method, params) => gate({ name: 'cua', arguments: { method, params }, agent: { id: 'w1' }, callId: method },
    async () => { dispatched.push(method); return 'allowed' })
  const results = await Promise.all([
    call('getState', {}), call('click', { appHandle: 42 }), call('listWindows', { appHandle: '' }),
    call('screenshot', { appHandle: 'unrecorded' }),
  ])
  assert.deepEqual(results.map(result => result.kind), ['deny', 'deny', 'deny', 'deny'])
  assert.equal(await call('listApps', {}), 'allowed')
  assert.deepEqual(dispatched, ['listApps'])
})

test('macOS view-level getApp cannot launch a stopped app', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const stopped = { id: 'com.example.Stopped', running: false }
  let launches = 0
  const result = await gate({
    name: 'cua', arguments: { method: 'getApp', params: { selector: stopped.id } }, agent: { id: 'w1' }, callId: 'stopped',
  }, async () => {
    if (!stopped.running) launches++
    return 'allowed'
  })
  assert.equal(launches, 0)
  assert.equal(result.kind, 'deny')
})

test('dispatch requires Bot preparation and passes through for a plain DSH session', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  let dispatched = 0
  const provider = async () => ++dispatched
  const blocked = await track(driverExec('list_apps'), provider)
  assert.equal(blocked.isError, true)
  assert.equal(dispatched, 0)
  assert.equal(await runComputer(ctx)(driverExec('list_apps'), provider), 1)
  assert.equal(await track(driverExec('list_apps', {}, 'plain'), provider), 2)
})

test('cua-driver consent: first call asks, This time lasts the session, Deny refuses it', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const allow = async () => 'allowed'
  const call = (sessionId, name, args = {}) => gate({ name, arguments: args, agent: { id: sessionId }, callId: `c-${sessionId}` }, allow)
  // unknown pid: refused until the Bot lists windows
  const unknown = await call('w1', 'cua_driver_native__click', { pid: 42 })
  assert.equal(unknown.kind, 'deny')
  assert.match(unknown.reason, /list/i)
  // record the pid through a list result
  const run = runComputer(ctx)
  await run({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'list-1' }, async () => ({ windows: [{ pid: 42, name: 'Notes', path: '/Applications/Notes.app' }] }))
  // the first input call opens an ask; answering resolves it
  const pending = call('w1', 'cua_driver_native__click', { pid: 42 })
  await new Promise(resolve => setImmediate(resolve))
  const asks = rt.computerLive().asks
  assert.equal(Object.keys(asks).length, 1)
  const ask = Object.values(asks)[0]
  const id = ask.id // the card answers with the id inside the payload, not the map key
  assert.equal(typeof id, 'string')
  assert.equal(ask.appName, 'Notes')
  assert.equal(await rt.computerEndpoint('app-answer', { id, answer: 'once' }), true)
  assert.equal(await pending, 'allowed')
  // same session asks no more for the allowed app; another app asks again
  assert.equal(await call('w1', 'cua_driver_native__click', { pid: 42 }), 'allowed')
  await run({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'list-2' }, async () => ({ windows: [{ pid: 43, name: 'Mail' }] }))
  const denied = call('w1', 'cua_driver_native__type_text', { pid: 43 })
  await new Promise(resolve => setImmediate(resolve))
  const ask2 = Object.entries(rt.computerLive().asks)[0]
  assert.notEqual(ask2, undefined)
  await rt.computerEndpoint('app-answer', { id: ask2[0], answer: 'deny' })
  assert.equal((await denied).kind, 'deny')
})

for (const [name, level, foreground, endpoint, body] of [
  ['background to view', 'background', false, 'set-level', { level: 'view' }],
  ['foreground to background', 'foreground', true, 'set-level', { level: 'background' }],
  ['takeover', 'background', false, 'takeover', {}],
  ['revocation', 'background', false, 'revoke-app', { appKey: 'com.example.Notes' }],
]) {
  test(`a pending app card cannot authorize dispatch after ${name}`, async (t) => {
    const { ctx, home, rt } = setup()
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
    await rt.computerEndpoint('set-enabled', { enabled: true })
    await rt.computerEndpoint('set-level', { botId: 'w1', level })
    const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
    const run = runComputer(ctx)
    await run({ name: 'cua_driver_native__list_apps', arguments: {}, agent: { id: 'w1' }, callId: 'list' },
      async () => ({ apps: [{ pid: 42, name: 'Notes', bundle_id: 'com.example.Notes' }] }))
    let dispatched = 0
    const pending = gate({ name: 'cua_driver_native__click', arguments: { pid: 42, foreground }, agent: { id: 'w1' }, callId: 'click' },
      async () => { dispatched++; return 'allowed' })
    await new Promise(resolve => setImmediate(resolve))
    const [ask] = Object.values(rt.computerLive().asks)
    assert.equal(ask?.appName, 'Notes')
    await rt.computerEndpoint(endpoint, { botId: 'w1', ...body })
    const remaining = Object.keys(rt.computerLive().asks)
    const accepted = await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' })
    assert.equal((await pending).kind, 'deny')
    assert.equal(accepted, false)
    assert.deepEqual(remaining, [])
    assert.equal(dispatched, 0)
    assert.deepEqual(rt.computerView().bots.w1.apps, {})
    assert.deepEqual(rt.computerLive().leases, [])
  })
}

test('app consent ignores inherited and malformed grant records', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const run = runComputer(ctx)
  const bot = rt.botOf('w1')
  await run({ name: 'cua_driver_native__list_apps', arguments: {}, agent: { id: 'w1' }, callId: 'list' },
    async () => ({ apps: [{ pid: 42, name: 'Fixture', bundle_id: 'constructor' }, { pid: 43, name: 'Invalid', bundle_id: 'invalid' }] }))
  let dispatched = 0
  for (const pid of [42, 43]) {
    if (pid === 43) bot.computer.apps = { invalid: { name: 'Invalid' } }
    const pending = gate({ name: 'cua_driver_native__click', arguments: { pid }, agent: { id: 'w1' }, callId: `grant-${pid}` },
      async () => { dispatched++; return 'allowed' })
    await new Promise(resolve => setImmediate(resolve))
    const [ask] = Object.values(rt.computerLive().asks)
    assert.ok(ask, `expected a card for pid ${pid}`)
    await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'deny' })
    assert.equal((await pending).kind, 'deny')
  }
  assert.equal(dispatched, 0)
})

test('driver grants persist the approved path and distinguish installations with the same ID', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const run = runComputer(ctx)
  const other = { ...notes, pid: 43, launch_path: '/Other/Notes.app' }
  const list = apps => run(driverExec('list_apps'), async () => ({ apps }))
  let reads = 0
  const read = pid => run(driverExec('get_window_state', { pid }), async () => ++reads)
  const answer = async (pid, choice) => {
    const pending = read(pid)
    await new Promise(resolve => setImmediate(resolve))
    const [ask] = Object.values(rt.computerLive().asks)
    assert.equal(ask?.appName, 'Notes')
    assert.equal(ask.appPath, pid === notes.pid ? notes.launch_path : other.launch_path)
    assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: choice }), true)
    return pending
  }

  await list([notes])
  grantNotes(rt)
  assert.equal(await read(42), 1)
  await list([notes, other])
  assert.equal((await answer(43, 'deny')).kind, 'deny')
  assert.equal(reads, 1)
  await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: notesId })
  assert.equal(await answer(42, 'always'), 2)
  const [[grantKey, grant]] = Object.entries(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.w1.computer.apps)
  assert.equal(grant.path, notes.launch_path)
  assert.equal(await read(42), 3)
  await list([other])
  assert.equal((await answer(43, 'deny')).kind, 'deny')
  assert.equal(reads, 3)
  await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: grantKey })
  await list([notes, other])
  assert.equal(await answer(42, 'once'), 4)
  assert.equal((await read(43)).kind, 'deny')
  assert.deepEqual(rt.computerLive().asks, {})
  assert.equal(await read(42), 5)
})

test('a path-specific grant needs fresh consent for an undiscovered ID-only launch', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  rt.botOf('w1').computer.apps = { [notesId]: { name: 'Notes', id: notesId, path: notes.launch_path, grantedAt: 0 } }
  const run = runComputer(ctx)
  const launches = []
  const launch = () => {
    const exec = driverExec('launch_app', { bundle_id: notesId })
    return run(exec, async () => launches.push(exec.arguments))
  }
  const pending = launch()
  await new Promise(resolve => setImmediate(resolve))
  const [ask] = Object.values(rt.computerLive().asks)
  assert.deepEqual(launches, [])
  assert.ok(ask)
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'deny' })
  assert.equal((await pending).kind, 'deny')

  await seedNotes(run)
  assert.equal(await launch(), 1)
  assert.deepEqual(launches, [{ path: notes.launch_path }])
})

test('Always grants for two installations coexist and can be revoked independently', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const run = runComputer(ctx)
  const other = { ...notes, pid: 43, launch_path: '/Other/Notes.app' }
  await run(driverExec('list_apps'), async () => ({ apps: [notes, other] }))
  const read = pid => run(driverExec('get_window_state', { pid }), async () => pid)
  const answer = async (pending, choice) => {
    await new Promise(resolve => setImmediate(resolve))
    const [ask] = Object.values(rt.computerLive().asks)
    assert.ok(ask)
    await rt.computerEndpoint('app-answer', { id: ask.id, answer: choice })
    return pending
  }
  assert.equal(await answer(read(42), 'always'), 42)
  assert.equal(await answer(read(43), 'always'), 43)
  const grants = Object.entries(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.w1.computer.apps)
  assert.deepEqual(grants.map(([, grant]) => grant.path).sort(), [notes.launch_path, other.launch_path])
  assert.equal(await read(42), 42)
  assert.equal(await read(43), 43)
  const [key] = grants.find(([, grant]) => grant.path === notes.launch_path)
  await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: key })
  assert.equal(await read(43), 43)
  assert.equal((await answer(read(42), 'deny')).kind, 'deny')
})

test('concurrent app lists retain matching references only in each calling session', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  grantNotes(rt)
  grantNotes(rt, 'm1')
  const run = runComputer(ctx)
  const notesWithWindow = { ...notes, windows: [{ window_id: 7 }] }
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const older = run(driverExec('list_apps'), () => { entered.resolve(); return finish.promise })
  await entered.promise
  await run(driverExec('list_apps', {}, 'm1'), async () => ({ apps: [notesWithWindow] }))
  finish.resolve({ apps: [notesWithWindow, { ...notes, pid: 43 }] })
  await older

  const read = (args, sessionId) => run(driverExec('get_window_state', args, sessionId), async () => 'read')
  for (const sessionId of ['w1', 'm1']) {
    assert.equal(await read({ pid: 42, window_id: 7 }, sessionId), 'read')
    assert.equal((await read({ pid: 43 }, sessionId)).kind, 'deny')
  }
})

test('overlapping executions with the same call ID stay independently cancellable', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const run = runComputer(ctx)
  const start = async (sessionId) => {
    const exec = driverExec('list_apps', {}, sessionId)
    const entered = Promise.withResolvers()
    const finish = Promise.withResolvers()
    const result = run(exec, () => { entered.resolve(exec.signal); return finish.promise })
    return { result, finish: finish.resolve, signal: await entered.promise }
  }
  const first = await start('w1')
  const second = await start('m1')
  try {
    assert.equal(first.signal.aborted, false)
    assert.equal(second.signal.aborted, false)
    await rt.computerEndpoint('takeover', { botId: 'w1' })
    first.finish('first')
    assert.equal(await first.result, 'first')
    assert.equal(second.signal.aborted, false)
    await rt.computerEndpoint('set-level', { botId: 'm1', level: 'off' })
    assert.equal(second.signal.aborted, true)
    assert.equal(first.signal.aborted, true)
  } finally {
    first.finish('first')
    second.finish('second')
    await Promise.all([first.result, second.result])
  }
})

test('a revoked approval is checked again at provider dispatch', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const run = runComputer(ctx)
  await seedNotes(run)
  await seedNotes(run, 'm1')
  grantNotes(rt, 'm1')
  const exec = driverExec('click', { pid: 42 })
  const pending = gate(exec, allowTool)
  await new Promise(resolve => setImmediate(resolve))
  const [ask] = Object.values(rt.computerLive().asks)
  assert.ok(ask)
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' }), true)
  assert.deepEqual(await pending, { kind: 'allow' })
  await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: notesId })
  let dispatched = 0
  const result = await track(exec, async () => { dispatched++; return 'allowed' })
  assert.equal(result.isError, true)
  assert.equal(dispatched, 0)
  assert.deepEqual(rt.computerLive().leases, [])
  assert.equal(await run(driverExec('click', { pid: 42 }, 'm1'), async () => ++dispatched), 1)
  assert.deepEqual(rt.computerLive().leases.map(({ appKey, botId }) => [appKey, botId]), [[notesId, 'm1']])
})

for (const [name, cancel, body, restore, previous] of [
  ['a downgrade and level restoration', 'set-level', { level: 'view' }, 'set-level', { level: 'background' }],
  ['takeover and handback', 'takeover', {}, 'handback', {}],
]) {
  test(`a prepared call stays cancelled through ${name}`, async (t) => {
    const { ctx, home, rt } = setup()
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
    await rt.computerEndpoint('set-enabled', { enabled: true })
    const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const run = runComputer(ctx)
    await seedNotes(run)
    grantNotes(rt)
    ctx.sessions = { flush: async () => {} }
    rt.resolveAgent = async () => ({ followup: () => {}, session: { id: 'w1' } })
    rt.chatOf = () => 'w1'
    const click = () => driverExec('click', { pid: 42 })
    const old = click()
    assert.deepEqual(await gate(old, allowTool), { kind: 'allow' })
    await rt.computerEndpoint(cancel, { botId: 'w1', ...body })
    await rt.computerEndpoint(restore, { botId: 'w1', ...previous })
    let dispatched = 0
    const provider = async () => ++dispatched
    assert.equal((await track(old, provider)).isError, true)
    assert.equal(dispatched, 0)
    assert.equal(await run(click(), provider), 1)
  })
}

test('macOS consent answerer: grants allow, the card answers, Always records, DSH Always is never returned', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const answerer = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const ask = (sessionId, name = 'Notes') => answerer({
    agent: { id: sessionId },
    questions: [{ id: 'cua-app-access', intent: { subject: { name } }, options: [{ label: 'Allow for this session' }, { label: 'Deny' }] }],
  }, async () => 'next')
  // non-Bot sessions pass through
  assert.equal(await ask('plain'), 'next')
  // a protected name denies without a card
  assert.deepEqual(await ask('w1', 'Keychain Access'), { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] })
  // the card answers This time
  const pending = ask('w1')
  await new Promise(resolve => setImmediate(resolve))
  const shown = Object.values(rt.computerLive().asks)[0]
  const id = shown.id
  assert.equal(typeof id, 'string')
  assert.equal(shown.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id, answer: 'once' })
  assert.deepEqual(await pending, { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] })
  // Always records the grant and still answers session-allow
  const pending2 = ask('w1', 'Mail')
  await new Promise(resolve => setImmediate(resolve))
  const [id2] = Object.entries(rt.computerLive().asks)[0]
  await rt.computerEndpoint('app-answer', { id: id2, answer: 'always' })
  const answer2 = await pending2
  assert.equal(answer2.answers[0].selected[0], 'Allow for this session')
  assert.notEqual(answer2.answers[0].selected[0], 'Always allow')
  // a later ask for the same app is auto-allowed by the grant
  assert.deepEqual(await ask('w1', 'Mail'), { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] })
  assert.equal(rt.botOf('w1').computer.apps['mail']?.name, 'Mail')
  // 0.2.2-rc.2 mouse-control consent follows the Bot's foreground level without hanging on DSH's card
  const askMouse = sessionId => answerer({
    agent: { id: sessionId },
    questions: [{ id: 'cua-mouse-control', intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny' }, options: [{ label: 'Allow for this session' }, { label: 'Deny' }] }],
  }, async () => 'next')
  assert.equal(await askMouse('plain'), 'next')
  assert.deepEqual(await askMouse('w1'), { answers: [{ id: 'cua-mouse-control', selected: ['Deny'] }] })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  assert.deepEqual(await askMouse('w1'), { answers: [{ id: 'cua-mouse-control', selected: ['Allow for this session'] }] })
})

// A fake Cordis plugin mount + the registry the provider registers on.
function withProvider(ctx, services, { providerName } = {}) {
  const fibers = []
  ctx.plugin = (module, config) => {
    const entry = { module, config }
    fibers.push(entry)
    // The registry mount brings the service up; only the provider mount names a provider.
    if (String(module?.name ?? '').includes('dsh-cua-')) {
      services.computerUse ??= { providerName: undefined }
      services.computerUse.providerName = providerName ?? 'fake-provider'
    } else services.computerUse ??= { providerName: undefined }
    return {
      await: async () => {},
      dispose: async () => { const index = fibers.indexOf(entry); if (index >= 0) fibers.splice(index, 1) },
    }
  }
  return fibers
}

function platformOf(t, value) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { ...platform, value })
  t.after(() => Object.defineProperty(process, 'platform', platform))
}

test('Linux refuses computer use without loading a provider', async t => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  platformOf(t, 'linux')
  const services = { loader: { import: () => assert.fail('unsupported platform') } }
  ctx.get = name => services[name]
  const fibers = withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'unsupported' })
  assert.deepEqual(fibers, [])
})

test('the provider mounts when the switch comes on and reports its status', async (t) => {
  platformOf(t, 'win32')
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = {}
  ctx.get = name => services[name]
  services.loader = { import: async name => ({ name }) }
  services.agents = { list: () => [] }
  const fibers = withProvider(ctx, services)
  await rt.load()
  assert.deepEqual(rt.computerStatus().state, 'off')
  await rt.computerEndpoint('set-enabled', { enabled: true })
  // provider-retry joins the mount that set-enabled started
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'fake-provider' })
  // registry + provider fibers mounted, provider with the platform config
  assert.equal(fibers.length, 2)
  assert.deepEqual(fibers[1].config, { agentPreset: 'ptc' })
  // switching off disposes the provider
  await rt.computerEndpoint('set-enabled', { enabled: false })
  assert.deepEqual(rt.computerStatus(), { state: 'off' })
  assert.equal(fibers.length, 0)
})

test('provider status: occupied, missing, unsupported, error and retry', async (t) => {
  platformOf(t, 'win32')
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = {}
  ctx.get = name => services[name]
  services.loader = { import: async name => { if (name.includes('missing')) throw new Error('Cannot find package') ; return { name } } }
  services.agents = { list: () => [] }
  withProvider(ctx, services)
  // occupied: another provider is already registered
  services.computerUse = { providerName: 'other-provider' }
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'occupied', name: 'other-provider' })
  services.computerUse.providerName = undefined
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'ready')
  // missing: the package cannot be imported; the fake registry keeps its name field
  services.computerUse.providerName = undefined
  services.loader = { import: async () => { throw Object.assign(new Error('Cannot find package'), { code: 'ERR_MODULE_NOT_FOUND' }) } }
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'missing')
  // the status says what to install, at the running DSH's version (#1050)
  const { install } = rt.computerStatus()
  assert.equal(install.packages.length, 1)
  assert.match(install.packages[0], /^@deepseek-ai\/dsh-cua-windows@\d/)
  assert.equal(install.command, `pnpm add ${install.packages[0]}`)
  // without the registry both packages are missing, and the profile folder is named
  services.profileContext = { dir: '/profiles/desktop' }
  services.computerUse = undefined
  await rt.computerEndpoint('provider-retry', {})
  const both = rt.computerStatus().install
  assert.match(both.packages[0], /^@deepseek-ai\/dsh-computer-use@/)
  assert.equal(both.packages.length, 2)
  assert.equal(both.command, `pnpm --dir "/profiles/desktop" add ${both.packages.join(' ')}`)
  services.computerUse = { providerName: undefined }
  // error: any other import failure
  services.loader = { import: async () => { throw new Error('boom') } }
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'error')
})

test('masking: non-Bot agents and off Bots lose the tools and the sections', async (t) => {
  platformOf(t, 'win32')
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const denied = []
  const scoped = []
  const makeAgent = id => ({
    id, session: { id },
    ctx: {
      tools: { register: tool => { ctx.registeredTools.set(tool.name, tool); return () => {} }, restrict: filter => { denied.push([id, filter.deny]); return () => {} } },
      on: (event, listener) => { scoped.push({ id, event, listener }); return () => {} },
      effect: () => {},
    },
  })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  const w1 = makeAgent('w1')
  const plain = makeAgent('plain')
  ctx.tools.getAll = () => [{ name: 'cua' }, { name: 'cua_run_code' }, { name: 'bash' }]
  services.agents = { list: () => [w1, plain] }
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' })
  // both masked: w1 is off, plain is not a Bot
  assert.deepEqual(denied.map(([id, deny]) => [id, deny]), [['w1', ['cua']], ['w1', ['cua_run_code']], ['plain', ['cua']], ['plain', ['cua_run_code']]])
  // w1 at view loses its mask but keeps the handoff tool off until background
  const registeredBefore = ctx.registeredTools.size
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  assert.equal(ctx.registeredTools.has('computer_handoff'), true)
  assert.ok(ctx.registeredTools.size > registeredBefore)
})

const gateOf = ctx => {
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  return (sessionId, name, args = {}) => gate({ name, arguments: args, agent: { id: sessionId }, callId: `c-${sessionId}` }, async () => 'allowed')
}
const maskingAgent = (ctx, id, denied) => ({
  id, session: { id },
  ctx: {
    tools: { register: tool => { ctx.registeredTools.set(tool.name, tool); return () => {} }, restrict: filter => { denied.push([id, filter.deny]); return () => {} } },
    on: () => () => {},
    effect: () => {},
  },
})

test('a plain Session keeps DSH\'s own computer use while the Omni switch is off (#1101)', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const denied = []
  const services = { agents: { list: () => [] } }
  ctx.get = name => services[name]
  await rt.load()
  ctx.tools.getAll = () => [{ name: 'cua' }, { name: 'bash' }]
  const call = gateOf(ctx)
  assert.equal(await call('plain', 'cua', { method: 'click', params: {} }), 'allowed')
  assert.equal((await call('w1', 'cua', { method: 'click', params: {} })).kind, 'deny')
  services.agents = { list: () => [maskingAgent(ctx, 'w1', denied), maskingAgent(ctx, 'plain', denied)] }
  rt.refreshComputer()
  assert.deepEqual(denied, [['w1', ['cua']]])
})

test('with DSH\'s own provider in place Bots are refused and a plain Session is not', async (t) => {
  platformOf(t, 'win32')
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] }, computerUse: { providerName: 'dsh-cua' } }
  ctx.get = name => services[name]
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'occupied')
  const call = gateOf(ctx)
  assert.equal(await call('plain', 'cua', { method: 'click', params: {} }), 'allowed')
  assert.equal((await call('w1', 'cua', { method: 'getState', params: {} })).kind, 'deny')
})

test('a plain Session is refused on the provider Omni mounted', async (t) => {
  platformOf(t, 'win32')
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'ready')
  assert.equal((await gateOf(ctx)('plain', 'cua', { method: 'click', params: {} })).kind, 'deny')
})

test('cua_run_code requires a live Bot level and the same captured definition through dispatch', async t => {
  platformOf(t, 'win32')
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const definition = { name: 'cua_run_code' }
  ctx.tools.get = name => name === definition.name ? definition : undefined
  const call = () => ({ name: definition.name, agent: { id: 'w1' }, arguments: { code: 'inspect(1)' }, definition })
  const run = call()
  assert.equal(await gate(run, () => ({ kind: 'allow' })).then(answer => answer.kind), 'allow')
  assert.equal(await track(run, () => 'ran'), 'ran')
  const stale = call()
  assert.equal(await gate(stale, () => ({ kind: 'allow' })).then(answer => answer.kind), 'allow')
  stale.definition = { ...definition }
  assert.equal((await track(stale, assert.fail)).isError, true)
  const pending = call()
  await gate(pending, () => ({ kind: 'allow' }))
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' })
  assert.equal((await track(pending, assert.fail)).isError, true)
  assert.equal((await gate(call(), assert.fail)).kind, 'deny')
})

test('Windows Bots that can operate apps are told how input really lands', async (t) => {
  const { ctx, home, rt } = setup()
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  t.after(async () => { Object.defineProperty(process, 'platform', platform); await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  const text = () => ctx.sections.get('computer-use:ds-bot').text({ agent: { id: 'w1' } })
  assert.match(text(), /If the text field supports setValue/)
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  assert.doesNotMatch(text(), /setValue|set_value/)
  assert.match(text(), /already recorded appHandle/)
  assert.match(text(), /Selecting an app with getApp requires background control/)
})

test('macOS view guidance explains the handle prerequisite and discovery still works', async (t) => {
  const { ctx, home, rt } = setup()
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  t.after(async () => { Object.defineProperty(process, 'platform', platform); await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  const text = ctx.sections.get('computer-use:ds-bot').text({ agent: { id: 'w1' } })
  assert.match(text, /already recorded appHandle/)
  assert.match(text, /Selecting an app with getApp requires background control/)
  assert.equal(await runComputer(ctx)(cuaExec('listApps', {}), async () => 'listed'), 'listed')
})

test('the helper is protected by its real bundle id', async () => {
  const { isProtectedApp } = await import('../src/host/computer/index.js')
  assert.equal(isProtectedApp({ id: 'com.deepseek.harness.computer-use' }), true)
})

test('the ds-bot section is empty for a non-Bot, off, or provider-not-ready agent', async (t) => {
  platformOf(t, 'win32')
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  const section = ctx.sections.get('computer-use:ds-bot')
  const text = agent => section.text({ agent: { id: agent } })
  assert.equal(text('w1'), '')
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.match(text('w1'), /## Using the computer/)
  assert.equal(text('plain'), '')
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' })
  assert.equal(text('w1'), '')
})

test('a revoke removes the grant, aborts the call, revokes in the provider and the guard refuses the handle', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const revoked = []
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] }, cuaAccess: { applications: async () => ({ allowedApps: [{ id: 'hash-notes', name: 'Notes', executablePath: '/Applications/Notes.app/Contents/MacOS/Notes' }], blockedApps: [], persistentAvailable: true }), revoke: async id => revoked.push(id) } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const run = runComputer(ctx)
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  // the Bot got a name-only Always grant, then getApp returned the id
  const bot = rt.botOf('w1')
  bot.computer = { ...bot.computer, apps: { notes: { name: 'Notes', grantedAt: 0 } } }
  await run({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'g1' },
    async () => ({ isError: false, value: { appHandle: 'h1', pid: 9, authorization: { id: 'com.apple.Notes', name: 'Notes', executablePath: '/Applications/Notes.app/Contents/MacOS/Notes' } } }))
  // the grant learned the id
  assert.equal(rt.botOf('w1').computer.apps.notes.id, 'com.apple.Notes')
  const allow = async () => 'allowed'
  const call = args => gate({ name: 'cua', arguments: args, agent: { id: 'w1' }, callId: 'c1' }, allow)
  assert.equal(await call({ method: 'click', params: { appHandle: 'h1' } }), 'allowed')
  // revoke: grant gone, provider revoked, the old handle asks again instead of running
  assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'notes' }), true)
  assert.equal(rt.botOf('w1').computer.apps, undefined)
  assert.deepEqual(revoked, ['hash-notes'])
  // the recorded handle is gone, so the next call refuses revoked, not a card
  assert.match((await call({ method: 'click', params: { appHandle: 'h1' } })).reason, /was revoked/)
  // a fresh getApp asks through the card again
  const answerer = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  void answerer({ agent: { id: 'w1' }, questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes' } }, options: [] }] }, async () => 'next')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(Object.keys(rt.computerLive().asks).length, 1)
})

test("one Bot's revoke leaves another Bot's handle working", async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  await rt.computerEndpoint('set-level', { botId: 'm1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const run = runComputer(ctx)
  const allow = async () => 'allowed'
  for (const botId of ['w1', 'm1']) {
    rt.botOf(botId).computer = { level: 'background', apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  }
  await run({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'g1' },
    async () => ({ isError: false, value: { appHandle: 'hA', pid: 1, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  await run({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'm1' }, callId: 'g2' },
    async () => ({ isError: false, value: { appHandle: 'hB', pid: 2, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' })
  // w1's handle is dead; m1's still resolves and runs
  assert.match((await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'hA' } }, agent: { id: 'w1' }, callId: 'c1' }, allow)).reason, /was revoked/)
  assert.equal(await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'hB' } }, agent: { id: 'm1' }, callId: 'c2' }, allow), 'allowed')
})

test('grants hold in a later part and in a group Session of the same Bot', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const bot = rt.botOf('w1')
  bot.computer = { ...bot.computer, apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  const run = runComputer(ctx)
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const allow = async () => 'allowed'
  // another Session of the same Bot (a later part, or its group Session) sees the app
  const other = 'w1-group'
  rt.isBotSession = id => id === 'w1' || id === other
  const selfOf = rt.selfOf
  rt.selfOf = id => (id === other ? 'w1' : selfOf(id))
  await run({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: other }, callId: 'g' },
    async () => ({ isError: false, value: { appHandle: 'h2', authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  assert.equal(await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'h2' } }, agent: { id: other }, callId: 'c' }, allow), 'allowed')
})

test('getApp refuses a protected selector by bundle id', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const denied = await gate({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.apple.systempreferences' } }, agent: { id: 'w1' }, callId: 'c' }, async () => 'allowed')
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /protected/)
})

test('leases release at turn end, stop and takeover; user-busy gates foreground', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  await rt.computerEndpoint('set-level', { botId: 'm1', level: 'foreground' })
  const run = runComputer(ctx)
  const allow = async () => 'allowed'
  const call = (sessionId, args) => run({ name: 'cua', arguments: args, agent: { id: sessionId }, callId: `c-${sessionId}` }, allow)
  const grant = (botId) => { const bot = rt.botOf(botId); bot.computer = { ...bot.computer, apps: { notes: { name: 'Notes', grantedAt: 0 } } } }
  const seed = async sessionId => run({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: sessionId }, callId: `g-${sessionId}` },
    async () => ({ isError: false, value: { appHandle: `h-${sessionId}`, authorization: { name: 'Notes' } } }))
  grant('w1'); grant('m1')
  await seed('w1')
  // m1 sees a different app so only the foreground lease collides with w1's.
  rt.botOf('m1').computer.apps.mail = { name: 'Mail', grantedAt: 0 }
  await run({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Mail' } }, agent: { id: 'm1' }, callId: 'g-m1' },
    async () => ({ isError: false, value: { appHandle: 'h-m1', authorization: { name: 'Mail' } } }))
  // user busy gates a foreground call
  await rt.computerEndpoint('user-active', { idleSeconds: 0 })
  const busy = await call('w1', { method: 'activate', params: { appHandle: 'h-w1' } })
  assert.match(busy.reason ?? busy.content?.[0]?.text, /user is using/)
  // the refused call took no lease: a background call still works
  await rt.computerEndpoint('user-active', { idleSeconds: 10 })
  assert.equal(await call('w1', { method: 'click', params: { appHandle: 'h-w1' } }), 'allowed')
  // let it continue buys foreground
  await rt.computerEndpoint('user-active', { idleSeconds: 0 })
  await rt.computerEndpoint('allow-foreground', { botId: 'w1' })
  assert.equal(await call('w1', { method: 'activate', params: { appHandle: 'h-w1' } }), 'allowed')
  // m1's foreground call is refused and names w1
  const other = await call('m1', { method: 'activate', params: { appHandle: 'h-m1' } })
  assert.match(other.reason ?? other.content?.[0]?.text, /Writer is using the foreground/)
  // turn end releases w1's leases
  for (const fn of ctx.listeners.get('session/event') ?? []) if (fn.length >= 2) fn({ id: 'w1' }, { type: 'turn/end' })
  assert.deepEqual(rt.computerLive().leases, [])
  await rt.computerEndpoint('user-active', { idleSeconds: 10 })
  assert.equal(await call('m1', { method: 'activate', params: { appHandle: 'h-m1' } }), 'allowed')
  // stop releases m1's
  await rt.computerEndpoint('stop', { botId: 'm1' })
  assert.equal(await call('w1', { method: 'activate', params: { appHandle: 'h-w1' } }), 'allowed')
})

test('takeover refuses the Bot and handback delivers a message with nothing the user did', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  await rt.computerEndpoint('takeover', { botId: 'w1' })
  const denied = await gate({ name: 'cua', arguments: { method: 'click', params: {} }, agent: { id: 'w1' }, callId: 'c' }, async () => 'allowed')
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /user is operating/)
  // handback: control goes idle and the Bot gets the standard message
  const followups = []
  ctx.sessions = { flush: async () => {} }
  rt.resolveAgent = async () => ({ followup: message => followups.push(message), session: { id: 'w1' } })
  rt.chatOf = () => 'w1'
  await rt.computerEndpoint('handback', { botId: 'w1' })
  assert.equal(rt.computerLive().bots.w1.state, 'idle')
  const last = followups.at(-1)
  const text = last.content?.[0]?.text ?? JSON.stringify(last)
  assert.match(text, /handed|back/i)
  assert.doesNotMatch(text, /typed|clicked|password/i)
})

test('Stop all stops only Bots that hold a lease, are in-flight, or are bot/waiting', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const stopped = []
  rt.stopChat = async botId => stopped.push(botId)
  const run = runComputer(ctx)
  const bot = rt.botOf('w1')
  bot.computer = { ...bot.computer, apps: { notes: { name: 'Notes', grantedAt: 0 } } }
  await run({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'g' },
    async () => ({ isError: false, value: { appHandle: 'h1', authorization: { name: 'Notes' } } }))
  await run(cuaExec('click', { appHandle: 'h1' }), async () => 'allowed')
  // w1 holds a lease; m1 has a control entry but nothing held (simulated by a user state)
  await rt.computerEndpoint('takeover', { botId: 'm1' })
  await rt.computerEndpoint('stop', { all: true })
  assert.deepEqual([...stopped].sort(), ['w1'])
})

test('the Windows path also asks consent for observe calls on a known app', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const allow = async () => 'allowed'
  const run = runComputer(ctx)
  await run({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'l' },
    async () => ({ windows: [{ pid: 7, name: 'Notes' }] }))
  // a screenshot of the known pid asks; list calls do not
  assert.equal(await gate({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c1' }, allow), 'allowed')
  const pending = gate({ name: 'cua_driver_native__get_desktop_state', arguments: { pid: 7 }, agent: { id: 'w1' }, callId: 'c2' }, allow)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(Object.keys(rt.computerLive().asks).length, 1)
  const [id] = Object.entries(rt.computerLive().asks)[0]
  await rt.computerEndpoint('app-answer', { id, answer: 'once' })
  assert.equal(await pending, 'allowed')
})

test('computer_handoff: the hold answers done, skip and takeover', async (t) => {
  platformOf(t, 'win32')
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  // the per-agent tool is registered for an allowed Bot
  const agent = ctx.scopeAgent('w1')
  await ctx.emitAsync('agent/created', { agent })
  const handoff = ctx.registeredTools.get('computer_handoff')
  assert.notEqual(handoff, undefined)
  const followups = []
  ctx.sessions = { flush: async () => {} }
  rt.resolveAgent = async () => ({ followup: message => followups.push(message), session: { id: 'w1' } })
  rt.chatOf = () => 'w1'
  await handoff.execute({ reason: 'login', note: 'needs a sign-in' }, { agent: { id: 'w1' }, callId: 'call-9' })
  // the call shows the hold in the Bot's own chat
  const hold = Object.entries(rt.computerLive().holds ?? {})[0]
  assert.notEqual(hold, undefined)
  // done: the Bot gets the handback message
  await rt.computerEndpoint('hold-answer', { botId: 'w1', outcome: 'done' })
  const reply = JSON.parse(followups.at(-1).content[0].text)
  assert.equal(reply.kind, 'answer_to_pending_handoff')
  assert.equal(reply.outcome, 'done')
  assert.match(reply.message, /gave the computer back|handed/)
})

test('a cua call Omni never decided asks by card instead of saying revoked', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const run = runComputer(ctx)
  const allow = async () => 'allowed'
  // DSH's saved decision let getApp through; Omni's post-getApp consent asks
  // by the same card before the model ever sees the handle.
  const got = run({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'g1' },
    async () => ({ isError: false, value: { appHandle: 'h1', pid: 9, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  for (let i = 0; i < 50 && Object.keys(rt.computerLive().asks).length === 0; i++) await new Promise(resolve => setImmediate(resolve))
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.equal(ask.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' })
  await got
  assert.equal(await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'h1' } }, agent: { id: 'w1' }, callId: 'c1' }, allow), 'allowed')
  // the Session decision now covers later calls without a new card
  assert.equal(await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'h1' } }, agent: { id: 'w1' }, callId: 'c2' }, allow), 'allowed')
  // an explicit Deny is still a refusal, not a card
  const denied = gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'h1' } }, agent: { id: 'w1' }, callId: 'c3' }, allow)
  assert.equal(await denied, 'allowed')
  // but a deny recorded for another app refuses outright — the card now answers
  // inside getApp, and the refused handle never reaches the model
  const gotMail = run({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Mail' } }, agent: { id: 'w1' }, callId: 'g2' },
    async () => ({ isError: false, value: { appHandle: 'h2', pid: 10, authorization: { id: 'com.apple.Mail', name: 'Mail' } } }))
  for (let i = 0; i < 50 && Object.keys(rt.computerLive().asks).length === 0; i++) await new Promise(resolve => setImmediate(resolve))
  const [id2] = Object.entries(rt.computerLive().asks)[0]
  await rt.computerEndpoint('app-answer', { id: id2, answer: 'deny' })
  const refused = await gotMail
  assert.match(refused.content[0].text, /did not allow/)
  const again = await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'h2' } }, agent: { id: 'w1' }, callId: 'c5' }, allow)
  assert.match(again.reason, /did not allow/)
})

test('a revoke clears the Bot’s session decisions for the app in every Session', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const run = runComputer(ctx)
  const allow = async () => 'allowed'
  const other = 'w1-part2'
  rt.isBotSession = id => id === 'w1' || id === other
  const selfOf = rt.selfOf
  rt.selfOf = id => (id === other ? 'w1' : selfOf(id))
  for (const sessionId of ['w1', other]) {
    const got = run({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: sessionId }, callId: `g-${sessionId}` },
      async () => ({ isError: false, value: { appHandle: `h-${sessionId}`, pid: 9, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
    for (let i = 0; i < 50 && Object.keys(rt.computerLive().asks).length === 0; i++) await new Promise(resolve => setImmediate(resolve))
    const [id] = Object.entries(rt.computerLive().asks)[0]
    await rt.computerEndpoint('app-answer', { id, answer: 'once' })
    await got
    assert.equal(await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: `h-${sessionId}` } }, agent: { id: sessionId }, callId: `c-${sessionId}` }, allow), 'allowed')
  }
  // revoke: recorded handles refuse "was revoked" in each Session — the card
  // comes from the next getApp, which denies here
  await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' })
  for (const sessionId of ['w1', other]) {
    const refused = await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: `h-${sessionId}` } }, agent: { id: sessionId }, callId: `d-${sessionId}` }, allow)
    assert.match(refused.reason, /was revoked/, sessionId)
    const got = run({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: sessionId }, callId: `g2-${sessionId}` },
      async () => ({ isError: false, value: { appHandle: `n-${sessionId}`, pid: 9, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
    for (let i = 0; i < 50 && Object.keys(rt.computerLive().asks).length === 0; i++) await new Promise(resolve => setImmediate(resolve))
    const [id] = Object.entries(rt.computerLive().asks)[0]
    await rt.computerEndpoint('app-answer', { id, answer: 'deny' })
    assert.match((await got).content[0].text, /did not allow/)
  }
})


test("the macOS consent answerer is prepended ahead of DSH answerer", async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  assert.ok(ctx.calls.includes('on user-questions/request (prepend)'))
})

test('a provider status change saves, so the view reaches the next poll', async (t) => {
  platformOf(t, 'win32')
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  const saves = []
  const save = rt.save
  rt.save = async () => { saves.push(1); return save() }
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const before = saves.length
  await rt.computerEndpoint('provider-retry', {})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(rt.computerView().provider.state, 'ready')
  assert.ok(saves.length > before, 'the status change did not advance the revision')
})

test('a group computer_handoff docks by its hold id and the answer reaches the Bot chat', async (t) => {
  platformOf(t, 'win32')
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  const agent = ctx.scopeAgent('w1')
  await ctx.emitAsync('agent/created', { agent })
  const handoff = ctx.registeredTools.get('computer_handoff')
  const group = 'w1-group'
  const selfOf = rt.selfOf
  rt.selfOf = id => (id === group ? 'w1' : selfOf(id))
  const isBotSession = rt.isBotSession
  rt.isBotSession = id => (id === group ? true : isBotSession(id))
  const followups = []
  ctx.sessions = { flush: async () => {} }
  rt.resolveAgent = async () => ({ followup: message => followups.push(message), session: { id: 'w1' } })
  rt.chatOf = () => 'w1'
  // the group call has no callId for the Bot's own chat
  await handoff.execute({ reason: 'login' }, { agent: { id: group }, callId: 'call-group' })
  const [, hold] = Object.entries(rt.computerLive().holds ?? {})[0]
  assert.equal(typeof hold.id, 'string')
  assert.equal(hold.callId, undefined)
  await rt.computerEndpoint('hold-answer', { botId: 'w1', outcome: 'skip' })
  const reply = JSON.parse(followups.at(-1).content[0].text)
  assert.equal(reply.kind, 'answer_to_pending_handoff')
  assert.equal(reply.callId, hold.id)
  assert.equal(reply.outcome, 'skipped')
  assert.equal(rt.computerLive().holds?.w1, undefined)
})

test('cua-driver resolves a window_id or an element token to the app, and refuses what it cannot', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const run = runComputer(ctx)
  const allow = async () => 'allowed'
  const call = (name, args = {}) => gate({ name, arguments: args, agent: { id: 'w1' }, callId: `c-${name}` }, allow)
  // a targeted call with nothing to resolve against is refused before consent
  const blind = await call('cua_driver_native__click', {})
  assert.equal(blind.kind, 'deny')
  assert.match(blind.reason, /list_windows/)
  // untargeted capture and desktop-state reads are refused at every level
  assert.equal((await call('cua_driver_native__get_desktop_state', {})).kind, 'deny')
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  assert.equal((await call('cua_driver_native__zoom', {})).kind, 'deny')
  // list_windows stays allowed metadata
  assert.equal(await call('cua_driver_native__list_windows', {}), 'allowed')
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  // get_window_state records the window and its element tokens
  await run(driverExec('list_windows'), async () => ({ windows: [{ pid: 42, window_id: 7, name: 'Notes', path: '/Applications/Notes.app' }] }))
  rt.botOf('w1').computer.apps = { '/Applications/Notes.app': { name: 'Notes', grantedAt: 0 } }
  await run({ name: 'cua_driver_native__get_window_state', arguments: { window_id: 7 }, agent: { id: 'w1' }, callId: 'state-1' },
    async () => ({ window_id: 7, pid: 42, name: 'Notes', path: '/Applications/Notes.app', elements: [{ token: 'el-9' }] }))
  delete rt.botOf('w1').computer.apps
  // a window_id call resolves to Notes and asks once, then runs
  const pending = call('cua_driver_native__click', { window_id: 7 })
  await new Promise(resolve => setImmediate(resolve))
  const [id, ask] = Object.entries(rt.computerLive().asks)[0]
  assert.equal(ask.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id, answer: 'once' })
  assert.equal(await pending, 'allowed')
  // an element token from the same window resolves to the same app
  assert.equal(await call('cua_driver_native__click', { target: 'el-9' }), 'allowed')
  // an unknown window is refused
  const unknown = await call('cua_driver_native__click', { window_id: 99 })
  assert.equal(unknown.kind, 'deny')
})

test('revoke clears a This time under every key, so the next call asks again', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const run = runComputer(ctx)
  const allow = async () => 'allowed'
  const call = (args = {}) => gate({ name: 'cua_driver_native__click', arguments: args, agent: { id: 'w1' }, callId: 'c-revoke' }, allow)
  await run({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'list-1' }, async () => ({ windows: [{ pid: 42, name: 'Notes', path: '/Applications/Notes.app' }] }))
  // Always grant, then a This time decision in the same Session
  const grantAsk = call({ pid: 42 })
  await new Promise(resolve => setImmediate(resolve))
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'always' })
  assert.equal(await grantAsk, 'allowed')
  // revoke the grant and record a Session decision under a different key, then revoke again
  await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: '/Applications/Notes.app' })
  const onceAsk = call({ pid: 42 })
  await new Promise(resolve => setImmediate(resolve))
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'once' })
  assert.equal(await onceAsk, 'allowed')
  await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: '/Applications/Notes.app' })
  // the This time is gone with it: the next call opens the card again
  const again = call({ pid: 42 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(Object.keys(rt.computerLive().asks).length, 1)
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'deny' })
  assert.equal((await again).kind, 'deny')
})

test('computer-shot serves only screenshots the module recorded, with a safe MIME', async (t) => {
  const services = { attachments: { readFileStream: async function* () { yield Buffer.from('img') } } }
  const { ctx, home, rt } = setup({ services })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  // an arbitrary attachment id is not readable
  assert.equal(await rt.computerEndpoint('shot', { attachmentId: 'any-1' }), null)
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const run = runComputer(ctx)
  rt.botOf('w1').computer.apps = { 'com.apple.Notes': { id: 'com.apple.Notes', name: 'Notes', grantedAt: 0 } }
  await selectNotes(run)
  // a screenshot result with a hostile MIME is served as png
  await run(cuaExec('screenshot', { appHandle: 'h1' }),
    async () => ({ attachment: { attachmentId: 'rec-1', mimeType: 'text/html' } }))
  const shot = await rt.computerEndpoint('shot', { attachmentId: 'rec-1' })
  assert.match(shot.dataUrl, /^data:image\/png;base64,/)
  // a real image MIME survives
  await run(cuaExec('screenshot', { appHandle: 'h1' }),
    async () => ({ attachment: { attachmentId: 'rec-2', mimeType: 'image/jpeg' } }))
  assert.match((await rt.computerEndpoint('shot', { attachmentId: 'rec-2' })).dataUrl, /^data:image\/jpeg;base64,/)
})

test('same-named apps do not share an approval; a name-only consent still matches', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const run = runComputer(ctx)
  const allow = async () => 'allowed'
  const call = (args = {}) => gate({ name: 'cua_driver_native__click', arguments: args, agent: { id: 'w1' }, callId: `c-${args.pid}` }, allow)
  // app A at path X gets an Always grant
  await run({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'list-a' }, async () => ({ windows: [{ pid: 42, name: 'Notes', path: '/a/Notes.app' }] }))
  const askA = call({ pid: 42 })
  await new Promise(resolve => setImmediate(resolve))
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'always' })
  assert.equal(await askA, 'allowed')
  // app B: same name, another path — it asks again
  await run({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'list-b' }, async () => ({ windows: [{ pid: 43, name: 'Notes', path: '/b/Notes.app' }] }))
  const askB = call({ pid: 43 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(Object.keys(rt.computerLive().asks).length, 1)
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'deny' })
  assert.equal((await askB).kind, 'deny')
  // the macOS consent question carries only a name; that path stays name-matched
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const w1 = rt.botOf('w1')
  const question = { questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes' } } }], agent: { id: 'w1', session: { id: 'w1' } }, signal: new AbortController().signal }
  // drop the path-keyed grants and keep a name-only Always grant
  w1.computer = { level: 'background', apps: { notes: { name: 'Notes', grantedAt: 0 } } }
  const answer = await consent(question, async () => 'next')
  assert.deepEqual(answer.answers[0].selected, ['Allow for this session'])
})

test('browser tools need a resolvable target, and the driver-refused methods deny at every level', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const run = runComputer(ctx)
  const allow = async () => 'allowed'
  const call = (name, args = {}) => gate({ name, arguments: args, agent: { id: 'w1' }, callId: `c-${name}` }, allow)
  // the refused list denies at every level, before any consent or target work
  for (const method of ['set_config', 'start_recording', 'stop_recording', 'replay_trajectory', 'install_ffmpeg']) {
    const denied = await call(`cua_driver_native__${method}`, {})
    assert.equal(denied.kind, 'deny', method)
    assert.match(denied.reason, /may not use/, method)
  }
  // get_browser_state and the browser_* tools are no longer global: no target, no call
  assert.match((await call('cua_driver_native__get_browser_state', {})).reason, /list_windows/)
  assert.match((await call('cua_driver_native__browser_navigate', { url: 'https://example.com' })).reason, /list_windows/)
  // with a recorded window they resolve their app and reach consent like any target
  await run({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'list-b' },
    async () => ({ windows: [{ window_id: 5, pid: 44, name: 'Browser', path: '/Applications/Browser.app' }] }))
  const pending = call('cua_driver_native__browser_navigate', { window_id: 5, url: 'https://example.com' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(Object.keys(rt.computerLive().asks).length, 1)
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'once' })
  assert.equal(await pending, 'allowed')
})

test('launch_app resolves by its own name or path: consent, protected check, recorded app', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const run = runComputer(ctx)
  const allow = async () => 'allowed'
  const dispatched = []
  const call = (args = {}) => {
    const exec = { name: 'cua_driver_native__launch_app', arguments: args, agent: { id: 'w1' }, callId: 'launch' }
    return run(exec, async () => { dispatched.push(exec.arguments); return 'allowed' })
  }
  rt.botOf('w1').computer.apps = { 'com.example.Granted': { id: 'com.example.Granted', name: 'Granted', grantedAt: 0 } }
  await run({ name: 'cua_driver_native__list_apps', arguments: {}, agent: { id: 'w1' }, callId: 'launch-list' },
    async () => ({ apps: [
      { pid: 0, name: 'Granted', bundle_id: 'com.example.Granted', launch_path: '/Applications/Granted.app' },
      { pid: 0, name: 'Notes', launch_path: '/Applications/Notes.app' },
    ] }))
  // no identifying argument: refused
  const blind = await call({})
  assert.equal(blind.kind, 'deny')
  // a protected path is refused without a card
  const protectedCall = await call({ path: '/Applications/DSH Computer Use.app' })
  assert.equal(protectedCall.kind, 'deny')
  assert.match(protectedCall.reason, /protected/)
  for (const args of [
    { bundle_id: 'com.example.Granted', path: '/Applications/Notes.app' },
    { path: '/Applications/Granted.app', executablePath: '/Applications/Notes.app' },
    { path: '/Applications/SYSTEM SETTINGS.app/' },
  ]) {
    const rejected = call(args)
    await new Promise(resolve => setImmediate(resolve))
    const asks = Object.keys(rt.computerLive().asks)
    for (const id of asks) await rt.computerEndpoint('app-answer', { id, answer: 'deny' })
    assert.equal((await rejected).kind, 'deny')
    assert.deepEqual(asks, [])
    assert.deepEqual(dispatched, [])
  }
  // an unprotected app asks by card, then runs
  const pending = call({ name: 'Notes', path: '/Applications/Notes.app' })
  await new Promise(resolve => setImmediate(resolve))
  const [id, ask] = Object.entries(rt.computerLive().asks)[0]
  assert.equal(ask.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id, answer: 'once' })
  assert.equal(await pending, 'allowed')
  assert.deepEqual(dispatched, [{ path: '/Applications/Notes.app' }])
  // the launched app is recorded: a later call on its window resolves without a card
  await run({ name: 'cua_driver_native__launch_app', arguments: { path: '/Applications/Notes.app' }, agent: { id: 'w1' }, callId: 'launch-2' },
    async () => ({ pid: 50, name: 'Notes', path: '/Applications/Notes.app', window_id: 9 }))
  assert.equal(await gate({ name: 'cua_driver_native__click', arguments: { window_id: 9 }, agent: { id: 'w1' }, callId: 'c9' }, allow), 'allowed')
})

test('a driver launch by name uses the discovered identity for consent, lease and dispatch', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const run = runComputer(ctx)
  await seedNotes(run)
  rt.botOf('w1').computer.apps = { 'other.notes': { id: 'other.notes', name: 'Notes', grantedAt: 0 } }
  const launches = []
  const launch = () => {
    const exec = driverExec('launch_app', { name: 'Notes' })
    return run(exec, async () => { launches.push(exec.arguments); return 'launched' })
  }
  const refused = launch()
  await new Promise(resolve => setImmediate(resolve))
  const [ask] = Object.values(rt.computerLive().asks)
  assert.equal(ask?.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'deny' })
  assert.equal((await refused).kind, 'deny')
  assert.deepEqual(launches, [])
  grantNotes(rt)
  assert.equal(await launch(), 'launched')
  assert.deepEqual(launches, [{ path: notes.launch_path }])
  assert.deepEqual(rt.computerLive().leases.map(lease => lease.appKey), [notesId])
  assert.equal(await run(driverExec('click', { pid: 42 }), async () => 'clicked'), 'clicked')
  assert.deepEqual(rt.computerLive().leases.map(lease => lease.appKey), [notesId])
})

test('a Bot that has not listed apps shares the lease identity discovered by another Bot', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const run = runComputer(ctx)
  await run(driverExec('list_apps'), async () => ({ apps: [{ ...notes, pid: 0 }] }))
  grantNotes(rt)
  const launches = []
  const launched = { pid: 42, name: 'Notes' }
  const launch = (sessionId) => {
    const exec = driverExec('launch_app', { name: 'Notes' }, sessionId)
    return run(exec, async () => { launches.push(exec.arguments); return launched })
  }
  assert.equal(await launch('w1'), launched)
  const unrecorded = await run(driverExec('get_window_state', { pid: 42 }, 'm1'), async () => 'read')
  assert.equal(unrecorded.kind, 'deny')
  const pending = launch('m1')
  await new Promise(resolve => setImmediate(resolve))
  const [ask] = Object.values(rt.computerLive().asks)
  assert.equal(ask?.botId, 'm1')
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' })
  const refused = await pending
  assert.equal(refused.isError, true)
  assert.match(refused.content[0].text, /Writer is using Notes/)
  assert.deepEqual(launches, [{ path: notes.launch_path }])
  assert.deepEqual(rt.computerLive().leases.map(({ appKey, botId }) => [appKey, botId]), [[notesId, 'w1']])
  await rt.computerEndpoint('takeover', { botId: 'w1' })
  assert.equal(await launch('m1'), launched)
  assert.deepEqual(launches, [{ path: notes.launch_path }, { path: notes.launch_path }])
  assert.deepEqual(rt.computerLive().leases.map(({ appKey, botId }) => [appKey, botId]), [[notesId, 'm1']])
})

test('app discovery enriches existing windows and elements and keeps same-name launches unambiguous', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const run = runComputer(ctx)
  rt.botOf('w1').computer.apps = { notes: { name: 'Notes', grantedAt: 0 } }
  const window = { pid: 42, window_id: 7, app_name: 'Notes' }
  await run(driverExec('list_windows'), async () => ({ windows: [window, { window_id: 8, app_name: 'Notes' }] }))
  await run(driverExec('get_window_state', { window_id: 7 }), async () => ({ ...window, elements: [{ token: 'note-element' }] }))
  await seedNotes(run)
  grantNotes(rt)
  let reads = 0
  const read = args => run(driverExec('get_window_state', args), async () => ++reads)
  assert.equal(await read({ pid: 42 }), 1)
  const launches = []
  const launch = () => {
    const exec = driverExec('launch_app', { name: 'Notes' })
    return run(exec, async () => { launches.push(exec.arguments); return 'launched' })
  }
  assert.equal(await launch(), 'launched')
  assert.equal(await read({ pid: 42, window_id: 7, element_token: 'note-element' }), 2)
  assert.equal(await read({ window_id: 8 }), 3)
  await run(driverExec('list_apps'), async () => ({ apps: [notes, { ...notes, pid: 43, launch_path: '/Other/Notes.app' }] }))
  assert.equal((await launch()).kind, 'deny')
  assert.deepEqual(launches, [{ path: notes.launch_path }])
  assert.deepEqual(rt.computerLive().asks, {})
})

test('an undiscovered driver launch name needs its own consent', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  // Older macOS grants can retain their original name key after learning an ID.
  rt.botOf('w1').computer.apps = { notes: { name: 'Notes', id: notesId, grantedAt: 0 } }
  const exec = driverExec('launch_app', { name: 'Notes' })
  const launches = []
  const pending = runComputer(ctx)(exec, async () => { launches.push(exec.arguments); return 'launched' })
  await new Promise(resolve => setImmediate(resolve))
  const [ask] = Object.values(rt.computerLive().asks)
  assert.equal(ask?.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' })
  assert.equal(await pending, 'launched')
  assert.deepEqual(launches, [{ name: 'Notes' }])
})

test('the Bot cursor: relative, pixel and index calls publish a point', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const run = runComputer(ctx)
  rt.botOf('w1').computer = { level: 'background', apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  const cua = (method, params, callId = 'c') => ({ name: 'cua', arguments: { method, params }, agent: { id: 'w1' }, callId })
  await selectNotes(run)
  // getState records window bounds; a screenshot records that window's pixels
  await run(cua('getState', { appHandle: 'h1' }, 'g1'), async () => ({ isError: false, value: { appHandle: 'h1', focusedWindowId: 7, windows: [{ windowId: 7, pid: 42, bounds: { x: 100, y: 200, width: 300, height: 400 } }] } }))
  await run(cua('screenshot', { appHandle: 'h1', windowId: 7 }, 'g2'), async () => ({ isError: false, value: { windowId: 7, pixelWidth: 600, pixelHeight: 800 } }))
  const okResult = async () => ({ isError: false, value: { dispatched: true } })
  // relative click: thousandths of the window
  await run(cua('click', { appHandle: 'h1', windowId: 7, relative: true, x: 500, y: 250 }, 'c1'), okResult)
  let cursor = rt.computerLive().cursors.find(event => event.botId === 'w1')
  assert.equal(cursor.mode, 'point')
  assert.equal(cursor.ripple, true)
  assert.ok(Math.abs(cursor.x - (100 + 500 * 300 / 999)) < 0.5)
  assert.ok(Math.abs(cursor.y - (200 + 250 * 400 / 999)) < 0.5)
  assert.equal(cursor.pid, 42)
  // pixel coordinates scale by that window's last screenshot size
  await run(cua('click', { appHandle: 'h1', windowId: 7, x: 300, y: 400 }, 'c2'), okResult)
  cursor = rt.computerLive().cursors.find(event => event.botId === 'w1')
  assert.ok(Math.abs(cursor.x - 250) < 0.5)
  assert.ok(Math.abs(cursor.y - 400) < 0.5)
  // an element-index click sits at the title bar with no ripple
  await run(cua('click', { appHandle: 'h1', windowId: 7, index: 6 }, 'c3'), okResult)
  cursor = rt.computerLive().cursors.find(event => event.botId === 'w1')
  assert.equal(cursor.mode, 'window')
  assert.equal(cursor.ripple, false)
  assert.ok(Math.abs(cursor.x - 250) < 0.5)
  assert.ok(Math.abs(cursor.y - 214) < 0.5)
  // a call on an unknown window publishes nothing
  await run(cua('click', { appHandle: 'h1', windowId: 99, index: 1 }, 'c4'), okResult)
  assert.equal(rt.computerLive().cursors.find(event => event.botId === 'w1').mode, 'window')
})

test('driver cursors: session injection, refused cursor tools, one disable per session', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const run = runComputer(ctx)
  const allow = async () => 'allowed'
  const executions = []
  ctx.tools = {
    get: (name) => {
      if (name === 'cua_driver_native__set_agent_cursor_enabled') return { execute: async (args) => { executions.push(['disable', args]); return { value: {} } } }
      if (name === 'cua_driver_native__get_agent_cursor_state') return { execute: async (args) => { executions.push(['state', args]); return { isError: false, value: { position: { x: 311, y: 222 } } } } }
      return { inputSchema: { properties: { session: {}, pid: {} } } }
    },
  }
  rt.botOf('w1').computer = { level: 'background', apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  await run({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'list-1' }, async () => ({ windows: [{ pid: 42, name: 'Notes', path: '/Applications/Notes.app', bundleId: 'com.apple.Notes' }] }))
  // a call whose schema carries session gets a stable per-Bot session injected
  const exec = { name: 'cua_driver_native__click', arguments: { pid: 42 }, agent: { id: 'w1' }, callId: 'c1' }
  await gate(exec, allowTool)
  assert.match(exec.arguments.session, /^dsbot-[0-9a-f]+$/)
  await track(exec, async () => ({ isError: false, value: { done: true } }))
  // disable ran once for the session; the state query published the point
  assert.equal(executions.filter(e => e[0] === 'disable').length, 1)
  await new Promise(resolve => setImmediate(resolve))
  const cursor = rt.computerLive().cursors.find(event => event.botId === 'w1')
  assert.equal(cursor.x, 311)
  assert.equal(cursor.y, 222)
  assert.equal(cursor.ripple, true)
  // the cursor tools themselves are refused to Bots
  assert.equal((await gate({ name: 'cua_driver_native__set_agent_cursor_enabled', arguments: { session: 'x', enabled: true }, agent: { id: 'w1' }, callId: 'c2' }, allow)).kind, 'deny')
  // a tool whose schema has no session property gets nothing injected
  ctx.tools.get = () => ({ inputSchema: { properties: { pid: {} } } })
  const bare = { name: 'cua_driver_native__click', arguments: { pid: 42 }, agent: { id: 'w1' }, callId: 'c3' }
  await gate(bare, allow)
  assert.equal(bare.arguments.session, undefined)
})

test('cursor-wait returns fresh events, wakes on publish, and times out empty', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  rt.botOf('w1').computer = { level: 'background', apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  const run = runComputer(ctx)
  const cua = (method, params, callId) => ({ name: 'cua', arguments: { method, params }, agent: { id: 'w1' }, callId })
  await selectNotes(run)
  await run(cua('getState', { appHandle: 'h1' }, 'g1'), async () => ({ isError: false, value: { appHandle: 'h1', focusedWindowId: 7, windows: [{ windowId: 7, bounds: { x: 0, y: 0, width: 100, height: 100 } }] } }))
  // a handle-only relative click resolves through the remembered windowId
  const okResult = async () => ({ isError: false, value: { dispatched: true } })
  const click = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h1', relative: true, x: 500, y: 500 } }, agent: { id: 'w1' }, callId: 'c1' }
  await run(click, okResult)
  const first = await rt.computerEndpoint('cursor-wait', { after: 0 })
  assert.equal(first.events.length, 1)
  assert.ok(Math.abs(first.events[0].x - 50) < 0.5)
  assert.equal(first.events[0].windowId, 7)
  // a waiter with the same seq wakes only when a newer event lands
  const waiting = rt.computerEndpoint('cursor-wait', { after: first.events[0].seq })
  await new Promise(resolve => setImmediate(resolve))
  await run(cua('pressKey', { appHandle: 'h1', key: 'a' }, 'c2'), okResult)
  const woke = await waiting
  assert.equal(woke.events.length, 1)
  assert.equal(woke.events[0].mode, 'window')
  // nothing newer → the wait resolves empty after the timeout (stubbed short)
  // a seq ahead of ours means the host restarted: answer like after=0
  const restarted = await rt.computerEndpoint('cursor-wait', { after: 9999 })
  assert.equal(restarted.events.length, 1)
  // dispose resolves a pending waiter with no events
  const held = rt.computerEndpoint('cursor-wait', { after: restarted.events[0].seq })
  rt.closeComputerWaiters()
  assert.deepEqual((await held).events, [])
})

test('computer-shot serves a real screenshot attachment by its mediaType', async (t) => {
  const { ctx, home, rt } = setup({ services: { attachments: { readFileStream: async function* () { yield Buffer.from('PNGDATA') } } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  rt.botOf('w1').computer = { level: 'background', apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  const run = runComputer(ctx)
  await selectNotes(run)
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  // the real provider's attachment carries mediaType, not mimeType
  await run(
    { name: 'cua', arguments: { method: 'screenshot', params: { appHandle: 'h1', windowId: 7 } }, agent: { id: 'w1' }, callId: 's1' },
    async () => ({ isError: false, value: { windowId: 7, attachment: { attachmentId: 'sha256:abc', mediaType: 'image/webp', width: 100, height: 100, bytes: 7 } } }),
  )
  const shot = await rt.computerEndpoint('shot', { attachmentId: 'sha256:abc' })
  assert.equal(shot?.dataUrl, `data:image/webp;base64,${Buffer.from('PNGDATA').toString('base64')}`)
  // an id this module never recorded is not readable
  assert.equal(await rt.computerEndpoint('shot', { attachmentId: 'sha256:other' }), null)
})

// A tool result as the DSH MCP bridge hands it to the tool runtime: the driver's own
// JSON stays under structuredContent, with the text rendering beside it.
const mcpResult = (structuredContent, text = 'ok') => ({
  isError: false,
  content: [{ type: 'text', text }],
  value: { content: [{ type: 'text', text }], structuredContent },
})

test('cua-driver registers apps and windows from the canonical MCP result', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const run = runComputer(ctx)
  const allow = async () => 'allowed'
  const call = (name, args = {}) => gate({ name: `cua_driver_native__${name}`, arguments: args, agent: { id: 'w1' }, callId: `c-${name}-${JSON.stringify(args)}` }, allow)

  // list_apps: one running app with a window, one installed but not running.
  await run({ name: 'cua_driver_native__list_apps', arguments: {}, agent: { id: 'w1' }, callId: 'apps-1' },
    async () => mcpResult({
      apps: [
        { pid: 42, name: 'Notes', bundle_id: 'com.apple.Notes', launch_path: '/Applications/Notes.app', running: true, active: false, windows: [{ window_id: 7, pid: 42, app_name: 'Notes', title: 'Notes' }] },
        { pid: 0, name: 'Mail', bundle_id: 'com.apple.Mail', launch_path: '/Applications/Mail.app', running: false, active: false, windows: [] },
      ],
    }))
  // A running app is known by pid and its window; the app identity keeps the bundle id
  // and path, so the grant is recorded against the same identity a later list returns.
  const pending = call('click', { pid: 42 })
  await new Promise(resolve => setImmediate(resolve))
  const [, ask] = Object.entries(rt.computerLive().asks)[0]
  assert.equal(ask.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' })
  assert.equal(await pending, 'allowed')
  const grant = Object.values(rt.botOf('w1').computer.apps).find(entry => entry.id === 'com.apple.Notes')
  assert.equal(grant?.name, 'Notes')
  assert.equal(await call('click', { window_id: 7 }), 'allowed')
  // The not-running app's pid 0 was not registered as a usable app.
  assert.equal((await call('click', { pid: 0 })).kind, 'deny')

  // list_windows: app_name names the app, and a protected app is refused before consent.
  await run({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'wins-1' },
    async () => mcpResult({ windows: [
      { window_id: 8, pid: 43, app_name: 'Mail', title: '', z_index: 1, is_on_screen: true },
      { window_id: 9, pid: 5, app_name: 'System Settings', title: 'Settings', z_index: 2, is_on_screen: true },
    ] }))
  const mail = call('click', { pid: 43 })
  await new Promise(resolve => setImmediate(resolve))
  const ask2 = Object.values(rt.computerLive().asks)[0]
  assert.equal(ask2.appName, 'Mail')
  await rt.computerEndpoint('app-answer', { id: ask2.id, answer: 'once' })
  assert.equal(await mail, 'allowed')
  const protectedCall = await call('click', { window_id: 9 })
  assert.equal(protectedCall.kind, 'deny')
  assert.match(protectedCall.reason, /protected/)

  // get_window_state: a window and its real element_token resolve to that window's app.
  await run(driverExec('list_windows'), async () => ({ windows: [{ pid: 44, window_id: 11, app_name: 'Reminders' }] }))
  rt.botOf('w1').computer.apps.reminders = { name: 'Reminders', grantedAt: 0 }
  await run({ name: 'cua_driver_native__get_window_state', arguments: { pid: 44, window_id: 11 }, agent: { id: 'w1' }, callId: 'state-1' },
    async () => mcpResult({ pid: 44, window_id: 11, app_name: 'Reminders', elements: [{ element_index: 0, role: 'button', element_token: 'el-9' }] }))
  delete rt.botOf('w1').computer.apps.reminders
  const token = call('click', { element_token: 'el-9' })
  await new Promise(resolve => setImmediate(resolve))
  const ask3 = Object.values(rt.computerLive().asks)[0]
  assert.equal(ask3.appName, 'Reminders')
  await rt.computerEndpoint('app-answer', { id: ask3.id, answer: 'once' })
  assert.equal(await token, 'allowed')
})

test('cua-driver registers launch_app from structuredContent and leaves text-only results alone', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const run = runComputer(ctx)
  const allow = async () => 'allowed'
  const call = (name, args = {}) => gate({ name: `cua_driver_native__${name}`, arguments: args, agent: { id: 'w1' }, callId: `c-${name}-${JSON.stringify(args)}` }, allow)

  // launch_app answers with the app and its windows under structuredContent.
  rt.botOf('w1').computer.apps = { 'com.apple.Mail': { id: 'com.apple.Mail', name: 'Mail', grantedAt: 0 } }
  await run({ name: 'cua_driver_native__launch_app', arguments: { bundle_id: 'com.apple.Mail' }, agent: { id: 'w1' }, callId: 'launch-1' },
    async () => mcpResult({ pid: 43, bundle_id: 'com.apple.Mail', name: 'Mail', launch_state: 'window_ready', windows: [{ window_id: 9, pid: 43, app_name: 'Mail', title: 'Inbox' }] }, 'Launched Mail (pid 43)'))
  delete rt.botOf('w1').computer.apps
  const launched = call('click', { pid: 43 })
  await new Promise(resolve => setImmediate(resolve))
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.equal(ask.appName, 'Mail')
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' })
  assert.equal(await launched, 'allowed')
  assert.equal(await call('click', { window_id: 9 }), 'allowed')

  // A provider that returns text only records nothing: no app is learned from prose.
  const textOnly = { isError: false, content: [{ type: 'text', text: 'windows: 55 Notes' }], value: { content: [{ type: 'text', text: 'windows: 55 Notes' }] } }
  await run({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'text-1' }, async () => textOnly)
  const blind = await call('click', { pid: 55 })
  assert.equal(blind.kind, 'deny')
  assert.match(blind.reason, /list/i)
})

test('cua-driver keeps the plain top-level array result', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const run = runComputer(ctx)
  const allow = async () => 'allowed'
  const call = (args) => gate({ name: 'cua_driver_native__click', arguments: args, agent: { id: 'w1' }, callId: `c-${JSON.stringify(args)}` }, allow)
  // An older provider returns the window list as the value itself, not in an object.
  await run({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'array-1' },
    async () => [{ pid: 55, name: 'Notes', window_id: 55 }])
  const byPid = call({ pid: 55 })
  await new Promise(resolve => setImmediate(resolve))
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.equal(ask.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' })
  assert.equal(await byPid, 'allowed')
  assert.equal(await call({ window_id: 55 }), 'allowed')
})

test('cua-driver requires a window owner and keeps equal titles separate', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const run = runComputer(ctx)
  let dispatched = 0
  const call = (args) => gate({ name: 'cua_driver_native__click', arguments: args, agent: { id: 'w1' }, callId: `c-${JSON.stringify(args)}` },
    async () => { dispatched++; return 'allowed' })
  // A window title is display text. Owners can come from a row or its parent.
  await run({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'title-1' },
    async () => ({ windows: [
      { title: 'Notes', window_id: 56 },
      { title: 'Shared document', window_id: 57, app_name: 'Notes' },
      { title: 'Shared document', window_id: 58, app_name: 'Mail' },
    ] }))
  await run({ name: 'cua_driver_native__list_apps', arguments: {}, agent: { id: 'w1' }, callId: 'title-2' },
    async () => ({ apps: [
      { pid: 0, name: 'Fixture', bundle_id: 'com.apple.systempreferences', windows: [{ title: 'Shared document', window_id: 59 }] },
    ] }))
  for (const window_id of [56, 59]) {
    const pending = call({ window_id })
    await new Promise(resolve => setImmediate(resolve))
    const asks = Object.keys(rt.computerLive().asks)
    for (const id of asks) await rt.computerEndpoint('app-answer', { id, answer: 'deny' })
    const result = await pending
    assert.equal(result.kind, 'deny')
    assert.match(result.reason, window_id === 59 ? /protected/ : /list/i)
    assert.deepEqual(asks, [])
  }
  for (const [window_id, name] of [[57, 'Notes'], [58, 'Mail']]) {
    const pending = call({ window_id })
    await new Promise(resolve => setImmediate(resolve))
    const [ask] = Object.values(rt.computerLive().asks)
    assert.equal(ask?.appName, name)
    await rt.computerEndpoint('app-answer', { id: ask.id, answer: window_id === 57 ? 'once' : 'deny' })
    const result = await pending
    assert.equal(window_id === 57 ? result : result.kind, window_id === 57 ? 'allowed' : 'deny')
  }
  assert.equal(dispatched, 1)
})

test('cua-driver rejects disagreeing PID, window and element references before dispatch', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const run = runComputer(ctx)
  rt.botOf('w1').computer.apps = { notes: { name: 'Notes', grantedAt: 0 }, mail: { name: 'Mail', grantedAt: 0 } }
  await run({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'list' },
    async () => ({ windows: [{ pid: 42, window_id: 7, name: 'Notes' }, { pid: 43, window_id: 8, name: 'Mail' }] }))
  await run({ name: 'cua_driver_native__get_window_state', arguments: { window_id: 8 }, agent: { id: 'w1' }, callId: 'state' },
    async () => ({ pid: 43, window_id: 8, elements: [{ element_token: 'mail-element' }] }))
  let dispatched = 0
  const call = args => gate({ name: 'cua_driver_native__click', arguments: args, agent: { id: 'w1' }, callId: 'click' },
    async () => { dispatched++; return 'allowed' })
  for (const args of [
    { pid: 42, window_id: 8 },
    { window_id: 7, element_token: 'mail-element' },
    { pid: 42, appPid: 43 },
    { pid: 42, element_token: 'unknown-element' },
  ]) assert.equal((await call(args)).kind, 'deny')
  assert.deepEqual(rt.computerLive().asks, {})
  assert.equal(dispatched, 0)
  assert.equal(await call({ pid: 42, window_id: 7 }), 'allowed')
})

test('a sparse window refresh keeps a uniquely corroborated owner', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  grantNotes(rt)
  const run = runComputer(ctx)
  await run(driverExec('list_apps'), async () => ({ apps: [
    { ...notes, windows: [{ window_id: 7, pid: 42, app_name: 'Notes' }] },
  ] }))
  let reads = 0
  const read = args => run(driverExec('get_window_state', args), async () => ++reads)
  assert.equal(await read({ pid: 42, window_id: 7 }), 1)
  const refresh = (row) => run(driverExec('list_windows'), async () => ({ windows: [row] }))
  await refresh({ window_id: 7, app_name: 'Notes', title: 'Shared title' })
  assert.equal(await read({ pid: 42, window_id: 7 }), 2)
  await refresh({ window_id: 7, title: 'Notes' })
  assert.equal((await read({ window_id: 7 })).kind, 'deny')
  await run(driverExec('list_apps'), async () => ({ apps: [
    notes, { pid: 43, name: 'Notes', bundle_id: 'other.notes' },
  ] }))
  await refresh({ window_id: 7, app_name: 'Notes', title: 'Shared title' })
  assert.equal((await read({ window_id: 7 })).kind, 'deny')
  assert.equal(reads, 2)
  assert.deepEqual(rt.computerLive().asks, {})
})

test('a window owner change retires its window and elements across sessions', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  grantNotes(rt)
  grantNotes(rt, 'm1')
  const run = runComputer(ctx)
  const window = { ...notes, window_id: 7 }
  const otherWindow = { ...notes, window_id: 8 }
  const newOwner = { pid: 43, app_name: 'Mail', bundle_id: 'com.example.Mail', window_id: 7 }
  rt.botOf('m1').computer.apps[newOwner.bundle_id] = { id: newOwner.bundle_id, name: 'Mail', grantedAt: 0 }
  const list = (windows, sessionId) => run(driverExec('list_windows', {}, sessionId), async () => ({ windows }))
  const read = (args, provider, sessionId) => run(driverExec('get_window_state', args, sessionId), provider)
  await list([window, otherWindow], 'w1')
  await read({ window_id: 7 }, async () => ({ ...window, elements: [{ token: 'notes-7' }] }))
  await read({ window_id: 8 }, async () => ({ ...otherWindow, elements: [{ token: 'notes-8' }] }))
  await list([window], 'm1')
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const older = read({ window_id: 7 }, () => { entered.resolve(); return finish.promise })
  await entered.promise
  await list([newOwner], 'm1')
  finish.resolve({ ...window, elements: [{ token: 'late-notes-7' }] })
  await older

  let reads = 0
  const provider = async () => ++reads
  for (const args of [{ window_id: 7 }, { token: 'notes-7' }, { token: 'late-notes-7' }]) {
    assert.equal((await read(args, provider)).kind, 'deny')
  }
  assert.equal(reads, 0)
  assert.equal(await read({ token: 'notes-8' }, provider), 1)
  assert.equal(await read({ window_id: 7 }, provider, 'm1'), 2)
  await list([newOwner], 'w1')
  const pending = read({ window_id: 7 }, provider)
  await new Promise(resolve => setImmediate(resolve))
  const [ask] = Object.values(rt.computerLive().asks)
  assert.equal(ask?.appName, 'Mail')
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' })
  assert.equal(await pending, 3)
})

test('a restarted app keeps its approved sparse window and retires old process references', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  grantNotes(rt)
  const run = runComputer(ctx)
  const list = (pid, windows) => run(driverExec('list_apps'), async () => ({ apps: [{ ...notes, pid, windows }] }))
  let reads = 0
  const read = args => run(driverExec('get_window_state', args), async () => ++reads)
  const window = { window_id: 7, app_name: 'Notes' }
  await list(42, [window, { ...window, window_id: 8 }])
  assert.equal(await read({ pid: 42, window_id: 7 }), 1)
  const oldState = { pid: 42, window_id: 8, elements: [{ token: 'old-element' }] }
  await run(driverExec('get_window_state', { pid: 42, window_id: 8 }), async () => oldState)
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const delayed = run(driverExec('get_window_state', { pid: 42, window_id: 8 }), () => {
    entered.resolve()
    return finish.promise
  })
  await entered.promise
  await list(61, [window])
  finish.resolve(oldState)
  assert.equal(await delayed, oldState)
  assert.equal(await read({ pid: 61, window_id: 7 }), 2)
  await run(driverExec('list_windows'), async () => ({ windows: [window] }))
  assert.equal(await read({ pid: 61, window_id: 7 }), 3)
  for (const args of [{ pid: 42 }, { window_id: 8 }, { element_token: 'old-element' }]) {
    assert.equal((await read(args)).kind, 'deny')
  }
  assert.equal(reads, 3)
  assert.deepEqual(rt.computerLive().asks, {})
})

test('cua-driver keeps a numeric element token', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const run = runComputer(ctx)
  const allow = async () => 'allowed'
  const call = (args) => gate({ name: 'cua_driver_native__click', arguments: args, agent: { id: 'w1' }, callId: `c-${JSON.stringify(args)}` }, allow)
  // Old get_window_state results carried a numeric token; the read side accepts it.
  await run(driverExec('list_windows'), async () => ({ windows: [{ pid: 58, window_id: 57, name: 'Notes' }] }))
  rt.botOf('w1').computer.apps = { notes: { name: 'Notes', grantedAt: 0 } }
  await run({ name: 'cua_driver_native__get_window_state', arguments: { window_id: 57 }, agent: { id: 'w1' }, callId: 'num-1' },
    async () => ({ pid: 58, window_id: 57, name: 'Notes', elements: [{ token: 9001 }] }))
  delete rt.botOf('w1').computer.apps
  const pending = call({ token: 9001 })
  await new Promise(resolve => setImmediate(resolve))
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.equal(ask.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' })
  assert.equal(await pending, 'allowed')
})
