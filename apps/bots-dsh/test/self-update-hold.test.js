import assert from 'node:assert/strict'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createRuntime } from '../index.js'
import { AGENT_TOOLS } from '../src/host/agent-access.js'
import { UPDATE_CUT } from '../src/host/constants.js'
import { install as installResume, RESUME_DELAY_MS } from '../src/host/resume.js'
import { createRoleSettings } from '../src/host/role-settings.js'
import { createSecretStore } from '../src/host/secret-store.js'
import { FIRST_LOOK_MS, IDLE_POLL_MS, install as installAuto, LOOK_MS, readAuto } from '../src/host/self-update-auto.js'
import { createUpdateHold, GONE_WAIT_MS, install, PROFILE_WAIT_MS, STALL_MS, STOP_WAIT_MS, UNANSWERED_MS } from '../src/host/self-update-hold.js'
import { stateWriteProof, storeDirOf, writeJsonAtomic } from '../src/host/self-update.js'
import { ACTIVATION_COMPARE } from '../src/host/state-format.js'
import { requestOf } from '../src/host/supervisor/request.js'
import { fakeContext } from './fake-ctx.js'
import { prepareRollback } from './fixtures/w1-format-predecessor.mjs'
import { fixture, write } from './fixtures/supervisor.mjs'
import { fileURLToPath } from 'node:url'
import { pins, rosterBytes } from './fixtures/w1-format-profile.mjs'

test('bound write proof follows replay snapshots and the matching durable healthy current', async t => {
  const plugin = fileURLToPath(new URL('../', import.meta.url))
  const bench = await prepareRollback(t, plugin, 2, 4)
  const { config, run, path, original } = bench
  const { profileDir, store } = config
  fs.writeFileSync(path, original)
  const env = { ...config.env, AUTOMAGIK_SUPERVISOR_BOOT: run.bootId, AUTOMAGIK_SUPERVISOR_VERSION: '3.178.8',
    AUTOMAGIK_SUPERVISOR_RUN: run.runId, [ACTIVATION_COMPARE]: `${run.bootId}:${run.runId}` }
  const team = { ctx: { get: () => ({ dir: profileDir }) }, statePath: path }
  const runStatus = (phase, reason) => write(join(store, 'state.json'), {
    ...run, phase, reason, rollback: undefined, journal: { ...run.journal, undo: undefined, undoReason: undefined },
  })
  write(join(store, 'supervisor.json'), { bootId: run.bootId, runId: run.runId, version: 1 })
  runStatus('health', null)
  const proof = stateWriteProof(team, env)
  assert.equal(proof(), 'held', 'comparison is never enough for a sidecar')
  assert.equal(proof({ compare: true }), 'compare')
  assert.equal(stateWriteProof({ ...team, statePath: path + '.other' }, env)({ compare: true }), 'held')
  assert.equal(stateWriteProof(team, { ...env, [ACTIVATION_COMPARE]: 'prior-boot:' + run.runId })({ compare: true }), 'held')
  const noRunEnv = { ...env, AUTOMAGIK_SUPERVISOR_RUN: undefined, [ACTIVATION_COMPARE]: undefined }
  for (const [bootId, runId] of [['stale-boot', run.runId], [run.bootId, null], [run.bootId, 'previous-run']]) {
    const stale = stateWriteProof(team, noRunEnv)
    write(join(store, 'supervisor.json'), { bootId, runId, version: 1 })
    assert.equal(stale({ legacyBootstrap: true }), 'held')
    assert.equal(stale(), 'held')
    assert.equal(stale({ compare: true }), 'held')
    write(join(store, 'supervisor.json'), { bootId: run.bootId, runId: run.runId, version: 1 })
    runStatus('rolledBack', 'health-failed')
    assert.equal(stale(), 'held')
    assert.equal(stateWriteProof(team, noRunEnv)(), 'returned')
    runStatus('health', null)
  }
  const lateAnnouncement = stateWriteProof(team, noRunEnv)
  write(join(store, 'supervisor.json'), { bootId: run.bootId, runId: null, version: 1 })
  runStatus('checking', null)
  assert.equal(lateAnnouncement({ legacyBootstrap: true }), 'held')
  runStatus('health', null)
  assert.equal(lateAnnouncement(), 'held')
  write(join(store, 'supervisor.json'), { bootId: run.bootId, runId: run.runId, version: 1 })
  runStatus('rolledBack', 'health-failed')
  assert.equal(lateAnnouncement(), 'held')
  runStatus('health', null)
  const lagging = stateWriteProof(team, { ...env, AUTOMAGIK_SUPERVISOR_RUN: undefined })
  assert.equal(lagging({ compare: true }), 'held')
  assert.equal(lagging({ legacyBootstrap: true }), 'held')
  const unreadable = stateWriteProof(team, { ...env, AUTOMAGIK_SUPERVISOR_RUN: undefined })
  fs.writeFileSync(join(store, 'state.json'), '{')
  assert.equal(unreadable({ legacyBootstrap: true }), 'held')
  write(join(store, 'supervisor.json'), { bootId: 'stale-boot', runId: run.runId, version: 1 })
  assert.equal(unreadable({ legacyBootstrap: true }), 'held')
  write(join(store, 'supervisor.json'), { bootId: run.bootId, runId: run.runId, version: 1 })
  runStatus('health', null)
  const snap = join(store, run.journal.keep, 'data', 'bots-state.json')
  fs.writeFileSync(snap, original.toString() + '\n')
  assert.equal(proof({ compare: true }), 'held')
  runStatus('manualRecovery', 'rollback-failed')
  assert.equal(proof({ compare: true }), 'held')
  runStatus('healthy', 'health-check-finished')
  assert.equal(lagging(), 'held')
  assert.equal(lagging({ legacyBootstrap: true }), 'steady')
  write(join(store, 'current.json'), { version: 1, live: { version: run.to, sequence: run.sequence - 1 },
    kept: { version: run.from }, lastSequence: run.sequence - 1 })
  assert.equal(lagging(), 'held')
  write(join(store, 'current.json'), { version: 1, live: { version: run.to, sequence: run.sequence },
    kept: { version: run.from }, lastSequence: run.sequence })
  assert.equal(lagging(), 'steady')
  const previousEnv = { ...env, [ACTIVATION_COMPARE]: undefined }
  const laggingCandidate = stateWriteProof(team, previousEnv)
  runStatus('health', null)
  assert.equal(laggingCandidate(), 'held')
  runStatus('rolledBack', 'health-failed')
  assert.equal(proof(), 'held')
  assert.equal(laggingCandidate(), 'held')
  assert.equal(stateWriteProof(team, previousEnv)(), 'returned')
})

test('steady host resumes sidecar writes when an update is refused before stopping it', t => {
  const { env, profileDir, store, botsHome } = fixture(t)
  const bootId = 'unchanged-host'
  const runId = 'refused-run'
  const team = { ctx: { get: () => ({ dir: profileDir }) }, statePath: join(botsHome, 'state.json') }
  const supervisor = { ...env, AUTOMAGIK_SUPERVISOR_BOOT: bootId, AUTOMAGIK_SUPERVISOR_VERSION: '3.178.8' }
  const proof = stateWriteProof(team, supervisor)
  const announce = id => write(join(store, 'supervisor.json'), { version: 1, bootId, runId: id })
  const phase = (phase, reason) => write(join(store, 'state.json'), {
    version: 1, bootId, runId, phase, reason, from: null, to: null, requestId: 'owner-request',
    startedBy: 'owner-route', startedAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
  })
  announce(null)
  assert.equal(proof(), 'steady')
  phase('checking', null)
  announce(runId)
  assert.equal(proof(), 'steady')
  phase('notUpdated', 'listener-unknown')
  assert.equal(proof(), 'steady')
  // A child started for the run cannot use this refusal as proof of a committed candidate.
  assert.equal(stateWriteProof(team, { ...supervisor, AUTOMAGIK_SUPERVISOR_RUN: runId })(), 'returned')
  phase('health', null)
  announce(null)
  assert.equal(proof(), 'held')
})

test('a committed host still writes role settings after a later run refuses without restarting', async t => {
  const { profileDir, store, botsHome } = fixture(t)
  const boot = 'committed-boot'
  const first = 'committed-run'
  const later = 'later-owner-run'
  const env = {
    AUTOMAGIK_BOTS_HOME: botsHome, AUTOMAGIK_SUPERVISOR_BOOT: boot,
    AUTOMAGIK_SUPERVISOR_VERSION: '3.178.8', AUTOMAGIK_SUPERVISOR_RUN: first,
  }
  for (const [name, value] of Object.entries(env)) {
    const original = process.env[name]
    process.env[name] = value
    t.after(() => { if (original === undefined) delete process.env[name]; else process.env[name] = original })
  }
  const stamp = new Date().toISOString()
  const phase = (runId, phase, reason, to) => {
    write(join(store, 'supervisor.json'), { version: 1, bootId: boot, runId })
    write(join(store, 'state.json'), { version: 1, bootId: boot, runId, phase, reason, from: '3.178.5',
      to, sequence: 28, startedAt: stamp, updatedAt: stamp })
  }
  const current = sequence => write(join(store, 'current.json'), {
    version: 1, live: { version: '3.178.8', sequence }, kept: null, lastSequence: sequence,
  })
  current(28)
  phase(first, 'healthy', 'health-check-finished', '3.178.8')
  fs.writeFileSync(join(botsHome, 'state.json'), rosterBytes(2, { roles: [pins.voice] }))
  const ctx = fakeContext({ services: { profileContext: { dir: profileDir } } })
  const rt = createRuntime(ctx, { home: botsHome, github: false })
  t.after(async () => { rt.dispose(); await ctx.dispose() })
  await rt.load()
  const settings = createRoleSettings(botsHome)
  const spec = [{ key: 'voice', kind: 'voice' }]
  const set = voice => settings.write('a', pins.voice.id, spec, { voice }, () => {})
  assert.deepEqual(await set('committed'), { voice: 'committed' })
  phase(later, 'checking', null, '3.178.9')
  assert.deepEqual(await set('checking'), { voice: 'checking' })
  phase(later, 'notUpdated', 'listener-unknown', '3.178.9')
  assert.deepEqual(await set('still serving'), { voice: 'still serving' })
  current(29)
  await assert.rejects(set('stale proof'), /after the update commits/)
  current(28)
  phase(later, 'health', null, '3.178.9')
  await assert.rejects(set('wrong trial'), /after the update commits/)
  phase(later, 'rolledBack', 'health-failed', '3.178.9')
  await assert.rejects(set('wrong verdict'), /after the update commits/)
  assert.deepEqual(await settings.read('a', pins.voice.id, spec), { voice: 'still serving' })
})

for (const candidate of [false, true]) {
  test(`a ${candidate ? 'rolled-back candidate cannot change' : 'returned predecessor can change'} legacy sidecars`, async t => {
    const { profileDir, store, botsHome } = fixture(t)
    const bootId = 'return-boot'
    const runId = 'return-run'
    for (const [name, value] of Object.entries({ AUTOMAGIK_BOTS_HOME: botsHome, AUTOMAGIK_SUPERVISOR_BOOT: bootId,
      AUTOMAGIK_SUPERVISOR_VERSION: '3.178.8', AUTOMAGIK_SUPERVISOR_RUN: runId })) {
      const original = process.env[name]
      process.env[name] = value
      t.after(() => { if (original === undefined) delete process.env[name]; else process.env[name] = original })
    }
    const phase = (phase, reason) => write(join(store, 'state.json'), { version: 1, bootId, runId, phase, reason,
      from: '3.178.8', to: '3.178.9', startedAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() })
    const current = sequence => write(join(store, 'current.json'), { version: 1,
      live: { version: '3.178.8', sequence }, kept: null, lastSequence: sequence })
    current(27)
    write(join(store, 'supervisor.json'), { version: 1, bootId, runId })
    phase(candidate ? 'health' : 'rolledBack', candidate ? null : 'health-failed')
    if (!candidate) {
      rmSync(join(botsHome, 'state.json'))
      const importHome = join(botsHome, '..', 'import-source')
      mkdirSync(importHome)
      const bytes = rosterBytes(2)
      fs.writeFileSync(join(importHome, 'state.json'), bytes)
      const ctx = fakeContext({ services: { profileContext: { dir: profileDir } } })
      const importing = createRuntime(ctx, { home: botsHome, importHome, github: false })
      try {
        assert.equal(importing.stateWriteProof(), 'returned')
        await importing.load()
        await importing.committedUpdate()
        assert.equal(importing.teamImportPending(), true)
        assert.equal(existsSync(importing.statePath), false)
        assert.deepEqual(readFileSync(join(importHome, 'state.json')), bytes)
      } finally { importing.dispose(); await ctx.dispose() }

      const freshCtx = fakeContext({ services: { profileContext: { dir: profileDir }, secretSources: {} } })
      const fresh = createRuntime(freshCtx, { home: botsHome, github: false })
      try {
        await fresh.load()
        assert.equal(fresh.stateWriteProof(), 'returned')
        await fresh.save()
        assert.equal(fresh.teamHealth().present, false)
        await fresh.connectorEndpoint('connector-connect', { id: 'notion', token: 'fixture-fresh-token' })
        assert.equal(fresh.secretValue('CONNECTOR_NOTION_TOKEN'), 'fixture-fresh-token')
      } finally { fresh.dispose(); await freshCtx.dispose() }
    }
    const source = JSON.parse(rosterBytes(2, { roles: [pins.voice] }))
    source.connectors = { fixture: { custom: { name: 'Fake', command: 'fixture-never-exec', env: { TOKEN: 'fixture-only-credential' } } } }
    source.roles = Object.fromEntries([pins.solver, pins.voice].map(({ id, version }) => [id, { id, version, sha256: '0'.repeat(64) }]))
    write(join(botsHome, 'state.json'), source)
    const packageDir = join(botsHome, 'roles', pins.solver.id, pins.solver.version)
    mkdirSync(packageDir, { recursive: true })
    fs.writeFileSync(join(packageDir, 'prompt.md'), 'Detached local fixture role')
    const ctx = fakeContext({ services: { profileContext: { dir: profileDir }, secretSources: {} } })
    let route
    const register = ctx.connection.fetch.register
    ctx.connection.fetch.register = options => {
      if (options.path === '/api/omni-ui' && options.methods.includes('POST')) route = options
      return register(options)
    }
    const rt = createRuntime(ctx, { home: botsHome, github: false })
    t.after(async () => { rt.dispose(); await ctx.dispose() })
    await rt.load()
    if (candidate) {
      assert.equal(rt.stateWriteProof(), 'held')
      assert.equal(rt.holdsLock(), true)
      const response = await route.fetch(new Request('http://127.0.0.1/api/omni-ui', {
        method: 'POST', body: JSON.stringify({ endpoint: 'state', payload: { health: true } }),
      }))
      assert.deepEqual(await response.json(), { ok: true, value: { present: true, revision: source.revision, bots: 2 } })
    }
    phase('rolledBack', 'health-failed')
    assert.equal(rt.stateWriteProof(), candidate ? 'held' : 'returned')
    const key = join(botsHome, 'connector-key')
    const settings = createRoleSettings(botsHome)
    const spec = [{ key: 'voice', kind: 'voice' }]
    const setVoice = () => settings.write('a', pins.voice.id, spec, { voice: 'returned voice' }, () => {})
    const setConnector = () => rt.connectorEndpoint('connector-set', { id: 'fixture', readOnly: true })
    const token = 'fixture-only-notion-token'
    const connect = () => rt.connectorEndpoint('connector-connect', { id: 'notion', token })
    const uninstall = () => rt.uninstallRole(pins.solver.id)
    assert.equal(rt.holdsLock(), true)
    assert.equal(rt.teamHealth().present, true)
    assert.equal(fs.existsSync(key), false)
    if (candidate) {
      await assert.rejects(setVoice(), /after the update commits/)
      await assert.rejects(setConnector(), /after the update commits/)
      await assert.rejects(connect(), /after the update commits/)
      await assert.rejects(uninstall(), /after the update commits/)
      assert.equal(existsSync(packageDir), true)
      assert.deepEqual(JSON.parse(readFileSync(rt.statePath)).roles, source.roles)
      assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), undefined)
      await rt.save({ required: true })
      assert.equal(JSON.parse(fs.readFileSync(rt.statePath)).version, 2)
      assert.equal(fs.existsSync(key), false)
      assert.deepEqual(await settings.read('a', pins.voice.id, spec), { voice: '' })
    } else {
      assert.deepEqual(await setVoice(), { voice: 'returned voice' })
      await setConnector()
      await connect()
      assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), token)
      const storage = createSecretStore(botsHome, { service: () => undefined })
      assert.equal([...storage.view(storage.snapshot()).rows.values()].some(row => row.name === 'CONNECTOR_NOTION_TOKEN' && row.value === token), true)
      const saved = JSON.parse(fs.readFileSync(rt.statePath))
      assert.equal(saved.version, 3)
      assert.equal(saved.connectors.fixture.readOnly, true)
      assert.equal(saved.connectors.fixture.custom.env.TOKEN.enc, 'v1')
      assert.equal(fs.existsSync(key), true)
      assert.equal(rt.stateWriteProof({ compare: true }), 'returned')
      await assert.rejects(rt.uninstallRole(pins.voice.id), /Detach this role from every Bot/)
      const otherHome = stateWriteProof({ ...rt, statePath: rt.statePath + '.custom' })
      assert.equal(otherHome(), 'held')
      const changedCurrent = stateWriteProof(rt)
      assert.equal(changedCurrent(), 'returned')
      const later = 'second-owner-check'
      const laterPhase = (phase, reason) => {
        write(join(store, 'state.json'), { version: 1, bootId, runId: later, phase, reason,
          from: '3.178.8', to: '3.178.9', startedAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() })
        write(join(store, 'supervisor.json'), { version: 1, bootId, runId: later })
      }
      laterPhase('checking', null)
      assert.deepEqual(await setVoice(), { voice: 'returned voice' })
      laterPhase('notUpdated', 'not-newer')
      assert.equal(rt.stateWriteProof(), 'returned')
      assert.deepEqual(await setVoice(), { voice: 'returned voice' })
      assert.deepEqual(await uninstall(), { removed: true })
      assert.equal(existsSync(packageDir), false)
      assert.equal(JSON.parse(readFileSync(rt.statePath)).roles[pins.solver.id], undefined)
      assert.deepEqual(JSON.parse(readFileSync(rt.statePath)).roles[pins.voice.id], source.roles[pins.voice.id])
      assert.equal(otherHome(), 'held')
      laterPhase('health', null)
      await assert.rejects(setVoice(), /after the update commits/)
      laterPhase('notUpdated', 'not-newer')
      await assert.rejects(setVoice(), /after the update commits/)
      current(28)
      assert.equal(changedCurrent(), 'held')
      current(27)
      assert.equal(changedCurrent(), 'held')
    }
  })
}

const bootId = 'd5b-fixture-boot'
const verdict = (phase, requestId = 'new-request') => ({ runId: 'live-run', phase, requestId, updatedAt: new Date(0).toISOString() })
const tickPromises = () => new Promise(resolve => setImmediate(resolve))
const clockHold = ({ run, ...options } = {}) => {
  let now = 0
  let status = run
  let stored
  const warnings = []
  const resumes = []
  const hold = createUpdateHold({
    now: () => now,
    schedule: () => ({ unref() {} }),
    readStatus: () => {
      if (status instanceof Error) throw status
      return { supervised: true, profileKnown: true, run: status }
    },
    requestPresent: id => stored === id,
    onResume: reason => { resumes.push(reason) },
    warn: (...args) => warnings.push(args),
    ...options,
  })
  return {
    hold, warnings, resumes,
    status(value, pollNow = true) { status = value; if (pollNow) hold.tick() },
    store(value) { stored = value; hold.tick() },
    advance(ms) { now += ms; hold.tick() },
  }
}

test('an unpublished click never expires and a missing or replaced request gets a grace period after publication', () => {
  const c = clockHold({ run: verdict('notUpdated', 'previous-request') })
  assert.equal(c.hold.closed, false)
  c.hold.close('new-request')
  c.advance(UNANSWERED_MS + 1)
  assert.equal(c.hold.owns('new-request'), true)
  c.hold.wrote()
  c.store('new-request')
  c.advance(STOP_WAIT_MS)
  c.store('replacement-request')
  c.advance(GONE_WAIT_MS)
  assert.equal(c.hold.closed, true)
  c.advance(1)
  assert.deepEqual(c.resumes, ['request-unanswered'])
  assert.equal(c.hold.closed, false)
})

test('a file still present gets the supervisor TTL and its polling allowance', () => {
  const c = clockHold()
  c.hold.close('new-request')
  c.hold.wrote()
  c.store('new-request')
  c.advance(UNANSWERED_MS)
  assert.equal(c.hold.closed, true)
  c.advance(1)
  assert.deepEqual(c.resumes, ['request-unanswered'])
})

test('an unreadable status resets the published request absence timer and cannot expire it', () => {
  const c = clockHold()
  c.hold.close('new-request')
  c.hold.wrote()
  c.store('new-request')
  c.status(new Error('state.json unreadable'))
  c.store(undefined)
  c.advance(UNANSWERED_MS + 1)
  assert.equal(c.hold.closed, true)
  assert.deepEqual(c.resumes, [])

  c.status(verdict('healthy', 'previous-request'))
  c.advance(GONE_WAIT_MS - 1)
  c.status(new Error('state.json unreadable again'))
  c.advance(GONE_WAIT_MS + 1)
  assert.equal(c.hold.closed, true)
  c.status(null)
  c.advance(GONE_WAIT_MS)
  assert.equal(c.hold.closed, true)
  c.status(verdict('staging'))
  c.advance(GONE_WAIT_MS + 1)
  assert.equal(c.hold.closed, true)
  c.status(verdict('notUpdated'))
  assert.deepEqual(c.resumes, ['notUpdated'])
})

for (const [phase, end] of [['staging', 'notUpdated'], ['restarting', 'healthy'], ['health', 'rolledBack']]) {
  test(`a fresh child waits during ${phase} and reserves recovery before admitting input on ${end}`, async () => {
    const plan = Promise.withResolvers()
    const c = clockHold({ run: verdict(phase), bootPlan: () => plan.promise })
    const gate = c.hold.gate()
    const step = c.hold.wait()
    c.status(verdict(end))
    await gate
    assert.equal(c.hold.closed, true)
    plan.resolve()
    await step
    assert.equal(c.hold.closed, false)
    assert.deepEqual(c.resumes, [])
  })
}

test('a stalled or unreadable run keeps admission closed until its own verdict', async () => {
  const c = clockHold({ run: verdict('healthy', 'previous-request') })
  c.hold.close('new-request')
  c.hold.wrote()
  c.advance(GONE_WAIT_MS)
  assert.deepEqual(c.resumes, [])
  c.status(verdict('staging'))
  c.advance(STALL_MS + 1)
  c.advance(STALL_MS)
  assert.equal(c.warnings.length, 1)
  assert.equal(c.hold.closed, true)
  c.status(new Error('unreadable'))
  c.advance(UNANSWERED_MS)
  c.status(null)
  c.advance(UNANSWERED_MS)
  c.status(verdict('restarting'))
  assert.equal(c.hold.closed, true)
  assert.deepEqual(c.resumes, [])
  c.status(verdict('notUpdated'))
  c.status(verdict('notUpdated'))
  assert.deepEqual(c.resumes, ['notUpdated'])
})

test('a trial that observed health ignores a gap and keeps its gate pending in manual recovery', async () => {
  const c = clockHold({ run: verdict('health') })
  const controller = new AbortController()
  const gate = c.hold.gate(controller.signal)
  const step = c.hold.wait(controller.signal)
  c.status(null)
  assert.equal(c.hold.closed, true)
  c.status(verdict('manualRecovery'))
  assert.equal(c.hold.closed, true)
  const reason = new Error('disposed')
  controller.abort(reason)
  await assert.rejects(gate, error => error === reason)
  await assert.rejects(step, error => error === reason)
  // A new supervisor boot will not return the old boot's live run.
  assert.equal(clockHold().hold.closed, false)
})

test('a supervised first unreadable status stays closed until readable or the boot ceiling', async () => {
  const statuses = [
    { supervised: true, profileKnown: false, run: null },
    { supervised: true, profileKnown: true, readable: false, run: null },
  ]
  for (const initial of statuses) {
    let status = initial
    const c = clockHold({ readStatus: () => status })
    assert.equal(c.hold.closed, true)
    c.advance(PROFILE_WAIT_MS - 1)
    assert.equal(c.hold.closed, true)
    assert.equal(c.warnings.length, 0)
    c.advance(1)
    assert.equal(c.hold.closed, false)
    assert.equal(c.warnings.length, 1)

    const trial = clockHold({ readStatus: () => status })
    assert.equal(trial.hold.closed, true)
    status = { supervised: true, profileKnown: true, readable: true, run: verdict('manualRecovery') }
    trial.advance(PROFILE_WAIT_MS - 1)
    assert.equal(trial.hold.state, 'manual')
    trial.advance(PROFILE_WAIT_MS)
    assert.equal(trial.hold.closed, true)
    status = { ...status, run: verdict('rolledBack') }
    trial.advance(1)
    await trial.hold.wait()
    assert.equal(trial.hold.closed, false)
  }
})

test('the old unreferenced poll releases surviving waiters after disposal without resuming', async () => {
  let poll
  let unrefs = 0
  const c = clockHold({ run: verdict('health'), schedule(callback) { poll = callback; return { unref() { unrefs++ } } } })
  c.hold.close('new-request')
  c.hold.wrote()
  const waiting = c.hold.wait()
  c.hold.dispose()
  assert.equal(unrefs, 1)
  c.status(verdict('notUpdated'), false)
  poll()
  await waiting
  assert.equal(unrefs, 1)
  assert.deepEqual(c.resumes, [])
})

function profile(t) {
  const root = mkdtempSync(join(tmpdir(), 'bots-update-click-'))
  // node:test runs after hooks in the order they were registered, so a runtime's own stop hook,
  // registered after this one, would run once the folder is gone, while its notes writer can
  // still be writing into the team folder (ENOTEMPTY, or a note failing on a missing folder).
  // Every runtime built on this profile stops here first, newest first, and only then the folder goes.
  const stops = []
  t.after(async () => {
    for (const stop of stops.reverse()) await stop()
    rmSync(root, { recursive: true, force: true })
  })
  const profileDir = join(root, 'profiles', 'web')
  const home = join(root, 'team')
  mkdirSync(profileDir, { recursive: true })
  const env = { AUTOMAGIK_BOTS_HOME: home, AUTOMAGIK_SUPERVISOR_BOOT: bootId, AUTOMAGIK_SUPERVISOR_VERSION: 'v1.2.3' }
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key]
    process.env[key] = value
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
  }
  const store = storeDirOf(profileDir)
  const saved = checkedAt => writeJsonAtomic(join(store, 'check.json'), {
    version: 1, runId: 'check-run', checkedAt: new Date(checkedAt).toISOString(), state: 'available', reason: null,
    laneVersion: '1.2.4', sequence: 5, supervisor: true, plugins: [],
  }, { profileDir })
  saved(Date.now())
  return { home, profileDir, request: join(store, 'request.json'), saved, onStop: stop => stops.push(stop) }
}

async function clickBench(t) {
  const timer = setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) =>
    timer(callback, ms === RESUME_DELAY_MS ? 0 : ms, ...args))
  const files = profile(t)
  const agents = []
  const ctx = fakeContext({ services: { profileContext: { dir: files.profileDir }, agents: { list: () => agents } } })
  const status = { available: true, run: null }
  let owned = true
  const rt = {
    ctx, config: { selfUpdate: true }, home: files.home, statePath: join(files.home, 'state.json'), lockTerm: () => 1,
    state: { tasks: { running: {} } }, load: async () => {}, holdsLock: () => owned,
    chatOwners: new Map(), groupOwners: new Map(), readOnly: () => undefined, selfUpdateStatus: () => status, warn() {},
  }
  installResume(rt)
  const stop = install(rt)
  files.onStop(async () => { stop(); await ctx.dispose() })
  // The boot's pass reads and notes on disk: wait for it, bounded only so a pass that never ends
  // fails on the assertion below instead of the file's timeout. The bound keeps the event loop
  // alive (the pass's own delay timer is unreferenced) and is cleared once the pass is done.
  let bound
  await Promise.race([rt.resumesDone, new Promise(resolve => { bound = timer(resolve, 5_000) })])
  clearTimeout(bound)
  assert.equal(rt.resumeBootPending(), false)
  return { files, agents, rt, status, loseTeam() { owned = false } }
}

test('a synchronous turn end cannot be missed while the stop notes are being written, and 5a accepts the request', async t => {
  const { files, agents, rt } = await clickBench(t)
  const written = Promise.withResolvers()
  const mark = rt.markUpdateStop
  rt.markUpdateStop = async ids => {
    assert.deepEqual(ids, ['running'])
    await written.promise
    return mark(ids)
  }
  agents.push({
    id: 'running', status: 'running', session: { id: 'running' },
    cancel(cause, opts) {
      assert.deepEqual(cause, { kind: 'hook', reason: UPDATE_CUT })
      assert.deepEqual(opts, { keepInbox: true })
      assert.equal(rt.updateHold.closed, true)
      assert.equal(existsSync(files.request), false)
      rt.updateTurnEnded('running')
    },
  })
  const result = rt.selfUpdateStart()
  await tickPromises()
  assert.equal(existsSync(files.request), false)
  written.resolve()
  const started = await result
  assert.deepEqual(started, { started: true, requestId: started.requestId, stopped: 1, stillRunning: 0 })
  const request = JSON.parse(readFileSync(files.request))
  assert.deepEqual(requestOf(request, bootId), request)
  assert.equal(request.requestId, started.requestId)
})

test('the stop wait is unreferenced and publishes at ten seconds for a turn that has not ended', async t => {
  const { files, agents, rt } = await clickBench(t)
  agents.push({ id: 'running', status: 'running', cancel() {} })
  const timer = setTimeout
  const refs = []
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    if (ms !== STOP_WAIT_MS) return timer(callback, ms)
    return { unref() { refs.push(callback) } }
  })
  const clear = clearTimeout
  t.mock.method(globalThis, 'clearTimeout', handle => { if (handle?.constructor !== Object) clear(handle) })
  const result = rt.selfUpdateStart()
  assert.equal(refs.length, 1)
  assert.equal(existsSync(files.request), false)
  refs[0]()
  assert.equal((await result).stillRunning, 1)
})

test('stop notes that cannot be written give work back without publishing', async t => {
  const { files, rt } = await clickBench(t)
  mkdirSync(join(files.home, 'inflight.json'), { recursive: true })
  const resume = t.mock.method(rt, 'resumeUpdateStopped', () => {})
  assert.deepEqual(await rt.selfUpdateStart(), { started: false, reason: 'notes-unwritable' })
  assert.equal(existsSync(files.request), false)
  assert.equal(resume.mock.callCount(), 1)
})

test('losing team ownership during the last note write fences publication and give-back', async t => {
  const { files, rt, loseTeam } = await clickBench(t)
  const flush = rt.flushUpdateNotes
  t.mock.method(rt, 'flushUpdateNotes', publish => flush(() => { loseTeam(); return publish() }))
  const resume = t.mock.method(rt, 'resumeUpdateStopped', () => {})
  assert.deepEqual(await rt.selfUpdateStart(), { started: false, reason: 'bot/read-only' })
  assert.equal(existsSync(files.request), false)
  assert.equal(resume.mock.callCount(), 0)
})

test('publication waits for newer input noted during the last write', async t => {
  const { files, rt } = await clickBench(t)
  const message = createUserMessage({ content: [{ type: 'text', text: 'another input' }], source: { kind: 'user' } })
  const flush = rt.flushUpdateNotes
  t.mock.method(rt, 'flushUpdateNotes', publish => {
    const pending = flush(() => {
      const notes = JSON.parse(readFileSync(join(files.home, 'inflight.json')))
      assert.equal(notes.held.chat[0].message.id, message.id)
      return publish()
    })
    queueMicrotask(() => { void rt.noteHeldInput('chat', [message]) })
    return pending
  })
  assert.equal((await rt.selfUpdateStart()).started, true)
})

test('a directory sync failure after the supervisor takes the request still follows its ID', async t => {
  const { files, rt, status } = await clickBench(t)
  const sync = fs.fsyncSync
  let taken
  t.mock.method(fs, 'fsyncSync', fd => {
    if (existsSync(files.request) && fs.fstatSync(fd).isDirectory()) {
      taken = requestOf(JSON.parse(readFileSync(files.request)), bootId)
      fs.unlinkSync(files.request)
      throw new Error('directory sync failed')
    }
    return sync(fd)
  })
  const resume = t.mock.method(rt, 'resumeUpdateStopped', () => {})
  const started = await rt.selfUpdateStart()
  assert.equal(started.started, true)
  assert.equal(taken.requestId, started.requestId)
  assert.equal(existsSync(files.request), false)
  assert.equal(rt.updateHold.closed, true)
  status.run = verdict('staging', taken.requestId)
  rt.updateHold.tick()
  assert.equal(resume.mock.callCount(), 0)
  status.run = verdict('notUpdated', taken.requestId)
  rt.updateHold.tick()
  assert.equal(resume.mock.callCount(), 1)
})

test('a failure before rename gives work back instead of treating a replacement as published', async t => {
  const { files, rt } = await clickBench(t)
  writeJsonAtomic(files.request, { requestId: 'someone-else' }, { profileDir: files.profileDir })
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === files.request) throw new Error('rename failed')
    return rename(from, to)
  })
  const resume = t.mock.method(rt, 'resumeUpdateStopped', () => {})
  assert.deepEqual(await rt.selfUpdateStart(), { started: false, reason: 'no-store' })
  assert.equal(JSON.parse(readFileSync(files.request)).requestId, 'someone-else')
  assert.equal(resume.mock.callCount(), 1)
})

test('a replacement request on disk starts the grace period for the accepted click', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { files, rt } = await clickBench(t)
  // The on-disk request belongs to the accepted click at first.
  const started = await rt.selfUpdateStart()
  assert.equal(started.started, true)
  const resume = t.mock.method(rt, 'resumeUpdateStopped', () => {})
  rt.updateHold.tick()
  writeJsonAtomic(files.request, { requestId: 'replacement' }, { profileDir: files.profileDir })
  rt.updateHold.tick()
  now += GONE_WAIT_MS + 1
  rt.updateHold.tick()
  assert.equal(rt.updateHold.closed, false)
  assert.equal(resume.mock.callCount(), 1)
})

test('the status and start share static refusals and web supervision defaults to enabled', async t => {
  const { files, rt, status } = await clickBench(t)
  delete rt.config.selfUpdate
  const desktop = process.env.OMNI_CLIENT_ID
  process.env.OMNI_CLIENT_ID = 'omni-desktop'
  assert.deepEqual(await rt.selfUpdateStart(), { started: false, reason: 'self-update-off' })
  if (desktop === undefined) delete process.env.OMNI_CLIENT_ID
  else process.env.OMNI_CLIENT_ID = desktop
  assert.equal(rt.selfUpdateStartRefusal(), null)
  rt.config.selfUpdate = false
  assert.deepEqual(await rt.selfUpdateStart(), { started: false, reason: 'self-update-off' })
  rt.config.selfUpdate = true
  for (const reason of ['desktop-app', 'no-supervisor', 'no-store', 'store-invalid', 'listener-unknown']) {
    Object.assign(status, { available: false, reason })
    assert.equal(rt.selfUpdateStartRefusal(), reason)
    assert.deepEqual(await rt.selfUpdateStart(), { started: false, reason })
  }
  status.available = true
  for (const checkedAt of [Date.now() - 601_000, Date.now() + 60_000]) {
    files.saved(checkedAt)
    assert.equal(rt.selfUpdateStartRefusal(), 'check-stale')
    assert.deepEqual(await rt.selfUpdateStart(), { started: false, reason: 'check-stale' })
  }
  files.saved(Date.now())
  rt.statePath = join(files.home, 'somewhere-else.json')
  assert.equal(rt.selfUpdateStartRefusal(), 'team-home-custom')
  assert.deepEqual(await rt.selfUpdateStart(), { started: false, reason: 'team-home-custom' })
  rt.statePath = join(files.home, 'state.json')
  assert.equal(rt.selfUpdateStartRefusal(), null)
  rt.updateHold.close('pending')
  assert.equal(rt.selfUpdateStartRefusal(), 'update-running')
  assert.deepEqual(await rt.selfUpdateStart(), { started: false, reason: 'update-running' })
})

test('automatic updates wait for idle and replace a superseded check before starting', async t => {
  const { files, agents, rt } = await clickBench(t)
  let now = Date.now(), scheduled, checks = 0, signIns = 0
  t.mock.method(Date, 'now', () => now)
  const get = rt.ctx.get.bind(rt.ctx)
  rt.ctx.get = name => name === 'acpAgents' ? { loginActivity: () => ({ active: signIns, confirming: signIns }) } : get(name)
  rt.teamGeneration = () => 1
  rt.sameTeam = generation => generation === 1
  delete rt.config.selfUpdate
  const store = storeDirOf(files.profileDir)
  const save = (runId, laneVersion) => {
    const record = { version: 1, runId, laneVersion, sequence: 5, checkedAt: new Date(now).toISOString(),
      state: 'available', reason: null, supervisor: true,
      plugins: [{ name: '@automagik/bots-dsh', from: '1.2.3', to: laneVersion }] }
    writeJsonAtomic(join(store, 'check.json'), record, { profileDir: files.profileDir })
    return record
  }
  rt.selfUpdateCheck = async () => save('automatic-' + ++checks, '1.2.4')
  const env = { ...process.env, AUTOMAGIK_SUPERVISOR_ROLLBACK: bootId }
  t.after(installAuto(rt, { env, now: Date.now, schedule: (run, delay) => { scheduled = { run, delay } }, cancel() {} }))
  const tick = async delay => {
    assert.equal(scheduled.delay, delay)
    now += delay
    await scheduled.run()
  }
  agents.push({ status: 'running', cancel() { assert.fail('automatic update cut an agent') } })
  await tick(FIRST_LOOK_MS)
  assert.equal(checks, 1)
  assert.equal(existsSync(files.request), false)
  save('owner-check', '1.2.5')
  agents.length = 0
  signIns = 1
  await tick(IDLE_POLL_MS)
  signIns = 0
  rt.lastPersonActivityAt = now - 30_000
  await tick(IDLE_POLL_MS)
  assert.equal(existsSync(files.request), false)
  assert.equal(checks, 1)
  rt.lastPersonActivityAt = now - 60_000
  await tick(IDLE_POLL_MS)
  assert.equal(checks, 2)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(files.request))).sort(), ['bootId', 'requestId', 'requestedAt', 'version'])
})

test('automatic updates skip a persisted rollback after restart and obey both off settings', async t => {
  const { files, rt } = await clickBench(t)
  const store = storeDirOf(files.profileDir)
  writeJsonAtomic(join(store, 'bad.json'), { version: 1, release: '1.2.4' }, { profileDir: files.profileDir })
  let scheduled, checks = 0
  rt.teamGeneration = () => 1
  rt.sameTeam = () => true
  rt.selfUpdateCheck = async () => {
    checks++
    return { state: 'available', laneVersion: '1.2.4', sequence: 5,
      plugins: [{ name: '@automagik/bots-dsh', from: '1.2.3', to: '1.2.4' }] }
  }
  const env = { ...process.env, AUTOMAGIK_SUPERVISOR_ROLLBACK: bootId }
  t.after(installAuto(rt, { env, schedule: (run, delay) => { scheduled = { run, delay } }, cancel() {} }))
  await scheduled.run()
  assert.equal(checks, 1)
  assert.equal(existsSync(files.request), false)
  assert.equal(scheduled.delay, LOOK_MS)
  assert.deepEqual(rt.selfUpdateAutoSet(false), { auto: false })
  assert.deepEqual(readAuto(files.profileDir), { auto: false, skip: '1.2.4' })
  await scheduled.run()
  assert.equal(checks, 1)
  rt.selfUpdateAutoSet(true)
  rt.config.selfUpdate = false
  await scheduled.run()
  assert.equal(checks, 1)
})

test('the start route requires the team lock and is absent from the read and tool lists', async t => {
  const { home, profileDir, onStop } = profile(t)
  const ctx = fakeContext({ services: { profileContext: { dir: profileDir } } })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = value => { route = value; return register(value) }
  const rt = createRuntime(ctx, { home, selfUpdate: true })
  onStop(async () => { rt.dispose(); await ctx.dispose() })
  const post = async endpoint => (await route.fetch(new Request('http://localhost/api/omni-ui', {
    method: 'POST', body: JSON.stringify({ endpoint }),
  }))).json()
  const starting = await post('self-update-status')
  assert.equal(starting.value.startEnabled, true)
  assert.equal(starting.value.startRefusal, 'starting-up')
  const endpoint = 'self-update-start'
  const extension = t.mock.fn()
  rt.hooks.endpoint(endpoint, extension, { read: true })
  const start = t.mock.method(rt, 'selfUpdateStart', async () => ({ started: true }))
  assert.deepEqual(await post(endpoint), { ok: true, value: { started: true } })
  fs.writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-window' }))
  assert.equal((await post(endpoint)).error.code, 'bot/read-only')
  assert.equal(start.mock.callCount(), 1)
  assert.equal(extension.mock.callCount(), 0)
  assert.equal(AGENT_TOOLS.some(tool => tool.endpoint === endpoint), false)
  assert.equal(rt.teamTools.some(tool => /self[-_]update[-_]start/.test(tool.name)), false)
  const channel = readFileSync(new URL('../src/host/channel.js', import.meta.url), 'utf8')
  const reads = channel.slice(channel.indexOf('const READS ='), channel.indexOf('const CLI_LOGIN ='))
  assert.equal(reads.includes(endpoint), false)
})

for (const [name, rollback, force, refusal, problem, unbound] of [
  ['a forced start requires explicit rollback capability', undefined, true, 'rollback-missing'],
  ['a forced start refuses an empty rollback capability', '', true, 'rollback-missing'],
  ['a 5a boot refuses an inherited rollback flag', '1', true, 'rollback-missing'],
  ['a 5a boot refuses rollback capability from another boot', 'sup_old-boot', true, 'rollback-missing'],
  ['an unbound forced start refuses before closing the hold', bootId, true, 'page-outdated', false, true],
  ['a bound forced start with rollback for this boot follows the ordinary hold and request path', bootId, true],
  ['a forced start refuses invalid state even when status is available and admission is open', bootId, true, 'store-invalid', true],
  ['an ordinary start does not require rollback capability', undefined, false],
  ['an ordinary start keeps its eligibility with a reported store problem and an open hold', undefined, false, null, true],
]) {
  test(name, async t => {
    const key = 'AUTOMAGIK_SUPERVISOR_ROLLBACK'
    const previous = process.env[key]
    if (rollback === undefined) delete process.env[key]
    else process.env[key] = rollback
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })

    const { files, agents, rt, status } = await clickBench(t)
    assert.equal(rt.updateHold.closed, false)
    if (problem) Object.assign(status, { run: null, problem: 'Invalid state.json', available: true })
    const close = t.mock.method(rt.updateHold, 'close')
    const notes = t.mock.method(rt, 'markUpdateStop')
    const inboxes = t.mock.method(rt, 'noteUpdateInboxes')
    const flush = t.mock.method(rt, 'flushUpdateNotes')
    const cancel = t.mock.fn(() => rt.updateTurnEnded('running'))
    agents.push({ id: 'running', status: 'running', cancel })
    assert.equal(rt.selfUpdateStartRefusal(), null)
    const result = force ? await rt.selfUpdateStart(undefined, unbound ? { force: true }
      : { force: true, runId: 'check-run', reinstall: false }) : await rt.selfUpdateStart()
    if (refusal) {
      assert.deepEqual(result, { started: false, reason: refusal })
      for (const step of [close, notes, inboxes, flush, cancel]) assert.equal(step.mock.callCount(), 0)
      assert.equal(rt.updateHold.closed, false)
      assert.equal(existsSync(files.request), false)
      assert.equal(existsSync(join(files.home, 'inflight.json')), false)
    } else {
      assert.deepEqual(result, { started: true, requestId: result.requestId, stopped: 1, stillRunning: 0 })
      for (const step of [close, notes, inboxes, cancel]) assert.equal(step.mock.callCount(), 1)
      assert.equal(rt.updateHold.closed, true)
      const request = JSON.parse(readFileSync(files.request))
      assert.deepEqual(requestOf(request, bootId), request)
      assert.equal(request.requestId, result.requestId)
    }
  })
}

test('the start route passes the force option only for a boolean true', async t => {
  const { home, profileDir, onStop } = profile(t)
  const ctx = fakeContext({ services: { profileContext: { dir: profileDir } } })
  const register = ctx.connection.fetch.register
  let route
  ctx.connection.fetch.register = value => { route = value; return register(value) }
  const rt = createRuntime(ctx, { home, selfUpdate: true })
  onStop(async () => { rt.dispose(); await ctx.dispose() })
  const start = t.mock.method(rt, 'selfUpdateStart', async () => ({ started: true }))

  for (const force of [true, false, 'true', undefined]) {
    const response = await route.fetch(new Request('http://localhost/api/omni-ui', {
      method: 'POST', body: JSON.stringify({ endpoint: 'self-update-start', payload: { force } }),
    }))
    assert.deepEqual(await response.json(), { ok: true, value: { started: true } })
  }
  assert.deepEqual(start.mock.calls.map(call => call.arguments[1]), [
    { force: true }, { force: false }, { force: false }, { force: false },
  ])
})

test('an expected run holds real admission past the boot ceiling and is consumed by its own verdict', async () => {
  const plans = []
  const c = clockHold({ expectedRun: 'live-run', run: new Error('profile and state unavailable'),
    bootPlan: () => { plans.push('plan') } })
  let stepped = false
  const gate = c.hold.wait().then(() => { stepped = true })
  c.advance(PROFILE_WAIT_MS + 1)
  c.status({ ...verdict('rolledBack'), runId: 'other-run' })
  await tickPromises()
  assert.equal(stepped, false)
  assert.deepEqual(c.hold.proof(), { state: 'closed', run: null })
  c.status(verdict('rollingBack'))
  assert.deepEqual(c.hold.proof(), { state: 'closed', run: 'live-run' })
  c.status(verdict('manualRecovery'))
  assert.equal(c.hold.closed, true)
  assert.deepEqual(plans, [])
  c.status(verdict('rolledBack'))
  await gate
  c.status(verdict('rolledBack'))
  assert.deepEqual(plans, ['plan'])
  c.hold.close('second-request')
  c.hold.wrote()
  c.status({ ...verdict('checking', 'second-request'), runId: 'second-run' })
  assert.deepEqual(c.hold.proof(), { state: 'closed', run: 'second-run' })
  c.status({ ...verdict('notUpdated', 'second-request'), runId: 'second-run' })
  assert.deepEqual(c.resumes, ['notUpdated'])
})

test('disposing a held trial releases no work when the previous child later receives rolledBack', async () => {
  const plans = []
  const trial = clockHold({ expectedRun: 'live-run', run: verdict('health'), bootPlan: () => { plans.push('trial') } })
  assert.equal(trial.hold.closed, true)
  trial.status(verdict('rollingBack'))
  trial.hold.dispose()
  const previous = clockHold({ expectedRun: 'live-run', run: verdict('rollingBack'), bootPlan: () => { plans.push('previous') } })
  const gate = previous.hold.gate()
  assert.deepEqual(plans, [])
  previous.status(verdict('rolledBack'))
  await gate
  trial.status(verdict('rolledBack'))
  assert.deepEqual(plans, ['previous'])
})


test('hold proof follows the latest owner request in a child started for an earlier run', () => {
  let run
  let profileKnown = true
  let readable = true
  const hold = createUpdateHold({
    expectedRun: 'boot-run',
    readStatus: () => ({ supervised: true, profileKnown, readable, run }),
    schedule: () => ({}),
  })
  assert.deepEqual(hold.proof(), { state: 'closed', run: null })
  run = { ...verdict('health'), runId: 'wrong-run' }
  assert.deepEqual(hold.proof(), { state: 'closed', run: null })
  run.runId = 'boot-run'
  profileKnown = false
  assert.deepEqual(hold.proof(), { state: 'closed', run: null })
  profileKnown = true
  assert.deepEqual(hold.proof(), { state: 'closed', run: 'boot-run' })
  readable = false
  assert.deepEqual(hold.proof(), { state: 'closed', run: null })
  readable = true
  run = { ...verdict('healthy'), runId: 'boot-run' }
  assert.deepEqual(hold.proof(), { state: 'open', run: null })
  hold.close('second-click')
  hold.wrote()
  assert.deepEqual(hold.proof(), { state: 'closed', run: null })
  run = { ...verdict('checking', 'second-click'), runId: 'second-run' }
  assert.deepEqual(hold.proof(), { state: 'closed', run: 'second-run' })
  run.phase = 'notUpdated'
  assert.deepEqual(hold.proof(), { state: 'open', run: null })
})

for (const local of [false, true]) {
  test(`package ${local ? 'local' : 'Settings'} request checks settings before holding work`, async t => {
    const { requestLocal, admitLocal } = await import('../src/host/local-update.js')
    const { files, rt } = await clickBench(t)
    const store = storeDirOf(files.profileDir)
    const client = join(store, 'host-client')
    const previous = process.env.AUTOMAGIK_HOST_CLIENT
    process.env.AUTOMAGIK_HOST_CLIENT = client
    t.after(() => {
      if (previous === undefined) delete process.env.AUTOMAGIK_HOST_CLIENT
      else process.env.AUTOMAGIK_HOST_CLIENT = previous
    })
    const check = { ...JSON.parse(readFileSync(join(store, 'check.json'))), laneDigest: 'a'.repeat(64),
      plugins: [{ name: '@automagik/bots-dsh', from: '1.2.3', to: '1.2.4' }] }
    writeJsonAtomic(join(store, 'check.json'), check, { profileDir: files.profileDir })
    writeJsonAtomic(join(store, 'supervisor.json'), { version: 1, bootId, runId: null }, { profileDir: files.profileDir })
    rt.selfUpdateCheck = async () => check
    const start = async (id, version = check.laneVersion) => {
      if (!local) return rt.selfUpdateStart()
      const answer = requestLocal(files.profileDir, version, id)
      await admitLocal(rt, files.profileDir, bootId)
      return answer
    }
    if (local) {
      // Admit the second caller before the first has polled for its reply.
      const first = requestLocal(files.profileDir, '1.2.5', 'wrong-release')
      await admitLocal(rt, files.profileDir, bootId)
      const duplicate = start('wrong-release', '1.2.5')
      assert.match((await first).reason, /verified lane/)
      assert.match((await duplicate).reason, /Duplicate/)
      assert.equal(fs.readdirSync(store).some(name => name.startsWith('local-result-')), false)
    }
    fs.writeFileSync(client, '#!/bin/sh\nexit 1\n', { mode: 0o700 })
    assert.equal((await start('bad-settings')).reason, 'switch-refused')
    assert.equal(rt.updateHold.closed, false)
    assert.equal(requestOf(JSON.parse(readFileSync(files.request)), bootId).settingsRefused, true)
    rmSync(files.request)
    fs.writeFileSync(client, '#!/bin/sh\ntest "$1" = check\n')
    const result = await start('good-settings')
    assert.equal(result.started, true)
    const request = requestOf(JSON.parse(readFileSync(files.request)), bootId)
    assert.equal(request.laneDigest, check.laneDigest)
    assert.equal(rt.updateHold.closed, true)
    if (local) {
      assert.match((await start('good-settings')).reason, /Duplicate/)
      assert.match((await start('another-request')).reason, /in progress/)
    }
  })
}
