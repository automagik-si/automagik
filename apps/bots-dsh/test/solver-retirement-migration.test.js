import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { format as formatLog } from 'node:util'
import { createRuntime } from '../index.js'
import { isWrittenSolverMethod, planSolverMigration } from '../src/host/legacy-solver.js'
import plugin from '../package.json' with { type: 'json' }
import { prepareStore, writeJsonAtomic } from '../src/host/self-update.js'
import { effectiveRoleIds } from '../src/shared/roles.js'
import { install as installStore, stateFormatProblem } from '../src/host/store.js'
import { fakeContext } from './fake-ctx.js'
import { activationIds, rosterBytes, scratch } from './fixtures/w1-format-profile.mjs'

const attachedAt = '2026-11-05T00:00:00.000Z'
const pins = {
  V: {'id': 'voice-mouth', 'version': '1.0.0', 'attachedAt': '2026-11-01T00:00:00.000Z', 'grants': ['audio-out'], 'settings': {'speed': 1.3}},
  S1: {'id': 'solver', 'version': '1.0.0', 'attachedAt': '2026-11-02T00:00:00.000Z', 'grants': ['task-start', 'route-policy']},
  S2: {'id': 'solver', 'version': '1.0.0', 'attachedAt': '2026-11-03T00:00:00.000Z', 'grants': ['route-policy']},
  O: {'id': 'orchestrator', 'version': '1.0.0', 'source': 'registry', 'attachedAt': '2026-11-04T00:00:00.000Z', 'grants': ['task-start'], 'settings': {}},
  O0: {'id': 'orchestrator', 'version': '1.0.0', 'source': 'registry', 'attachedAt': '2026-11-04T00:00:00.000Z', 'grants': []},
  X: {'unrecognizedRecord': true, 'metadata': ['keep', {'raw': 7}]},
}

const cases = [
  ['first', ['S1', 'V', 'X'], false, ['O*', 'V', 'X'], ['task-start', 'route-policy'], []],
  ['middle', ['V', 'S2', 'X'], false, ['V', 'O*', 'X'], ['route-policy'], []],
  ['last', ['X', 'V', 'S1'], false, ['X', 'V', 'O*'], ['task-start', 'route-policy'], []],
  ['duplicate', ['V', 'S1', 'X', 'S2'], false, ['V', 'O*', 'X'], ['route-policy'], ['task-start']],
  ['existing before', ['O', 'V', 'S1', 'X'], false, ['O', 'V', 'X'], ['task-start'], ['route-policy']],
  ['existing after', ['S2', 'X', 'V', 'O'], false, ['X', 'V', 'O'], [], ['task-start', 'route-policy']],
  ['existing empty', ['S1', 'V', 'O0'], false, ['V', 'O0'], [], ['task-start', 'route-policy']],
  ['marker only', [], true, ['O*'], [], []],
  ['marker with independent grant', ['V', 'O'], true, ['V', 'O'], ['task-start'], []],
]

for (const [name, input, waiting, output, grants, withheld] of cases) {
  test(`Solver stage preserves role order and decisions: ${name}`, () => {
    const roles = input.map(key => pins[key])
    const state = { bots: { solver: { roles, ...(waiting ? { waitingRole: { id: 'solver' } } : {}) } } }
    const before = structuredClone(state)
    const result = planSolverMigration(state, { attachedAt })
    const [bot] = result.bots
    const expected = output.map(key => {
      if (key === 'O*') return { id: 'orchestrator', version: '1.0.0', source: 'registry', attachedAt, grants }
      if (key === 'O' || key === 'O0') return { ...pins[key], grants }
      return pins[key]
    })
    assert.deepEqual(bot.roles, expected)
    assert.deepEqual(bot.withheld, withheld)
    assert.deepEqual(bot.remove, waiting ? ['waitingRole'] : [])
    assert.deepEqual(bot.decisions, roles.flatMap((pin, index) =>
      ['solver', 'orchestrator'].includes(pin.id) ? [{ index, pin }] : []))
    assert.deepEqual(state, before)
  })
}

for (const file of ['solver-method-history.json', 'solver-method-d1.json']) {
  test(`Frozen matcher recognizes every method in ${file}`, () => {
    const cases = JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8'))
    for (const variants of Object.values(cases)) {
      for (const method of typeof variants === 'string' ? [variants] : Object.values(variants)) {
        assert.equal(isWrittenSolverMethod(method), true)
        const custom = method + '\nMy own review instructions.'
        assert.equal(isWrittenSolverMethod(custom), false)
        const state = { bots: { generated: { instructions: method }, custom: { role: 'Solver', instructions: custom } } }
        const { bots } = planSolverMigration(state, { attachedAt })
        assert.deepEqual(bots.map(bot => [bot.id, bot.remove]), [
          ['generated', ['instructions']], ['custom', ['role']],
        ])
      }
    }
  })
}

test('source identity tracks the current migration inputs independently of stage time and revision', () => {
  const state = { revision: 1, bots: { solver: { roles: [pins.S1, pins.V] } } }
  const [{ source }] = planSolverMigration(state, { attachedAt }).bots
  state.revision++
  assert.equal(planSolverMigration(state, { attachedAt: '2026-11-06T00:00:00.000Z' }).bots[0].source, source)
  state.bots.solver.roles[1] = { ...pins.V, settings: { speed: 1.5 } }
  assert.notEqual(planSolverMigration(state, { attachedAt }).bots[0].source, source)
})

const stageId = 'w1-solver-stage-v1'
const backupFile = 'state.json.pre-solver-' + plugin.version
const oldIds = [activationIds.registry, activationIds.stack]
function assertStageActivations(home, saved, expected) {
  const positionSource = saved.positionsFrom?.source
  if (positionSource) {
    assert.equal(saved.positions, 1)
    assert.match(positionSource.file, /^state\.json\.pre-positions-/)
    const bytes = readFileSync(join(home, positionSource.file))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), positionSource.sha256)
    assert.deepEqual(JSON.parse(bytes).stateActivations, expected)
    expected = ['w1-positions-v1', ...expected].sort()
  }
  assert.deepEqual(saved.stateActivations, expected)
}

const backupsIn = home => readdirSync(home).filter(name => name.startsWith('state.json.pre-solver-'))

function pendingGuard() {
  const raw = JSON.parse(rosterBytes(2))
  delete raw.reviewGuardMigrated
  delete raw.bots.a.reviewGuard
  raw.bots.a.role = 'Solver'
  raw.bots.a.sessionId = 'chat-a'
  return Buffer.from(JSON.stringify(raw))
}

function fixture(t, bytes, services = {}) {
  const home = scratch(t)
  const path = join(home, 'state.json')
  writeFileSync(path, bytes)
  const open = () => {
    const ctx = fakeContext({ services })
    const warnings = []
    ctx.logger.warn = (...args) => warnings.push(formatLog(...args))
    ctx.workspaceRegistry = { get: () => undefined }
    const rt = createRuntime(ctx, { home, diagnosticsFile: false, github: false, updateCheck: false })
    const close = async () => { rt.dispose(); await ctx.dispose() }
    t.after(close)
    const guard = exec => ctx.listeners.get('tools/execute')[0](exec, async () => 'ran')
    return { rt, close, guard, warnings }
  }
  return { home, path, open, saved: () => JSON.parse(readFileSync(path)) }
}

for (const format of [2, 3, 4, 5]) {
  test(`automatic Solver stage backs up exact format-${format} bytes and reopens unchanged`, async t => {
    const old = format >= 4 ? oldIds : []
    const source = rosterBytes(format, { roles: [pins.S1], ...(old.length ? { stateActivations: old } : {}) })
    const f = fixture(t, source)
    const { rt, close } = f.open()
    await rt.load()
    const digest = createHash('sha256').update(source).digest('hex')
    const backup = join(f.home, backupFile)
    const bytes = readFileSync(f.path)
    const staged = f.saved()
    assert.deepEqual(readFileSync(backup), source)
    if (process.platform !== 'win32') assert.equal(statSync(backup).mode & 0o777, 0o600)
    assert.equal(staged.version, format % 2 === 0 ? 4 : 5)
    assertStageActivations(f.home, staged, [...old, stageId])
    assert.deepEqual(staged.solverMigrationV1.backups, [{ file: backupFile, sha256: digest }])
    assert.equal(staged.solverMigrationV1.bots[0].backupDigest, digest)
    assert.deepEqual(staged.solverMigrationV1.bots[0].roles[0].grants, pins.S1.grants)
    assert.deepEqual(staged.bots, JSON.parse(source).bots)
    assert.deepEqual(staged.connectors, JSON.parse(source).connectors)
    assert.match(stateFormatProblem(staged, { stateFormats: [0, 1, 2, 3, 4, 5], activations: oldIds }), /unrecognized saved state activations/)
    await close()
    const reopened = f.open()
    await reopened.rt.load()
    assert.deepEqual(reopened.rt.state.solverMigrationV1, staged.solverMigrationV1)
    assert.deepEqual(readFileSync(f.path), bytes)
    assert.deepEqual(backupsIn(f.home), [backupFile])
  })
}

for (const fault of ['file sync', 'directory sync', 'replacement', 'lock loss', 'rollback sync']) {
  test(`Solver stage leaves legacy state unacknowledged after ${fault}`, {
    skip: process.platform === 'win32' && fault !== 'file sync' && 'injects directory sync',
  }, async t => {
    const source = pendingGuard()
    const { home, path, open, saved } = fixture(t, source)
    const { rt, close, warnings } = open()
    const newer = Buffer.from(JSON.stringify({ ...JSON.parse(source), revision: 70 }) + '\n')
    const originalOpen = fs.open
    const originalWrite = fs.writeFile
    let directorySyncs = 0
    const legacyPreimages = []
    const writing = t.mock.method(fs, 'writeFile', async (file, ...args) => {
      if (file === `${path}.${process.pid}.tmp`) legacyPreimages.push(readFileSync(path))
      return originalWrite(file, ...args)
    })
    const inject = t.mock.method(fs, 'open', async (file, ...args) => {
      const handle = await originalOpen(file, ...args)
      const stageTemp = String(file).startsWith(path + '.') && String(file).endsWith('.tmp')
        && file !== `${path}.${process.pid}.tmp`
      const shouldFail = fault === 'file sync' && stageTemp
      if (shouldFail || (file === home && fault !== 'file sync')) {
        const sync = handle.sync.bind(handle)
        handle.sync = async () => {
          if (shouldFail) throw new Error('injected file sync')
          directorySyncs++
          if (directorySyncs === 1) {
            if (fault === 'replacement') {
              const replacement = path + '.external'
              writeFileSync(replacement, newer)
              renameSync(replacement, path)
            }
            if (fault === 'lock loss') unlinkSync(join(home, 'state.lock'))
            throw new Error('injected directory sync')
          }
          if (fault === 'rollback sync') throw new Error('injected rollback directory sync')
          return sync()
        }
      }
      return handle
    })
    syncBuiltinESMExports()
    try {
      await rt.load()
    } finally {
      inject.mock.restore()
      writing.mock.restore()
      syncBuiltinESMExports()
    }
    assert.ok(warnings.some(line => /Solver stage was not committed/.test(line)))
    assert.equal(rt.state.solverMigrationV1, undefined)
    assert.equal(rt.botOf('a').reviewGuard, true)
    assert.deepEqual(rt.state.bots.a.roles, JSON.parse(source).bots.a.roles)
    assert.deepEqual(readFileSync(join(home, backupFile)), source)
    if (fault === 'replacement') assert.deepEqual(readFileSync(path), newer)
    if (fault === 'lock loss') assert.ok(saved().solverMigrationV1)
    if (fault === 'rollback sync') assert.deepEqual(readFileSync(path), source)
    if (['replacement', 'lock loss', 'rollback sync'].includes(fault)) {
      assert.deepEqual(legacyPreimages, [])
      assert.match(rt.readOnly(), /activation could not be confirmed/)
      assert.equal(rt.holdsLock(), false)
    } else {
      assert.deepEqual(legacyPreimages, [source])
      assert.equal(rt.holdsLock(), true)
      assert.equal(saved().version, 2)
      assert.equal(saved().stateActivations, undefined)
      assert.equal(saved().solverMigrationV1, undefined)
      assert.equal(saved().bots.a.reviewGuard, true)
      assert.deepEqual(saved().bots.a.reviewGuardNotice, rt.botOf('a').reviewGuardNotice)
      const legacy = readFileSync(path)
      await close()
      const retry = open()
      await retry.rt.load()
      const digest = createHash('sha256').update(legacy).digest('hex')
      const nextBackup = backupFile + '-' + digest
      assert.deepEqual(retry.rt.state.solverMigrationV1.backups, [{ file: nextBackup, sha256: digest }])
      assert.deepEqual(backupsIn(home).sort(), [backupFile, nextBackup])
      assert.deepEqual(readFileSync(join(home, nextBackup)), legacy)
    }
  })
}

for (const [name, roles, ready, reason] of [
  ['first', [pins.S1, pins.V, pins.X], true],
  ['middle', [pins.V, pins.S1, pins.X], true],
  ['last', [pins.X, pins.V, pins.S1], true],
  ['Orchestrator before', [pins.O0, pins.X, pins.S1], true],
  ['Orchestrator after', [pins.V, pins.S1, pins.O], true],
  ['catalog Orchestrator', [{ ...pins.O, source: undefined }, pins.S1], false, 'orchestrator-ambiguous'],
  ['registry Solver', [{ ...pins.S1, source: 'registry' }], false, 'solver-shape'],
  ['non-string grant', [{ ...pins.S1, grants: [true] }], false, 'grant-shape'],
]) {
  test(`readable format-4 roles are preserved during staging: ${name}`, async t => {
    const raw = JSON.parse(rosterBytes(4, { roles, stateActivations: oldIds }))
    raw.bots.b.waitingRole = { id: 'solver' }
    const source = Buffer.from(JSON.stringify(raw))
    const f = fixture(t, source)
    const { rt } = f.open()
    await rt.load()
    const staged = f.saved()
    assert.deepEqual(staged.bots, raw.bots)
    assert.deepEqual(readFileSync(join(f.home, backupFile)), source)
    const [a, b] = staged.solverMigrationV1.bots
    assert.equal(b.status, 'ready')
    assert.deepEqual(b.roles[0].grants, [])
    const expected = planSolverMigration(raw, { attachedAt: a.roles?.find(pin => pin?.id === 'orchestrator')?.attachedAt }).bots[0]
    if (ready) {
      assert.equal(a.status, 'ready')
      assert.deepEqual(a.roles, expected.roles)
      assert.deepEqual(a.withheld, expected.withheld)
    } else {
      assert.deepEqual(a, { id: 'a', status: 'held', source: expected.source, reason })
    }
  })
}

for (const [format, roles] of [[2, [pins.S1, pins.S2]], [4, [pins.S1, pins.S2]], [4, [pins.O, pins.O0]]]) {
  test(`format-${format} preserves the predecessor refusal for duplicate ${roles[0].id} pins`, async t => {
    const source = rosterBytes(format, { roles, ...(format === 4 ? { stateActivations: oldIds } : {}) })
    const f = fixture(t, source)
    const { rt } = f.open()
    await rt.load()
    assert.match(rt.readOnly(), /unrecognized saved Bot role attachments/)
    assert.deepEqual(readFileSync(f.path), source)
    assert.deepEqual(backupsIn(f.home), [])
  })
}

test('an initially held-only readable team keeps its exact bytes and takes no backup', async t => {
  const source = rosterBytes(2, { roles: [{ id: 'orchestrator' }, { id: 'orchestrator' }, { id: 'solver' }] })
  const f = fixture(t, source)
  const before = statSync(f.path).mtimeMs
  const { rt, warnings } = f.open()
  await rt.load()
  assert.equal(rt.readOnly(), undefined)
  assert.equal(rt.state.solverMigrationV1, undefined)
  assert.deepEqual(readFileSync(f.path), source)
  assert.equal(statSync(f.path).mtimeMs, before)
  assert.deepEqual(backupsIn(f.home), [])
  assert.ok(warnings.some(line => /Solver staging held for Bot a: orchestrator-ambiguous/.test(line)))
})

test('Solver compare waits for sealing and restarts from the exact sealed preimage', async t => {
  const marker = 'synthetic-solver-token-29'
  const source = rosterBytes(2, { roles: [pins.S1],
    connectors: { service: { custom: { command: 'fixture-never-exec', env: { TOKEN: marker } } } },
  })
  const f = fixture(t, source, { secretSources: {} })
  const first = f.open()
  first.rt.stateWriteProof = () => 'compare'
  await first.rt.load()
  assert.equal(backupsIn(f.home).length, 0, 'compare produced a backup of the unsealed source')
  assert.ok(first.warnings.some(line => /unsealed.*service.*env.*TOKEN/i.test(line)))
  assert.ok(first.warnings.every(line => !line.includes(marker)))
  assert.ok(readFileSync(f.path).equals(source))
  assert.deepEqual(backupsIn(f.home), [])
  assert.equal(existsSync(join(f.home, 'connector-key')), false)
  assert.equal(first.rt.state.solverMigrationV1, undefined)

  first.rt.stateWriteProof = () => 'steady'
  assert.equal(await first.rt.save({ required: true, durable: true }), true)
  const sealed = readFileSync(f.path)
  assert.equal(JSON.parse(sealed).version, 3)
  assert.equal(sealed.includes(marker), false)
  await first.close()
  const historical = Buffer.from('historical backup fixture')
  writeFileSync(join(f.home, backupFile), historical, { mode: 0o600 })
  const reopened = f.open()
  await reopened.rt.load()
  const receipt = f.saved().solverMigrationV1.backups[0]
  assert.equal(receipt.sha256, createHash('sha256').update(sealed).digest('hex'))
  assert.notEqual(receipt.file, backupFile)
  assert.ok(readFileSync(join(f.home, receipt.file)).equals(sealed))
  assert.ok(readFileSync(join(f.home, backupFile)).equals(historical))
  assert.equal(f.saved().solverMigrationV1.bots[0].status, 'ready')
})

test('external replacement restages changed Bots and keeps old backup history', async t => {
  const original = rosterBytes(2, { roles: [pins.S1] })
  const f = fixture(t, original)
  const { rt } = f.open()
  await rt.load()
  const initial = f.saved()
  const install = replacement => {
    writeFileSync(f.path + '.external', replacement)
    renameSync(f.path + '.external', f.path)
    return rt.refresh()
  }
  const touched = Buffer.from(' ' + JSON.stringify(initial))
  await install(touched)
  assert.deepEqual(readFileSync(f.path), touched)
  assert.deepEqual(backupsIn(f.home), [backupFile])

  initial.bots.a.roles[0].grants = ['route-policy']
  initial.revision++
  const changed = Buffer.from(JSON.stringify(initial))
  await install(changed)
  const result = f.saved()
  const sha256 = createHash('sha256').update(changed).digest('hex')
  const second = backupFile + '-' + sha256
  assert.deepEqual(result.solverMigrationV1.backups, [...initial.solverMigrationV1.backups, { file: second, sha256 }])
  assert.deepEqual(result.solverMigrationV1.bots[0].roles[0].grants, ['route-policy'])
  assert.equal(result.solverMigrationV1.bots[0].backupDigest, sha256)
  assert.deepEqual(readFileSync(join(f.home, backupFile)), original)
  assert.deepEqual(readFileSync(join(f.home, second)), changed)

  result.bots.a.roles = []
  result.revision++
  await install(Buffer.from(JSON.stringify(result)))
  assert.deepEqual(f.saved().solverMigrationV1.bots, [])
  assertStageActivations(f.home, f.saved(), [stageId])
})

test('a reader stages only after taking over the lock', async t => {
  const source = rosterBytes(2)
  const f = fixture(t, source)
  const lock = join(f.home, 'state.lock')
  writeFileSync(lock, JSON.stringify({ pid: process.ppid, host: 'fixture-remote', token: 'holder' }))
  const reader = f.open()
  await reader.rt.load()
  assert.match(reader.rt.readOnly(), /open in another dsh/)
  assert.equal(f.saved().solverMigrationV1, undefined)
  assert.deepEqual(backupsIn(f.home), [])
  unlinkSync(lock)
  await reader.rt.refresh()
  assert.equal(reader.rt.readOnly(), undefined)
  assert.ok(f.saved().solverMigrationV1)
  assert.deepEqual(backupsIn(f.home), [backupFile])
})

test('a failing stage leaves the legacy review guard durable on normal startup and reopen', async t => {
  const source = pendingGuard()
  const f = fixture(t, source)
  const backup = join(f.home, backupFile)
  mkdirSync(backup)
  const first = f.open()
  await first.rt.load()
  const notice = first.rt.botOf('a').reviewGuardNotice
  assert.ok(first.warnings.some(line => /Solver stage was not committed.*Unsafe Bot team activation backup/.test(line)))
  assert.equal(first.rt.botOf('a').reviewGuard, true)
  assert.ok(notice.at)
  assert.equal(notice.sessionId, 'chat-a')
  await assert.rejects(first.guard({ name: 'write', callId: 'g13a-write',
    arguments: { file_path: 'a.md' }, agent: { id: 'a' } }), /review guard/)
  const legacy = readFileSync(f.path)
  assert.notDeepEqual(legacy, source)
  assert.equal(f.saved().version, 2)
  assert.equal(f.saved().stateActivations, undefined)
  assert.equal(f.saved().solverMigrationV1, undefined)
  assert.equal(f.saved().reviewGuardMigrated, true)
  assert.equal(f.saved().bots.a.reviewGuard, true)
  assert.deepEqual(f.saved().bots.a.reviewGuardNotice, notice)

  await first.close()
  const stillBlocked = f.open()
  await stillBlocked.rt.load()
  assert.deepEqual(readFileSync(f.path), legacy)
  assert.deepEqual(stillBlocked.rt.botOf('a').reviewGuardNotice, notice)
  assert.ok(stillBlocked.warnings.some(line => /Solver stage was not committed/.test(line)))
  await stillBlocked.close()
  rmdirSync(backup)

  const second = f.open()
  await second.rt.load()
  const staged = readFileSync(f.path)
  assert.deepEqual(readFileSync(backup), legacy)
  assert.ok(f.saved().solverMigrationV1)
  assert.equal(f.saved().bots.a.reviewGuard, true)
  assert.deepEqual(f.saved().bots.a.reviewGuardNotice, notice)
  await second.close()
  const third = f.open()
  await third.rt.load()
  assert.deepEqual(readFileSync(f.path), staged)
  assert.deepEqual(third.rt.botOf('a').reviewGuardNotice, notice)
  await assert.rejects(third.guard({ name: 'write', callId: 'g13a-reopen',
    arguments: { file_path: 'a.md' }, agent: { id: 'a' } }), /review guard/)
})

test('a mismatched digest-qualified backup blocks staging until an eligible restart', async t => {
  const source = rosterBytes(2)
  const f = fixture(t, source)
  const base = join(f.home, backupFile)
  const sha256 = createHash('sha256').update(source).digest('hex')
  const qualified = base + '-' + sha256
  writeFileSync(base, 'earlier exact source', { mode: 0o600 })
  writeFileSync(qualified, 'wrong bytes at the digest name', { mode: 0o600 })
  const first = f.open()
  await first.rt.load()
  assert.equal(first.rt.state.solverMigrationV1, undefined)
  assert.equal(first.rt.readOnly(), undefined)
  assert.deepEqual(readFileSync(f.path), source)
  assert.equal(readFileSync(qualified, 'utf8'), 'wrong bytes at the digest name')
  await first.close()
  unlinkSync(qualified)
  const retry = f.open()
  await retry.rt.load()
  assert.equal(readFileSync(base, 'utf8'), 'earlier exact source')
  assert.deepEqual(readFileSync(qualified), source)
  assert.deepEqual(f.saved().solverMigrationV1.backups, [{ file: backupFile + '-' + sha256, sha256 }])
})

test('version bumps reuse committed decisions and name the next changed-source backup', async t => {
  const original = rosterBytes(2, { roles: [pins.S1] })
  const home = scratch(t)
  const path = join(home, 'state.json')
  writeFileSync(path, original)
  const open = async pluginVersion => {
    const ctx = fakeContext()
    const rt = { ctx, home, statePath: path, warn() {} }
    installStore(rt, { pluginVersion })
    t.after(() => ctx.dispose())
    await rt.load()
    return { rt, close: () => ctx.dispose() }
  }
  const first = await open('1.2.3')
  const initial = readFileSync(path)
  await first.close()
  const second = await open('1.2.4')
  assert.deepEqual(readFileSync(path), initial)
  assert.deepEqual(backupsIn(home), ['state.json.pre-solver-1.2.3'])
  second.rt.state.bots.a.roles[0].grants = []
  await second.rt.save({ required: true })
  const changed = readFileSync(path)
  await second.close()
  const third = await open('1.2.4')
  const saved = third.rt.state.solverMigrationV1
  assert.deepEqual(saved.bots[0].roles[0].grants, [])
  assert.equal(saved.backups[1].file, 'state.json.pre-solver-1.2.4')
  assert.equal(saved.bots[0].backupDigest, saved.backups[1].sha256)
  assert.deepEqual(readFileSync(join(home, saved.backups[0].file)), original)
  assert.deepEqual(readFileSync(join(home, saved.backups[1].file)), changed)
})

test('three recorded grant sources carry only unanimous known capabilities', () => {
  const solver = { ...pins.S1, grants: [...pins.S1.grants, 'future-string'] }
  const { bots: [staged] } = planSolverMigration({ bots: { a: { roles: [solver, pins.O, pins.S2] } } }, { attachedAt })
  assert.deepEqual(staged.roles, [{ ...pins.O, grants: [] }])
  assert.deepEqual(staged.withheld, ['task-start', 'route-policy'])
  assert.deepEqual(staged.decisions.map(({ pin }) => pin), [solver, pins.O, pins.S2])
})

for (const fault of ['write', 'source replaced', 'live edit', 'lock lost']) {
  test(`stage backup precedes publication and ${fault} cannot replace the current bytes`, async t => {
    const source = rosterBytes(2)
    const { path, home, open } = fixture(t, source)
    const { rt } = open()
    const external = rosterBytes(2, { revision: 70, roles: [] })
    const write = fs.writeFile
    const watch = t.mock.method(fs, 'writeFile', async (target, ...args) => {
      if (String(target).startsWith(path + '.') && String(target).endsWith('.tmp')) {
        assert.deepEqual(readFileSync(join(home, backupFile)), source)
        if (fault === 'write') throw new Error('injected stage write failure')
        if (fault === 'source replaced') {
          writeFileSync(path + '.external', external)
          renameSync(path + '.external', path)
        } else if (fault === 'live edit') rt.state.bots.a.roles[0].grants = []
        else unlinkSync(join(home, 'state.lock'))
      }
      return write(target, ...args)
    })
    syncBuiltinESMExports()
    try {
      await rt.load()
      assert.equal(watch.mock.callCount() >= 1, true)
    } finally {
      watch.mock.restore()
      syncBuiltinESMExports()
    }
    assert.deepEqual(readFileSync(path), fault === 'source replaced' ? external : source)
    assert.equal(rt.state.solverMigrationV1, undefined)
    if (fault === 'live edit') assert.deepEqual(rt.state.bots.a.roles[0].grants, [])
  })
}

test('an old queued write cannot overtake staging the replacement adopted on reclaim', async t => {
  const start = rosterBytes(2, { roles: [] })
  const f = fixture(t, start)
  const { rt } = f.open()
  await rt.load()
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const mkdir = fs.mkdir
  let paused = false
  const watch = t.mock.method(fs, 'mkdir', async (path, ...args) => {
    if (path === f.home && !paused) {
      paused = true
      entered.resolve()
      await resume.promise
    }
    return mkdir(path, ...args)
  })
  syncBuiltinESMExports()
  try {
    const saving = rt.save({ required: true })
    await entered.promise
    const replace = bytes => {
      writeFileSync(f.path + '.external', bytes)
      renameSync(f.path + '.external', f.path)
    }
    replace(rosterBytes(2, { revision: 70, roles: [pins.S2] }))
    unlinkSync(join(f.home, 'state.lock'))
    const refreshing = rt.refresh()
    await new Promise(resolve => setImmediate(resolve))
    const replacement = rosterBytes(2, { revision: 71, roles: [pins.S1] })
    replace(replacement)
    resume.resolve()
    await assert.rejects(saving, { code: 'ELOCKLOST' })
    await refreshing
    assert.ok(f.saved().solverMigrationV1)
    assert.deepEqual(readFileSync(join(f.home, backupFile)), replacement)
    assert.deepEqual(f.saved().bots.a.roles, [pins.S1])
    assert.equal(await rt.save({ required: true }), true)
    assert.deepEqual(f.saved().bots.a.roles, [pins.S1])
    assert.deepEqual(backupsIn(f.home), [backupFile])
  } finally {
    resume.resolve()
    watch.mock.restore()
    syncBuiltinESMExports()
  }
})

test('deleting a staged roster leaves the protected write fence in place', async t => {
  const source = rosterBytes(2)
  const f = fixture(t, source)
  const { rt } = f.open()
  await rt.load()
  assert.ok(rt.state.solverMigrationV1)
  unlinkSync(f.path)
  await rt.refresh()
  assert.equal(rt.holdsLock(), false)
  await assert.rejects(rt.save({ required: true, durable: true }), /cannot save/)
  assert.throws(() => readFileSync(f.path), { code: 'ENOENT' })
  assert.deepEqual(readFileSync(join(f.home, backupFile)), source)
})

test('unchanged Solver inputs do not bypass saving a reclaimed guard-group repair', async t => {
  const f = fixture(t, rosterBytes(2))
  const { rt } = f.open()
  await rt.load()
  const earlier = f.saved()
  const edited = structuredClone(earlier)
  edited.revision++
  delete edited.guardGroupMigrated
  edited.bots.a.reviewGuardNotice = { at: 1, sessionId: 'a' }
  edited.rooms.group = { id: 'group', name: 'Working group', members: ['a', 'b'], admin: 'a', mode: 'everyone' }
  writeFileSync(f.path, JSON.stringify(edited))
  unlinkSync(join(f.home, 'state.lock'))
  const adopted = []
  rt.onAdopted(() => adopted.push(f.saved()))
  await rt.refresh()
  assert.equal(adopted.length, 1)
  assert.equal(adopted[0].guardGroupMigrated, true)
  assert.equal(adopted[0].bots.a.reviewGuard, undefined)
  assert.ok(adopted[0].bots.a.guardOffNotice)
  assert.deepEqual(adopted[0].solverMigrationV1, earlier.solverMigrationV1)
  assert.deepEqual(backupsIn(f.home), [backupFile])
})

test('an ordinary save after staging remains fenced on an unconfirmed directory sync', {
  skip: process.platform === 'win32' && 'injects directory sync',
}, async t => {
  const f = fixture(t, rosterBytes(2))
  const first = f.open()
  await first.rt.load()
  assert.ok(f.saved().solverMigrationV1)
  const open = fs.open
  let acknowledgements = 0
  first.rt.onSaved(() => acknowledgements++)
  const fault = t.mock.method(fs, 'open', async (path, ...args) => {
    const handle = await open(path, ...args)
    if (path === f.home) handle.sync = async () => { throw new Error('injected ordinary directory sync failure') }
    return handle
  })
  syncBuiltinESMExports()
  try {
    first.rt.state.prefs.checkpoint = 'ordinary staged-team save'
    await assert.rejects(first.rt.save({ required: true }), /injected ordinary directory sync failure/)
  } finally {
    fault.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(acknowledgements, 0)
  assert.match(first.rt.readOnly(), /activation could not be confirmed/)
  assert.equal(first.rt.holdsLock(), false)
  const published = readFileSync(f.path)
  assert.equal(f.saved().prefs.checkpoint, 'ordinary staged-team save')
  await first.rt.refresh()
  await assert.rejects(first.rt.save({ required: true }), /activation could not be confirmed/)
  assert.deepEqual(readFileSync(f.path), published)
  await first.close()
  const fresh = f.open()
  await fresh.rt.load()
  assert.equal(fresh.rt.readOnly(), undefined)
  assert.deepEqual(readFileSync(f.path), published)
  assert.deepEqual(backupsIn(f.home), [backupFile])
  assert.equal(await fresh.rt.save({ required: true }), true)
})

for (const mode of ['refresh', 'reclaim', 'failed save', 'lock loss', 'dispose']) {
  test(`required adoption save handles a concurrent replacement: ${mode}`, async t => {
    const source = mode === 'dispose' ? rosterBytes(2) : rosterBytes(2, { roles: [] })
    const f = fixture(t, source)
    const { rt, close } = f.open()
    await rt.load()
    const e1 = f.saved()
    e1.revision++
    e1.autoStamp = e1.revision
    delete e1.guardGroupMigrated
    e1.bots.a.reviewGuardNotice = { at: 1, sessionId: 'a' }
    e1.rooms.group = { id: 'group', name: 'Working group', members: ['a', 'b'], admin: 'a', mode: 'everyone' }
    e1.bots.b.name = 'E1'
    const e2 = structuredClone(e1)
    e2.revision++
    e2.autoStamp = e2.revision
    e2.bots.b.name = 'E2'
    const replace = snapshot => {
      const bytes = Buffer.from(JSON.stringify(snapshot))
      writeFileSync(f.path + '.external', bytes)
      renameSync(f.path + '.external', f.path)
      return bytes
    }
    const lock = join(f.home, 'state.lock')
    const adopted = []
    rt.onAdopted(() => adopted.push([rt.botOf('b').name, f.saved().bots.b.name]))
    const original = fs.writeFile
    let writes = 0
    let positionsWrites = 0
    let replacement
    let disposing
    const mock = t.mock.method(fs, 'writeFile', async (file, ...args) => {
      if (!String(file).startsWith(f.path + '.') || !String(file).endsWith('.tmp')) return original(file, ...args)
      if (JSON.parse(args[0]).positions === 1 && e1.positions !== 1) {
        positionsWrites++
        return original(file, ...args)
      }
      if (writes++ === 0) {
        if (mode === 'failed save') throw new Error('injected required write failure')
        replacement = replace(e2)
        if (mode === 'lock loss') writeFileSync(lock, JSON.stringify({ token: 'foreign', pid: process.ppid, host: 'fixture-remote' }))
        if (mode === 'dispose') disposing = close()
      }
      return original(file, ...args)
    })
    syncBuiltinESMExports()
    try {
      const e1Bytes = replace(e1)
      if (mode === 'reclaim') unlinkSync(lock)
      await rt.refresh()
      await disposing
      if (mode === 'failed save') assert.deepEqual(readFileSync(f.path), e1Bytes)
    } finally {
      mock.mock.restore()
      syncBuiltinESMExports()
    }
    if (mode === 'refresh' || mode === 'reclaim') {
      assert.equal(writes, 2)
      assert.equal(positionsWrites, Number(f.saved().positions === 1 && e1.positions !== 1))
      assert.deepEqual(adopted, [['E2', 'E2']])
      assert.equal(rt.botOf('b').name, 'E2')
      assert.equal(f.saved().bots.a.reviewGuard, undefined)
      assert.ok(f.saved().bots.a.guardOffNotice)
      assert.equal(await rt.save({ required: true }), true)
      assert.equal(f.saved().bots.b.name, 'E2')
      assert.deepEqual(backupsIn(f.home), [])
    } else {
      assert.deepEqual(adopted, [])
      assert.equal(writes, 1)
      if (mode !== 'failed save') {
        assert.deepEqual(readFileSync(f.path), replacement)
        assert.equal(rt.holdsLock(), false)
      }
    }
  })
}

test('retry after a version bump backs up the original bytes under the new version', {
  skip: process.platform === 'win32' && 'backup permissions are a POSIX check',
}, async t => {
  const home = scratch(t)
  const path = join(home, 'state.json')
  const original = rosterBytes(2)
  writeFileSync(path, original)
  const old = join(home, 'state.json.pre-solver-1.2.3')
  const next = join(home, 'state.json.pre-solver-1.2.4')
  const open = pluginVersion => {
    const ctx = fakeContext()
    const warnings = []
    const rt = { ctx, home, statePath: path, warn: (...args) => warnings.push(formatLog(...args)) }
    installStore(rt, { pluginVersion })
    t.after(() => ctx.dispose())
    return { rt, warnings, close: () => ctx.dispose() }
  }

  const unsafe = open('1.2.3')
  writeFileSync(old, original)
  chmodSync(old, 0o644)
  await unsafe.rt.load()
  assert.equal(statSync(old).mode & 0o777, 0o644)
  assert.equal(unsafe.rt.state.solverMigrationV1, undefined)
  assert.ok(unsafe.warnings.some(line => /Unsafe Bot team activation backup/.test(line)))
  assert.deepEqual(readFileSync(path), original)
  await unsafe.close()

  const first = open('1.2.4')
  const originalWrite = fs.writeFile
  const mock = t.mock.method(fs, 'writeFile', async (file, ...args) => {
    if (String(file).startsWith(path + '.') && String(file).endsWith('.tmp')) throw new Error('injected initial stage failure')
    return originalWrite(file, ...args)
  })
  syncBuiltinESMExports()
  try { await first.rt.load() } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(first.rt.state.solverMigrationV1, undefined)
  assert.deepEqual(readFileSync(next), original)
  assert.deepEqual(readFileSync(path), original)
  await first.close()

  const final = open('1.2.5')
  await final.rt.load()
  const [receipt] = final.rt.state.solverMigrationV1.backups
  assert.equal(receipt.file, 'state.json.pre-solver-1.2.5')
  assert.deepEqual(readFileSync(join(home, receipt.file)), original)
  assert.deepEqual(readFileSync(next), original)
  assert.deepEqual(readFileSync(old), original)
})

test('early Solver import stages only after the live trial commits', async t => {
  const root = scratch(t)
  const home = join(root, 'dest')
  const from = join(root, 'source')
  const profileDir = join(root, 'dsh', 'profiles', 'web')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(from)
  const source = rosterBytes(2)
  writeFileSync(join(from, 'state.json'), source)
  const store = prepareStore(profileDir)
  const bootId = 'fixture-import-boot'
  const runId = 'fixture-import-run'
  const stamp = new Date().toISOString()
  const env = {
    AUTOMAGIK_BOTS_HOME: home, AUTOMAGIK_SUPERVISOR_BOOT: bootId, AUTOMAGIK_SUPERVISOR_VERSION: '3.178.8',
    AUTOMAGIK_SUPERVISOR_RUN: undefined,
  }
  for (const [key, value] of Object.entries(env)) {
    const before = process.env[key]
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before })
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  const write = (name, data) => writeJsonAtomic(join(store, name), { version: 1, ...data }, { profileDir })
  const run = { bootId, runId, from: '3.178.5', to: '3.178.8', sequence: 23, startedAt: stamp, updatedAt: stamp }
  write('supervisor.json', { bootId, runId })
  write('state.json', { ...run, phase: 'health', reason: null })
  const ctx = fakeContext({ services: { profileContext: { dir: profileDir } } })
  t.after(() => ctx.dispose())
  const rt = createRuntime(ctx, { home, importHome: from })
  await rt.load()
  assert.equal(rt.updateHold.closed, true)
  assert.equal(rt.teamHealth().present, false)
  assert.equal(existsSync(rt.statePath), false)
  assert.deepEqual(existsSync(home) ? backupsIn(home) : [], [])
  assert.equal(existsSync(join(home, 'connector-key')), false)
  write('state.json', { ...run, phase: 'healthy', reason: 'health-check-finished' })
  await rt.committedUpdate()
  assert.equal(existsSync(rt.statePath), false)
  assert.deepEqual(existsSync(home) ? backupsIn(home) : [], [])
  write('current.json', { live: { version: run.to, sequence: run.sequence },
    kept: { version: run.from }, lastSequence: run.sequence })
  await rt.committedUpdate()
  const stagedBytes = readFileSync(rt.statePath)
  const stage = JSON.parse(stagedBytes)
  assert.equal(stage.version, 4)
  assertStageActivations(home, stage, [stageId])
  assert.deepEqual(stage.bots, JSON.parse(source).bots)
  assert.deepEqual(backupsIn(home), [backupFile])
  const backup = join(home, backupFile)
  assert.deepEqual(readFileSync(backup), source)
  if (process.platform !== 'win32') assert.equal(statSync(backup).mode & 0o777, 0o600)
  assert.deepEqual(stage.solverMigrationV1.bots.map(({ id, status }) => [id, status]), [['a', 'ready']])
  writeFileSync(join(from, 'state.json'), rosterBytes(2, { roles: [] }))
  await rt.committedUpdate()
  assert.deepEqual(readFileSync(rt.statePath), stagedBytes)
  assert.deepEqual(backupsIn(home), [backupFile])
  assert.deepEqual(readFileSync(backup), source)
})

test('present malformed roles hold, while absent roles remain eligible', async t => {
  const raw = JSON.parse(rosterBytes(2))
  raw.bots.a.roles = { future: ['preserve exactly'] }
  raw.bots.a.waitingRole = { id: 'solver' }
  raw.bots.b.waitingRole = { id: 'solver' }
  const bytes = Buffer.from(JSON.stringify(raw))
  const f = fixture(t, bytes)
  const { rt } = f.open()
  await rt.load()
  const [held, ready] = f.saved().solverMigrationV1.bots
  assert.deepEqual(held, { id: 'a', source: held.source, status: 'held', reason: 'solver-shape' })
  assert.equal(ready.status, 'ready')
  assert.deepEqual(f.saved().bots.a.roles, raw.bots.a.roles)
  assert.deepEqual(rt.botOf('a').roles, raw.bots.a.roles)
  assert.deepEqual(ready.roles[0].grants, [])
  assert.equal(Object.hasOwn(f.saved().bots.b, 'roles'), false)
  assert.deepEqual(readFileSync(join(f.home, backupFile)), bytes)
})

for (const roles of ['future-shape', { future: true }, null]) {
  test(`planner holds the qualifying present ${JSON.stringify(roles)} roles shape`, () => {
    const bot = { roles, waitingRole: { id: 'solver' } }
    const [hold] = planSolverMigration({ bots: { a: bot } }, { attachedAt }).bots
    assert.deepEqual(hold, { id: 'a', source: hold.source, status: 'held', reason: 'solver-shape' })
  })
}

test('an exact written method qualifies a Bot with malformed roles for a hold', () => {
  const history = JSON.parse(readFileSync(new URL('./fixtures/solver-method-history.json', import.meta.url)))
  const [hold] = planSolverMigration({
    bots: { a: { roles: null, instructions: history.fresh.combined } },
  }, { attachedAt }).bots
  assert.equal(hold.status, 'held')
  assert.equal(hold.reason, 'solver-shape')
})

test('a malformed roles hold alone leaves the roster bytes and backup directory unchanged', async t => {
  const raw = JSON.parse(rosterBytes(2))
  raw.bots.a.roles = null
  raw.bots.a.waitingRole = { id: 'solver' }
  const source = Buffer.from(JSON.stringify(raw))
  const f = fixture(t, source)
  const { rt, warnings } = f.open()
  await rt.load()
  assert.ok(warnings.some(line => /Solver staging held for Bot a: solver-shape/.test(line)))
  assert.equal(rt.botOf('a').roles, null)
  assert.equal(rt.state.solverMigrationV1, undefined)
  assert.deepEqual(readFileSync(f.path), source)
  assert.deepEqual(backupsIn(f.home), [])
})

for (const format of [0, 1, 2, 3]) {
  test(`steady format ${format} stages, saves, detaches and reopens with exact backups`, async t => {
    const source = rosterBytes(format)
    const original = JSON.parse(source)
    const f = fixture(t, source)
    const first = f.open()
    await first.rt.load()
    const stage = f.saved()
    const expected = format === 3 ? 5 : 4
    assert.equal(stage.version, expected)
    assert.equal(stage.revision, original.revision + 1 + Number(stage.positions === 1))
    assertStageActivations(f.home, stage, [stageId])
    const base = join(f.home, backupFile)
    assert.deepEqual(readFileSync(base), source)
    if (process.platform !== 'win32') assert.equal(statSync(base).mode & 0o777, 0o600)
    assert.equal(first.rt.readOnly(), undefined)
    assert.equal(first.rt.hasCommittedRole('a', 'solver'), true)
    assert.equal(first.rt.hasRole('a', 'orchestrator'), false)
    assert.equal(first.rt.roleRuntime.grantOf('a', 'task-start'), undefined)
    assert.deepEqual(effectiveRoleIds(first.rt.botOf('b'), first.rt.state.prefs), ['genie'])
    assert.equal(await first.rt.save({ required: true, durable: true }), true)
    assert.equal(f.saved().version, expected)
    assert.deepEqual(f.saved().solverMigrationV1, stage.solverMigrationV1)
    assert.deepEqual(f.saved().connectors, original.connectors)
    await first.rt.detachRole('b')
    assert.deepEqual(f.saved().bots.b.roles, [])
    await first.rt.detachRole('a')
    const detached = f.saved()
    assert.deepEqual(detached.bots.a.roles, [])
    assert.equal(detached.bots.a.reviewGuard, true)
    assert.equal(detached.version, expected)
    assert.deepEqual(detached.stateActivations, stage.stateActivations)
    assert.deepEqual(detached.connectors, original.connectors)
    const preimage = readFileSync(f.path)
    await first.close()

    const fresh = f.open()
    await fresh.rt.load()
    const reopened = f.saved()
    const digest = createHash('sha256').update(preimage).digest('hex')
    const next = backupFile + '-' + digest
    assert.deepEqual(reopened.solverMigrationV1.bots, [])
    assert.deepEqual(reopened.stateActivations, stage.stateActivations)
    assert.equal(reopened.version, expected)
    assert.deepEqual(readFileSync(join(f.home, next)), preimage)
    assert.deepEqual(readFileSync(base), source)
    assert.deepEqual(backupsIn(f.home).sort(), [backupFile, next])
  })
}
