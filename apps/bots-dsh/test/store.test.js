import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { KEY_ERROR, publishConnectorKey } from '../src/host/connectors/credential-key.js'
import { install as installSkills } from '../src/host/skill-library.js'
import { install } from '../src/host/store.js'
import { stubSkillReviewer } from './fixtures/skill-review-model.js'
import { activationIds, pins, rosterBytes, sha256 } from './fixtures/w1-format-profile.mjs'

function patch(method, replace) {
  const original = fsp[method]
  fsp[method] = replace(original)
  syncBuiltinESMExports()
  return () => {
    fsp[method] = original
    syncBuiltinESMExports()
  }
}

function patchSync(method, replace) {
  const original = fs[method]
  fs[method] = replace(original)
  syncBuiltinESMExports()
  return () => {
    fs[method] = original
    syncBuiltinESMExports()
  }
}

function host(home, saved, store = install) {
  const statePath = join(home, 'state.json')
  if (saved !== undefined) fs.writeFileSync(statePath, typeof saved === 'string' ? saved : JSON.stringify(saved))
  const warnings = []
  const disposers = []
  let disposed
  const ctx = {
    logger: { warn: (...args) => warnings.push(args) },
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  const rt = {
    ctx,
    home,
    statePath,
    autoRoomName: () => 'Room',
    retitleRoom: async () => {},
    warn: (...args) => warnings.push(args),
  }
  let attachment = new AbortController()
  rt.vaultAttachment = () => attachment
  rt.requireVault = (...args) => {
    const current = args.length === 0 ? attachment : args[0]
    if (current === undefined || current !== attachment || current.signal.aborted) {
      throw Object.assign(new Error('Install Vault and turn it on to save this.'), { code: 'bot/refused' })
    }
    return current
  }
  const vault = { off() { attachment = undefined }, on() { attachment = new AbortController() } }
  store(rt)
  const dispose = () => {
    disposed ??= Promise.all(disposers.splice(0).map(cleanup => cleanup()))
    return disposed
  }
  return { rt, home, statePath, warnings, dispose, vault }
}

function runtime(t, saved, store) {
  const home = fs.mkdtempSync(join(tmpdir(), 'ds-bot-store-'))
  const instance = host(home, saved, store)
  t.after(async () => {
    await instance.dispose()
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return instance
}

const backupsIn = home => fs.readdirSync(home)
  .filter(name => name.startsWith('state.json.broken-')).sort()
const hashName = text => {
  const digest = createHash('sha256').update(text).digest('hex').slice(0, 16)
  return `state.json.broken-${digest}`
}
// chmod 000 hides a file from its owner, which Windows and root do not honour.
const unreadableBackupUnsupported = (process.platform === 'win32' || process.getuid?.() === 0)
  && 'needs POSIX file permissions and a non-root user'

const protectedTeam = {
  version: 2, connectors: { service: { custom: { command: 'mcp', env: { TOKEN: 'fixture-store-token9' } } } },
}
const savedToken = bytes => JSON.parse(bytes).connectors.service.custom.env.TOKEN
const protectedContract = { stateFormats: [0, 1, 2, 3, 4, 5], activations: Object.values(activationIds) }
const installProtected = rt => install(rt, { contract: protectedContract })
const decoded = path => JSON.parse(fs.readFileSync(path))
const addRegistry = copy => { copy.bots.a.roles = [pins.registry] }
const addStack = copy => { copy.bots.a.roles = [pins.registry, pins.voice] }

test('exact activation backup refuses duplicate JSON members and accepts a clean retry', async t => {
  const roster = rosterBytes(2).toString()
  const nested = '"sample":[[{"label":1,"\\u006cabel":2}]]'
  for (const fields of ['"count":1,"count":2', nested]) {
    const source = roster.replace('{', '{' + fields + ',')
    const { rt, home, statePath } = runtime(t, source, installProtected)
    await rt.load()
    const before = fs.statSync(statePath)
    const entries = fs.readdirSync(home)
    await assert.rejects(rt.commitStateActivation([activationIds.registry], addRegistry, { afterWrite: assert.fail }), {
      code: 'bot/state-ambiguous',
      message: 'The saved Bot team has duplicate JSON member names. Save the team and retry.',
    })
    assert.deepEqual(fs.readdirSync(home), entries)
    const after = fs.statSync(statePath)
    for (const field of ['ino', 'mode', 'uid', 'gid', 'size', 'mtimeMs', 'ctimeMs']) {
      assert.equal(after[field], before[field], field)
    }
    assert.deepEqual(fs.readFileSync(statePath), Buffer.from(source))
    assert.deepEqual(rt.botOf('a').roles, [pins.solver])
    await rt.save({ required: true })
    const clean = fs.readFileSync(statePath)
    assert.equal(await rt.commitStateActivation([activationIds.registry], addRegistry, {
      afterWrite: data => { rt.botOf('a').roles = data.bots.a.roles },
    }), true)
    assert.deepEqual(fs.readFileSync(statePath + '.pre-roles-' + sha256(clean)), clean)
  }
})

test('Solver staging waits for an ordinary save to clear duplicate JSON members', async t => {
  const source = rosterBytes(2).toString().replace('{', '{"count":1, "count" :2,')
  const { rt, home, statePath, warnings, dispose } = runtime(t, source)
  await rt.load()
  assert.deepEqual(fs.readFileSync(statePath), Buffer.from(source))
  assert.equal(fs.readdirSync(home).some(name => name.startsWith('state.json.pre-solver-')), false)
  assert.equal(rt.state.solverMigrationV1, undefined)
  assert.ok(warnings.some(args => args.some(value => String(value).includes('duplicate JSON member names'))))

  assert.equal(await rt.save({ required: true }), true)
  const cleaned = fs.readFileSync(statePath)
  await dispose()
  const next = host(home)
  try {
    await next.rt.load()
    const [backup] = decoded(statePath).solverMigrationV1.backups
    assert.equal(backup.sha256, sha256(cleaned))
    assert.deepEqual(fs.readFileSync(join(home, backup.file)), cleaned)
  } finally {
    await next.dispose()
  }
})

test('exact activation backup preserves bytes with the same member name in sibling objects', async t => {
  const source = rosterBytes(2).toString().replace('{', '{' +
    '"sample":[{"label":"a\\"b{}[]:"},[{ "\\u006cabel" : 2 }]],')
  const { rt, statePath } = runtime(t, source, installProtected)
  await rt.load()
  const bytes = Buffer.from(source)
  assert.equal(await rt.commitStateActivation([activationIds.registry], addRegistry, {
    afterWrite: data => { rt.botOf('a').roles = data.bots.a.roles },
  }), true)
  assert.deepEqual(fs.readFileSync(statePath + '.pre-roles-' + sha256(bytes)), bytes)
})

for (const format of [2, 3]) {
  test('durable activation backs up the exact format ' + format + ' source and keeps IDs across ordinary saves', async t => {
    const { rt, home, statePath } = runtime(t, rosterBytes(format).toString(), installProtected)
    await rt.load()
    const source = fs.readFileSync(statePath)
    const backup = `${statePath}.pre-roles-${sha256(source)}`
    fs.writeFileSync(backup, 'torn', { mode: 0o600 })
    await assert.rejects(rt.commitStateActivation([activationIds.registry], addRegistry, { afterWrite: assert.fail }), /backup differs/)
    assert.deepEqual(fs.readFileSync(statePath), source)
    assert.deepEqual(rt.botOf('a').roles, [pins.solver])
    fs.writeFileSync(backup, source, { mode: 0o600 })
    await rt.commitStateActivation([activationIds.registry], addRegistry, { afterWrite: data => {
      assert.deepEqual(fs.readFileSync(backup), source)
      assert.equal(decoded(statePath).version, format + 2)
      assert.deepEqual(rt.botOf('a').roles, [pins.solver])
      rt.botOf('a').roles = data.bots.a.roles
    } })
    const first = fs.readFileSync(statePath)
    await rt.commitStateActivation([activationIds.stack], addStack, { afterWrite: data => {
      rt.botOf('a').roles = data.bots.a.roles
    } })
    assert.deepEqual(fs.readFileSync(`${statePath}.pre-roles-${sha256(first)}`), first)
    await rt.saveCopy(copy => { copy.version = 2; delete copy.stateActivations; copy.bots.a.roles = [] }, {
      afterWrite: () => { rt.botOf('a').roles = [] },
    })
    delete rt.state.stateActivations
    await rt.save()
    const saved = decoded(statePath)
    assert.equal(saved.version, format + 2)
    assert.deepEqual(saved.stateActivations, Object.values(activationIds).sort())
    assert.deepEqual(saved.bots.a.roles, [])
    if (format === 3) {
      assert.deepEqual(savedToken(fs.readFileSync(statePath)), savedToken(source))
      assert.equal(fs.existsSync(join(home, 'connector-key')), false)
    }
  })
}

test('the continuing lock holder keeps its legacy roster after the file is deleted', async t => {
  const { rt, statePath, home } = runtime(t, rosterBytes(2, { roles: [] }).toString())
  await rt.load()
  assert.equal(rt.holdsLock(), true)
  const before = structuredClone(rt.botOf('a'))
  fs.unlinkSync(statePath)
  await rt.refresh()
  assert.equal(rt.holdsLock(), true)
  assert.deepEqual(rt.botOf('a'), before)
  assert.equal(fs.existsSync(statePath), false)
  assert.equal(await rt.save({ required: true, durable: true }), true)
  assert.deepEqual(decoded(statePath).bots.a, before)
  assert.deepEqual(fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-')), [])
})

for (const discovery of ['refresh', 'save', 'takeover']) {
  test('a missing protected roster stays fenced when discovered by ' + discovery, async t => {
    const ids = [activationIds.registry]
    const source = rosterBytes(4, { roles: [pins.registry], stateActivations: ids })
    const { rt, home, statePath, dispose } = runtime(t, source.toString(), installProtected)
    await rt.load()
    let writer = rt
    if (discovery === 'takeover') {
      const reader = host(home, undefined, installProtected)
      t.after(reader.dispose)
      await reader.rt.load()
      writer = reader.rt
      await dispose()
    }
    fs.unlinkSync(statePath)
    if (discovery === 'save') await assert.rejects(writer.save({ required: true }), { code: 'ELOCKLOST' })
    else await writer.refresh()
    await writer.save()
    await assert.rejects(writer.save({ required: true }), /activation could not be confirmed/)
    assert.deepEqual(writer.state.stateActivations, ids)
    assert.equal(writer.teamHealth(), null)
    assert.equal(writer.holdsLock(), false)
    assert.deepEqual(fs.readdirSync(home), ['state.lock'])
  })
}

test('malformed or unknown format-5 IDs refuse load, reader takeover, and outside replacement before decode', async t => {
  const source = rosterBytes(3).toString()
  const { rt, home, statePath, dispose } = runtime(t, source, installProtected)
  await rt.load()
  const reader = host(home, undefined, installProtected)
  t.after(reader.dispose)
  await reader.rt.load()
  for (const ids of [['unknown'], [], [activationIds.registry, activationIds.registry], ['bad.ID']]) {
    const invalid = rosterBytes(5, { stateActivations: ids })
    fs.writeFileSync(statePath, invalid)
    await reader.rt.refresh()
    assert.equal(reader.rt.teamHealth(), null)
    assert.equal(reader.rt.botOf('a'), undefined)
    assert.equal(reader.rt.state.connectors, undefined)
    await assert.rejects(reader.rt.save({ required: true }), /unrecognized saved state activations/)
    await reader.rt.save()
    assert.deepEqual(fs.readFileSync(statePath), invalid)
  }
  await rt.refresh()
  assert.equal(rt.botOf('a'), undefined)
  await dispose()
  await reader.rt.refresh()
  assert.equal(reader.rt.teamHealth(), null)
  assert.equal(fs.existsSync(join(home, 'connector-key')), false)
  fs.writeFileSync(statePath, source)
  await reader.rt.refresh()
  assert.equal(reader.rt.botOf('a').id, 'a')
})

test('an unknown attachment source cannot borrow a committed registry activation', async t => {
  const source = rosterBytes(4, {
    roles: [{ ...pins.solver, source: 'package' }], stateActivations: [activationIds.registry],
  })
  const { rt, statePath } = runtime(t, source.toString(), installProtected)
  await rt.load()
  assert.equal(rt.botOf('a'), undefined)
  assert.match(rt.readOnly(), /unrecognized saved Bot role attachments/)
  await assert.rejects(rt.save({ required: true }), /unrecognized saved Bot role attachments/)
  assert.deepEqual(fs.readFileSync(statePath), source)
})

test('stale queued permission copies cannot replay across an activation', async t => {
  const { rt, statePath } = runtime(t, rosterBytes(2).toString(), installProtected)
  await rt.load()
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const first = rt.commitStateActivation([activationIds.registry], addRegistry, {
    beforeCommit: () => { entered.resolve(); return release.promise },
    afterWrite: data => { rt.botOf('a').roles = data.bots.a.roles },
  })
  await entered.promise
  const stale = rt.saveCopy(copy => { copy.prefs.permission = 'old copy' })
  const refused = assert.rejects(stale, /team changed/i)
  release.resolve()
  await first
  await refused
  assert.deepEqual(decoded(statePath).bots.a.roles, [pins.registry])
  assert.equal(decoded(statePath).prefs.permission, undefined)
})

test('a returned predecessor can use its own first saved legacy roster', async t => {
  const { rt, statePath, home } = runtime(t)
  let proof = 'held'
  rt.stateWriteProof = () => proof
  await rt.load()
  assert.equal(fs.existsSync(statePath), false)
  proof = 'returned'
  const canWrite = () => rt.sidecarWritable({ predecessor: true })
  // Before the first publication there is only an empty team in memory.
  assert.equal(canWrite(), false)
  const syncs = []
  let failDirectorySync = process.platform !== 'win32'
  const restore = patch('open', original => async (path, ...args) => {
    const handle = await original(path, ...args)
    const sync = handle.sync.bind(handle)
    handle.sync = async () => {
      assert.equal(canWrite(), false)
      const directory = path === home
      if (!directory) assert.ok(path.startsWith(statePath + '.'))
      syncs.push(directory ? 'directory' : 'file')
      if (directory && failDirectorySync) throw new Error('injected sync failure')
      return sync()
    }
    return handle
  })
  try {
    if (failDirectorySync) {
      await assert.rejects(rt.save(), /injected sync failure/)
      assert.deepEqual(syncs, ['file', 'directory'])
      assert.equal(canWrite(), false)
      failDirectorySync = false
      syncs.length = 0
    }
    await rt.save()
    assert.deepEqual(syncs, process.platform === 'win32' ? ['file'] : ['file', 'directory'])
  } finally { restore() }
  assert.equal(fs.existsSync(statePath), true)
  assert.equal(rt.teamHealth().present, false)
  assert.equal(canWrite(), true)
  assert.equal(rt.sidecarWritable(), false)
  proof = 'held'
  assert.equal(canWrite(), false)
  proof = 'returned'
  fs.renameSync(statePath, statePath + '.original')
  fs.writeFileSync(statePath, rosterBytes(2))
  assert.equal(canWrite(), false)
  await rt.refresh()
  assert.equal(canWrite(), false)
  await rt.save({ required: true })
  assert.equal(canWrite(), false)
})

test('a deferred migration recomputes once against the team the matching healthy verdict leaves', async t => {
  const { rt, statePath } = runtime(t, rosterBytes(2).toString(), installProtected)
  let proof = 'held'
  rt.stateWriteProof = () => proof
  await rt.load()
  const propose = t.mock.fn(copy => { copy.prefs.appliedTo = copy.bots.a.name })
  const afterWrite = t.mock.fn(data => { rt.state.prefs = data.prefs })
  const source = fs.readFileSync(statePath)
  assert.equal(await rt.commitStateActivation([activationIds.registry], propose, { retry: true, afterWrite }), false)
  assert.equal(propose.mock.callCount(), 0)
  assert.equal(rt.holdsLock(), true)
  assert.equal(rt.readOnly(), undefined)
  assert.deepEqual(rt.teamHealth(), { present: true, revision: JSON.parse(source).revision, bots: 2 })
  assert.deepEqual(rt.botOf('a').roles, [pins.solver])
  proof = 'returned'
  await rt.committedUpdate()
  assert.deepEqual(fs.readFileSync(statePath), source)
  const replacement = JSON.parse(source)
  replacement.bots.a.name = 'Restored Fixture'
  fs.writeFileSync(statePath, JSON.stringify(replacement))
  proof = 'steady'
  await rt.committedUpdate()
  await rt.committedUpdate()
  assert.equal(afterWrite.mock.callCount(), 1)
  assert.equal(propose.mock.callCount(), 1)
  assert.equal(decoded(statePath).prefs.appliedTo, 'Restored Fixture')
})

test('a protected activation that needs a new key in memory retries when the trial commits', async t => {
  const source = rosterBytes(2)
  const { rt, home, statePath } = runtime(t, source.toString(), installProtected)
  let safe = false
  rt.stateWriteProof = ({ compare } = {}) => safe ? 'steady' : compare ? 'compare' : 'held'
  await rt.load()
  rt.state.connectors = structuredClone(protectedTeam.connectors)
  const afterWrite = t.mock.fn(data => { rt.botOf('a').roles = data.bots.a.roles })

  assert.equal(await rt.commitStateActivation([activationIds.registry], addRegistry, { retry: true, afterWrite }), false)
  assert.equal(fs.existsSync(join(home, 'connector-key')), false)
  assert.deepEqual(fs.readFileSync(statePath), source)
  assert.equal(afterWrite.mock.callCount(), 0)

  safe = true
  await rt.committedUpdate()
  assert.equal(afterWrite.mock.callCount(), 1)
  const saved = fs.readFileSync(statePath)
  assert.equal(JSON.parse(saved).version, 5)
  assert.equal(savedToken(saved).enc, 'v1')
  assert.deepEqual(fs.readFileSync(statePath + '.pre-roles-' + sha256(source)), source)
})

test('a protected activation with unsealed source bytes waits for a separate authorized save', async t => {
  const source = JSON.parse(rosterBytes(2))
  source.connectors = structuredClone(protectedTeam.connectors)
  const { rt, home, statePath } = runtime(t, source, installProtected)
  let safe = false
  rt.stateWriteProof = ({ compare } = {}) => safe ? 'steady' : compare ? 'compare' : 'held'
  const key = join(home, 'connector-key')
  const afterWrite = t.mock.fn(data => { rt.botOf('a').roles = data.bots.a.roles })
  const activate = () => rt.commitStateActivation([activationIds.registry], addRegistry, { retry: true, afterWrite })
  await assert.rejects(activate(), { code: 'bot/credentials-unsealed' })
  assert.equal(fs.existsSync(key), false)
  assert.equal(decoded(statePath).version, 2)
  assert.equal(afterWrite.mock.callCount(), 0)
  safe = true
  await rt.committedUpdate()
  assert.equal(afterWrite.mock.callCount(), 0)
  await assert.rejects(activate(), { code: 'bot/credentials-unsealed' })
  await rt.save({ required: true, durable: true })
  assert.equal(decoded(statePath).version, 3)
  assert.equal(await activate(), true)
  assert.equal(afterWrite.mock.callCount(), 1)
  assert.equal(decoded(statePath).version, 5)
  assert.equal(savedToken(fs.readFileSync(statePath)).enc, 'v1')
})

test('a general save cannot initialize a key even with activation comparison', async t => {
  const { rt, home, statePath } = runtime(t, { version: 2 })
  await rt.load()
  let safe = false
  rt.stateWriteProof = ({ compare } = {}) => safe ? 'steady' : compare ? 'compare' : 'held'
  const path = join(home, 'connector-key')
  rt.state.connectors = protectedTeam.connectors
  await assert.rejects(rt.save({ required: true }), { message: KEY_ERROR })
  assert.equal(fs.existsSync(path), false)
  assert.equal(decoded(statePath).connectors, undefined)
  safe = true
  await rt.save({ required: true })
  assert.equal(decoded(statePath).version, 3)
  assert.equal(savedToken(fs.readFileSync(statePath)).enc, 'v1')
})

test('lock loss after backup refuses publication and a fresh writer can retry', async t => {
  const { rt, home, statePath } = runtime(t, rosterBytes(2).toString(), installProtected)
  await rt.load()
  const source = fs.readFileSync(statePath)
  let published = false
  await assert.rejects(rt.commitStateActivation([activationIds.registry], addRegistry, {
    beforeCommit: () => {
      assert.deepEqual(fs.readFileSync(`${statePath}.pre-roles-${sha256(source)}`), source)
      fs.unlinkSync(join(home, 'state.lock'))
    },
    afterWrite: () => { published = true },
  }), { code: 'ELOCKLOST' })
  assert.equal(published, false)
  assert.deepEqual(fs.readFileSync(statePath), source)
  await rt.refresh()
  assert.equal(await rt.commitStateActivation([activationIds.registry], addRegistry, {
    afterWrite: data => { rt.botOf('a').roles = data.bots.a.roles },
  }), true)
})

for (const where of ['file', 'directory']) {
  test('activation sync failure at the ' + where + ' cannot publish authority', async t => {
    const { rt, home, statePath } = runtime(t, rosterBytes(2).toString(), installProtected)
    await rt.load()
    const source = fs.readFileSync(statePath)
    const restore = patch('open', original => async (path, ...args) => {
      const handle = await original(path, ...args)
      const hits = where === 'directory' ? path === home : String(path).startsWith(statePath + '.')
      if (hits) handle.sync = async () => { throw new Error('injected sync failure') }
      return handle
    })
    const afterWrite = t.mock.fn()
    try {
      await assert.rejects(rt.commitStateActivation([activationIds.registry], addRegistry, { afterWrite }), /injected sync failure/)
    } finally { restore() }
    assert.equal(afterWrite.mock.callCount(), 0)
    assert.deepEqual(rt.botOf('a').roles, [pins.solver])
    if (where === 'file') {
      assert.deepEqual(fs.readFileSync(statePath), source)
    } else {
      assert.equal(decoded(statePath).version, 4)
      assert.equal(rt.teamHealth(), null)
      assert.equal(rt.holdsLock(), false)
      await assert.rejects(rt.save({ required: true }), /could not be confirmed/)
    }
  })
}

test('encrypted teams are admitted only by readers that support their format', async (t) => {
  const { rt, home, statePath, dispose } = runtime(t, protectedTeam)
  await rt.load()
  await rt.save()
  await dispose()
  const bytes = fs.readFileSync(statePath)
  assert.equal(JSON.parse(bytes).version, 3)
  assert.equal(savedToken(bytes).enc, 'v1')

  const hook = registerHooks({ resolve(specifier, context, next) {
    if (specifier === './update-contract.json' && context.parentURL?.endsWith('store.js?older-reader')) {
      return { url: 'data:application/json,{"stateFormats":[0,1,2]}', format: 'json', shortCircuit: true }
    }
    return next(specifier, context)
  } })
  let older
  try { older = await import('../src/host/store.js?older-reader') } finally { hook.deregister() }
  const peer = host(home, undefined, older.install)
  try {
    await peer.rt.load()
    assert.match(peer.rt.readOnly(), /saved by a newer Omni/)
    assert.equal(peer.rt.state.connectors, undefined)
    await peer.rt.save()
    assert.deepEqual(fs.readFileSync(statePath), bytes)
  } finally { await peer.dispose() }
})

test('key publication uses the verified writer and a complete exclusive file', async (t) => {
  const { rt, home, statePath, warnings } = runtime(t, protectedTeam)
  const key = join(home, 'connector-key')
  fs.writeFileSync(join(home, 'state.lock'), JSON.stringify({ token: 'writer', host: hostname(), pid: process.ppid }))
  await rt.load()
  assert.equal(fs.existsSync(key), false)
  fs.unlinkSync(join(home, 'state.lock'))
  await rt.refresh()
  let attempt = 0
  const winner = Buffer.alloc(32, 9)
  const restore = patchSync('linkSync', original => (temp, path) => {
    if (path !== key) return original(temp, path)
    attempt += 1
    assert.equal(fs.readFileSync(temp).length, 32)
    if (attempt <= 2) throw Object.assign(new Error('synthetic publication interruption'), { code: 'EIO' })
    fs.writeFileSync(key, winner, { flag: 'wx', mode: 0o600 })
    return original(temp, path)
  })
  try {
    await rt.save()
    assert.equal(JSON.parse(fs.readFileSync(statePath)).version, 2)
    assert.equal(fs.existsSync(key), false)
    assert.deepEqual(fs.readdirSync(home).filter(name => name.startsWith('connector-key')), [])
    await rt.save()
    assert.equal(warnings.filter(args => args.some(arg => String(arg).includes('Could not encrypt the connector credentials'))).length, 1)
    await rt.save()
    assert.deepEqual(fs.readFileSync(key), winner)
    assert.equal(savedToken(fs.readFileSync(statePath)).kid, createHash('sha256').update(winner).digest('hex').slice(0, 16))
    assert.deepEqual(fs.readdirSync(home).filter(name => name.startsWith('connector-key')), ['connector-key'])
  } finally { restore() }
})

test('connector keys are admitted only as private regular files with complete key bytes', async (t) => {
  const { rt, home, statePath, warnings } = runtime(t, protectedTeam)
  const key = join(home, 'connector-key')
  fs.mkdirSync(key)
  await rt.load()
  assert.equal(JSON.parse(fs.readFileSync(statePath)).version, 2)
  assert.equal(fs.statSync(key).isDirectory(), true)
  fs.rmdirSync(key)
  fs.writeFileSync(key, 'incomplete', { mode: 0o600 })
  await rt.save()
  assert.equal(JSON.parse(fs.readFileSync(statePath)).version, 2)
  assert.equal(fs.readFileSync(key, 'utf8'), 'incomplete')
  fs.unlinkSync(key)
  if (process.platform !== 'win32') {
    const other = join(home, 'other')
    fs.writeFileSync(other, Buffer.alloc(32), { mode: 0o600 })
    fs.symlinkSync(other, key)
    await rt.save()
    assert.equal(JSON.parse(fs.readFileSync(statePath)).version, 2)
    assert.equal(fs.lstatSync(key).isSymbolicLink(), true)
    fs.unlinkSync(key)
    fs.writeFileSync(key, Buffer.alloc(32), { mode: 0o644 })
    fs.chmodSync(key, 0o644)
    await rt.save()
    assert.equal(JSON.parse(fs.readFileSync(statePath)).version, 2)
    fs.chmodSync(key, 0o600)
  }
  await rt.save()
  assert.equal(savedToken(fs.readFileSync(statePath)).enc, 'v1')
  assert.equal(warnings.filter(args => args.some(arg => String(arg).includes('Could not encrypt the connector credentials'))).length, 1)
})

test('an encrypted snapshot commits with the same key it used', async (t) => {
  const { rt, home, statePath } = runtime(t, protectedTeam)
  await rt.load()
  const key = join(home, 'connector-key')
  const originalKey = fs.readFileSync(key)
  const bytes = fs.readFileSync(statePath)
  const restore = patch('writeFile', original => async (path, ...args) => {
    await original(path, ...args)
    if (path === `${statePath}.${process.pid}.tmp`) {
      fs.unlinkSync(key)
      fs.writeFileSync(key, Buffer.alloc(32, 5), { mode: 0o600 })
    }
  })
  try {
    await assert.rejects(rt.save(), /Could not encrypt the connector credentials/)
    assert.deepEqual(fs.readFileSync(statePath), bytes)
  } finally { restore() }
  await rt.save()
  assert.deepEqual(savedToken(fs.readFileSync(statePath)), savedToken(bytes))
  fs.writeFileSync(key, originalKey)
  await rt.save()
  assert.notEqual(savedToken(fs.readFileSync(statePath)).iv, savedToken(bytes).iv)
})

test('queued permission copies preserve the newer encrypted connector snapshot', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  const add = (state) => { state.connectors = structuredClone(protectedTeam.connectors) }
  let envelope
  let addedRevision
  const connectorWrite = rt.saveCopy(add, { afterWrite: () => {
    add(rt.state)
    const saved = fs.readFileSync(statePath)
    envelope = savedToken(saved)
    addedRevision = JSON.parse(saved).revision
    fs.unlinkSync(join(home, 'connector-key'))
  } })
  const permissionWrite = rt.saveCopy(copy => { copy.prefs.permission = 'new permission' })
  await connectorWrite
  await permissionWrite
  const saved = fs.readFileSync(statePath)
  assert.equal(envelope.enc, 'v1')
  assert.deepEqual(savedToken(saved), envelope)
  assert.equal(JSON.parse(saved).prefs.permission, 'new permission')
  assert.ok(JSON.parse(saved).revision > addedRevision)
})

test('reclaim backups protect connector credentials and keep the pending team until saved', async (t) => {
  const { rt, home, statePath } = runtime(t, protectedTeam)
  await rt.load()
  rt.state.prefs.marker = 'our team'
  fs.writeFileSync(statePath, JSON.stringify({ version: 2, revision: 900, prefs: { marker: 'outside edit' } }))
  fs.unlinkSync(join(home, 'state.lock'))
  const restore = patch('writeFile', original => async (path, ...args) => {
    if (String(path).startsWith(`${statePath}.replaced-`)) throw Object.assign(new Error('synthetic write failure'), { code: 'EACCES' })
    return original(path, ...args)
  })
  try {
    await assert.rejects(rt.refresh(), { code: 'EACCES' })
    assert.equal(rt.state.prefs.marker, 'our team')
  } finally { restore() }
  await rt.refresh()
  assert.equal(rt.state.prefs.marker, 'outside edit')
  const backup = fs.readdirSync(home).find(name => name.startsWith('state.json.replaced-'))
  const bytes = fs.readFileSync(join(home, backup), 'utf8')
  assert.equal(JSON.parse(bytes).prefs.marker, 'our team')
  assert.equal(savedToken(bytes).enc, 'v1')
  assert.equal(bytes.includes(protectedTeam.connectors.service.custom.env.TOKEN), false)
})

test('reclaim waits for a key before copying pending legacy credentials', async (t) => {
  const { rt, home, statePath } = runtime(t, protectedTeam)
  const key = join(home, 'connector-key')
  fs.writeFileSync(key, 'unusable key', { mode: 0o600 })
  await rt.load()
  const clear = protectedTeam.connectors.service.custom.env.TOKEN
  assert.equal(savedToken(fs.readFileSync(statePath)), clear)
  rt.state.prefs.marker = 'our edits'
  const outside = JSON.stringify({ version: 2, revision: 900, prefs: { marker: 'outside edit' } })
  fs.writeFileSync(statePath, outside)
  fs.unlinkSync(join(home, 'state.lock'))
  const adopted = []
  rt.onLockGained(() => adopted.push(rt.state.prefs.marker))
  const backups = () => fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-'))
  await assert.rejects(rt.refresh(), { message: KEY_ERROR })
  assert.deepEqual(backups(), [])
  assert.equal(fs.readFileSync(statePath, 'utf8'), outside)
  assert.equal(rt.state.prefs.marker, 'our edits')
  assert.equal(rt.state.connectors.service.custom.env.TOKEN, clear)
  assert.deepEqual(adopted, [])

  fs.unlinkSync(key)
  await rt.refresh()
  assert.equal(rt.state.prefs.marker, 'outside edit')
  assert.equal(fs.readFileSync(statePath, 'utf8'), outside)
  assert.deepEqual(adopted, ['outside edit'])
  assert.equal(backups().length, 1)
  const bytes = fs.readFileSync(join(home, backups()[0]), 'utf8')
  assert.equal(bytes.includes(clear), false)
  assert.equal(savedToken(bytes).enc, 'v1')
  assert.equal(JSON.parse(bytes).prefs.marker, 'our edits')
})

test('reclaim with Vault off keeps plaintext credentials out of the recovery copy until Vault is back', async t => {
  const { rt, home, statePath, vault } = runtime(t, protectedTeam)
  const key = join(home, 'connector-key')
  const clear = protectedTeam.connectors.service.custom.env.TOKEN
  vault.off()
  await rt.load()
  assert.equal(savedToken(fs.readFileSync(statePath)), clear)
  rt.state.prefs.marker = 'our edits'
  const outside = JSON.stringify({ version: 2, revision: 900, prefs: { marker: 'outside edit' } })
  fs.writeFileSync(statePath, outside)
  fs.unlinkSync(join(home, 'state.lock'))

  const backups = () => fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-'))
  await assert.rejects(rt.refresh(), { message: KEY_ERROR })
  assert.deepEqual(backups(), [])
  assert.equal(fs.readFileSync(statePath, 'utf8'), outside)
  assert.equal(rt.state.prefs.marker, 'our edits')
  assert.equal(rt.state.connectors.service.custom.env.TOKEN, clear)
  assert.equal(fs.existsSync(key), false)

  vault.on()
  await rt.refresh()
  assert.equal(rt.state.prefs.marker, 'outside edit')
  assert.equal(backups().length, 1)
  const bytes = fs.readFileSync(join(home, backups()[0]), 'utf8')
  assert.equal(bytes.includes(clear), false)
  assert.equal(savedToken(bytes).enc, 'v1')
  assert.equal(JSON.parse(bytes).prefs.marker, 'our edits')
})

test('the original recovery bytes are retained when a connector state document cannot be read', async (t) => {
  const bytes = JSON.stringify(protectedTeam).slice(0, -1)
  const { rt, home, statePath } = runtime(t, bytes)
  await rt.load()
  assert.equal(fs.existsSync(join(home, 'connector-key')), false)
  assert.deepEqual(backupsIn(home), [hashName(bytes)])
  assert.equal(fs.readFileSync(join(home, hashName(bytes)), 'utf8'), bytes)
  assert.equal(fs.readFileSync(statePath, 'utf8'), bytes)
})

test('a failed state write rejects and leaves the saved file unchanged', async (t) => {
  const { rt, statePath } = runtime(t)
  await rt.load()
  await rt.save()
  const original = fs.readFileSync(statePath)
  fs.mkdirSync(`${statePath}.${process.pid}.tmp`)
  rt.state.prefs.marker = 'not saved'
  await assert.rejects(rt.save(), { code: 'EISDIR' })
  assert.deepEqual(fs.readFileSync(statePath), original)
})

test('a failed migration write warns but load() still resolves', async (t) => {
  const { rt, statePath, warnings } = runtime(t, { version: 1, mainBotId: 'chief', bots: { chief: { id: 'chief', name: 'Omni' } } })
  // The migrated team's first write fails: a directory takes the temp file's path.
  fs.mkdirSync(`${statePath}.${process.pid}.tmp`)
  await rt.load()
  assert.equal(rt.readOnly(), undefined)
  assert.ok(warnings.some(args => /saving the migrated Bot team failed/.test(String(args))))
  // Once the disk is free the next save() writes the migrated state.
  fs.rmSync(`${statePath}.${process.pid}.tmp`, { recursive: true })
  await rt.save()
  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  assert.equal(saved.mainBotId, undefined)
  assert.ok(saved.mainBotIds.includes('chief'))
})

test('a failed state rename rejects and preserves the saved file', async (t) => {
  const { rt, statePath } = runtime(t)
  await rt.load()
  await rt.save()
  const original = fs.readFileSync(statePath)
  const restore = patch('rename', originalRename => async (from, to) => {
    if (to === statePath) throw Object.assign(new Error('synthetic rename failure'), { code: 'ENOSPC' })
    return originalRename(from, to)
  })
  try {
    rt.state.prefs.marker = 'not saved'
    await assert.rejects(rt.save(), { code: 'ENOSPC' })
    assert.deepEqual(fs.readFileSync(statePath), original)
  } finally {
    restore()
  }
})

test('malformed state is backed up before a later save', async (t) => {
  const original = '{"version":1,'
  const { rt, home, statePath } = runtime(t, original)
  const bytes = fs.readFileSync(statePath)
  await rt.load()
  assert.deepEqual(fs.readFileSync(statePath), bytes,
    'the corrupt file is left in place after its backup')
  const backups = backupsIn(home)
  assert.equal(backups.length, 1)
  assert.equal(fs.readFileSync(join(home, backups[0]), 'utf8'), original)
  rt.state.prefs.marker = 'recovered'
  await rt.save()
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'recovered')
})

test('malformed state stays read-only when its backup cannot be copied', async (t) => {
  const original = '{"version":1,'
  const { rt, statePath } = runtime(t, original)
  const restore = patchSync('copyFileSync', () => () => {
    throw Object.assign(new Error('synthetic copy failure'), { code: 'EACCES' })
  })
  try {
    await rt.load()
    assert.match(rt.readOnly(), /could not be read/)
    rt.state.prefs.marker = 'not saved'
    await rt.save()
    assert.equal(fs.readFileSync(statePath, 'utf8'), original)
    assert.deepEqual(fs.readdirSync(rt.home).filter(name => name.startsWith('state.json.broken-')), [])
  } finally {
    restore()
  }
})

test('a non-object root is copied byte for byte before any rewrite', async (t) => {
  for (const original of ['[]', 'null', '5', '"x"', '[1,2]']) {
    const { rt, home, statePath, warnings } = runtime(t, original)
    const bytes = fs.readFileSync(statePath)
    await rt.load()
    assert.deepEqual(fs.readFileSync(statePath), bytes,
      `${original} is left in place right after load`)
    const backups = backupsIn(home)
    assert.equal(backups.length, 1, `${original} is set aside`)
    const copied = fs.readFileSync(join(home, backups[0]))
    assert.deepEqual(copied, bytes, `${original} is copied byte for byte`)
    const refused = warnings.some(([, , error]) => /not an object/.test(String(error)))
    assert.ok(refused, `${original} is refused`)
    assert.equal(Array.isArray(rt.state), false, `${original} never becomes the team`)
    assert.equal(typeof rt.state, 'object')
    assert.notEqual(rt.state, null)
    assert.equal(Object.hasOwn(rt.state, '0'), false, `${original} is not merged into the team`)
    assert.equal(rt.state.version, 2, `${original} is replaced by the current format`)
  }
})

test('a non-object state stays read-only when its backup cannot be copied', async (t) => {
  const original = '[]'
  const { rt, home, statePath } = runtime(t, original)
  const restore = patchSync('copyFileSync', () => () => {
    throw Object.assign(new Error('synthetic copy failure'), { code: 'EACCES' })
  })
  try {
    await rt.load()
    assert.match(rt.readOnly(), /could not be read \(EACCES\)/)
    rt.state.prefs.marker = 'not saved'
    await rt.save()
    assert.equal(fs.readFileSync(statePath, 'utf8'), original)
    assert.deepEqual(fs.readdirSync(home).filter(name => name.startsWith('state.json.broken-')), [])
  } finally {
    restore()
  }
})

test('a restart with the same corrupt bytes reuses its one backup', async (t) => {
  const original = '{"version":1,'
  const first = runtime(t, original)
  await first.rt.load()
  await first.dispose()
  const backup = hashName(original)
  assert.deepEqual(backupsIn(first.home), [backup], 'the backup is named from the content hash')
  assert.equal(fs.readFileSync(join(first.home, 'state.json'), 'utf8'), original,
    'the first load left it')
  const kept = fs.statSync(join(first.home, backup))
  const second = host(first.home)
  try {
    await second.rt.load()
    assert.equal(second.rt.readOnly(), undefined, 'the reused backup keeps the team writable')
    const warned = second.warnings.map(args => args.map(String).join(' '))
    assert.ok(warned.some(line => line.includes('backed up as')), 'the reuse is still warned')
  } finally {
    await second.dispose()
  }
  assert.deepEqual(backupsIn(first.home), [backup], 'the same bytes add no second backup')
  const again = fs.statSync(join(first.home, backup))
  assert.equal(again.ino, kept.ino, 'the copy is reused, not rewritten')
  assert.equal(again.mtimeMs, kept.mtimeMs)
  assert.equal(fs.readFileSync(join(first.home, backup), 'utf8'), original)
})

test('a different corrupt content adds its own backup', async (t) => {
  const firstBytes = '{"version":1,'
  const first = runtime(t, firstBytes)
  await first.rt.load()
  await first.dispose()
  const secondBytes = '[1,2]'
  const second = host(first.home, secondBytes)
  try {
    await second.rt.load()
  } finally {
    await second.dispose()
  }
  const backups = backupsIn(first.home)
  assert.deepEqual(backups, [hashName(firstBytes), hashName(secondBytes)].sort(),
    'each backup is named from its own content')
  const kept = backups.map(name => fs.readFileSync(join(first.home, name), 'utf8')).sort()
  assert.deepEqual(kept, [firstBytes, secondBytes].sort())
})

test('a huge string root is sliced in the set-aside warning', async (t) => {
  const root = JSON.stringify('x'.repeat(4096))
  const { rt, statePath, warnings } = runtime(t, root)
  const bytes = fs.readFileSync(statePath)
  await rt.load()
  assert.deepEqual(fs.readFileSync(statePath), bytes, 'the corrupt file is left where it was')
  const error = warnings.map(args => String(args[2])).find(text => /not an object/.test(text))
  assert.ok(error, 'the refusal is warned')
  assert.match(error, /the saved team is "x{31}…, not an object/)
  assert.equal(error.includes('x'.repeat(32)), false, 'the whole root is not in the warning')
  assert.ok(error.length < 120, 'the warning keeps only a short prefix')
})

test('a deeply nested array root is set aside without serializing it', async (t) => {
  const original = `${'['.repeat(10000)}1${']'.repeat(10000)}`
  const { rt, home, statePath } = runtime(t, original)
  const bytes = fs.readFileSync(statePath)
  await rt.load()
  assert.deepEqual(fs.readFileSync(statePath), bytes, 'the corrupt file is left in place')
  const backups = backupsIn(home)
  assert.deepEqual(backups, [hashName(original)], 'the deep list is set aside')
  assert.deepEqual(fs.readFileSync(join(home, backups[0])), bytes)
  assert.equal(rt.readOnly(), undefined)
})

test('an incomplete earlier backup is not reused', async (t) => {
  const original = '[1,2]'
  const { rt, home, statePath, warnings } = runtime(t, original)
  const backup = join(home, hashName(original))
  fs.writeFileSync(backup, '[1')
  await rt.load()
  assert.match(rt.readOnly(), /could not be read \(the set-aside backup is incomplete\)/)
  assert.equal(fs.readFileSync(statePath, 'utf8'), original, 'the original bytes stay in place')
  assert.equal(fs.readFileSync(backup, 'utf8'), '[1', 'the earlier copy is kept for inspection')
  assert.ok(warnings.some(([, , error]) => /not an object/.test(String(error))))
  await rt.save()
  assert.equal(fs.readFileSync(statePath, 'utf8'), original,
    'a read-only team does not overwrite it')
})

test('a torn earlier backup is logged as incomplete, not as a failed copy', async (t) => {
  const original = '{"version":1,'
  const { rt, home, warnings } = runtime(t, original)
  const backup = join(home, hashName(original))
  fs.writeFileSync(backup, '{"version":1,"revision":901}')
  await rt.load()
  const lines = warnings.map(args => args.map(String).join(' '))
  assert.ok(lines.some(line => line.includes('the set-aside backup is incomplete')),
    'the log names the torn copy')
  assert.equal(lines.some(line => line.includes('backup failed')), false,
    'no copy failure is reported for EEXIST')
  assert.match(rt.readOnly(), /could not be read \(the set-aside backup is incomplete\)/)
  assert.doesNotMatch(rt.readOnly(), /unreadable: /)
  assert.equal(fs.readFileSync(backup, 'utf8'), '{"version":1,"revision":901}',
    'the torn copy is kept for inspection')
})

test('an unreadable earlier backup is named with its read error', { skip: unreadableBackupUnsupported }, async (t) => {
  const original = '{"version":1,'
  const { rt, home, warnings } = runtime(t, original)
  const backup = join(home, hashName(original))
  fs.writeFileSync(backup, '{"version":1,"revision":901}')
  fs.chmodSync(backup, 0o000)
  try {
    await rt.load()
    const lines = warnings.map(args => args.map(String).join(' '))
    assert.ok(lines.some(line => /the set-aside backup is unreadable: EACCES/.test(line)),
      'the log names the unreadable backup and its code')
    assert.equal(lines.join('\n').includes('incomplete'), false,
      'the unreadable case is not called incomplete')
    assert.match(rt.readOnly(), /the set-aside backup is unreadable: EACCES/)
    assert.equal(rt.readOnly().includes('incomplete'), false,
      'the read-only message is not the incomplete one')
  } finally {
    fs.chmodSync(backup, 0o600)
  }
})

test('a complete earlier backup is reused and the team stays writable', async (t) => {
  const original = '{"version":1,'
  const { rt, home, warnings } = runtime(t, original)
  const backup = join(home, hashName(original))
  fs.writeFileSync(backup, original)
  const kept = fs.statSync(backup)
  await rt.load()
  assert.equal(rt.readOnly(), undefined, 'the reused backup does not make the team read-only')
  const lines = warnings.map(args => args.map(String).join(' '))
  assert.ok(lines.some(line => line.includes('backed up as') && line.includes(backup)),
    'the log reports the existing copy')
  assert.equal(lines.some(line => line.includes('backup failed')), false)
  const again = fs.statSync(backup)
  assert.equal(again.ino, kept.ino, 'the copy is reused, not rewritten')
  assert.equal(again.mtimeMs, kept.mtimeMs)
  assert.equal(fs.readFileSync(backup, 'utf8'), original)
})

test('a torn earlier backup keeps the team read-only and the corrupt file byte for byte', async (t) => {
  const original = '{"version":1,'
  const { rt, home, statePath } = runtime(t, original)
  fs.writeFileSync(join(home, hashName(original)), '{"version":1,"revision":901}')
  const before = fs.readFileSync(statePath)
  await rt.load()
  assert.match(rt.readOnly(), /the set-aside backup is incomplete/)
  rt.state.prefs.marker = 'not saved'
  await rt.save()
  assert.deepEqual(fs.readFileSync(statePath), before, 'the corrupt file is not rewritten')
})

test('an unreadable earlier backup keeps the team read-only and the corrupt file byte for byte', { skip: unreadableBackupUnsupported }, async (t) => {
  const original = '{"version":1,'
  const { rt, home, statePath } = runtime(t, original)
  const backup = join(home, hashName(original))
  fs.writeFileSync(backup, '{"version":1,"revision":901}')
  fs.chmodSync(backup, 0o000)
  const before = fs.readFileSync(statePath)
  try {
    await rt.load()
    assert.match(rt.readOnly(), /the set-aside backup is unreadable: EACCES/)
    rt.state.prefs.marker = 'not saved'
    await rt.save()
    assert.deepEqual(fs.readFileSync(statePath), before, 'the corrupt file is not rewritten')
  } finally {
    fs.chmodSync(backup, 0o600)
  }
})

test('older timestamp backups are left untouched', async (t) => {
  const original = '{"version":1,'
  const { rt, home } = runtime(t, original)
  const older = join(home, 'state.json.broken-1700000000000')
  fs.writeFileSync(older, 'kept from an older version')
  const before = fs.statSync(older)
  await rt.load()
  assert.equal(fs.readFileSync(older, 'utf8'), 'kept from an older version')
  const after = fs.statSync(older)
  assert.equal(after.ino, before.ino)
  assert.equal(after.mtimeMs, before.mtimeMs)
  assert.deepEqual(backupsIn(home), ['state.json.broken-1700000000000', hashName(original)].sort())
})

test('a real file saved before the version stamp is read, migrated, and written with the current version', async (t) => {
  // The bytes an older Omni wrote: no version key at all.
  const older = '{"revision":7,"mainBotId":"chief","bots":{"chief":{"id":"chief","name":"Omni"}},"rooms":{},"exchanges":[],"exchangeTurns":{},"questions":{}}'
  const { rt, statePath } = runtime(t, older)
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).version, undefined, 'the fixture predates the stamp')
  await rt.load()
  assert.equal(rt.readOnly(), undefined)
  assert.equal(rt.state.version, 2)
  assert.equal(rt.state.bots.chief.name, 'Omni')
  await rt.save()
  const written = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  assert.equal(written.version, 2, 'the write stamps the current format')
  assert.equal(written.bots.chief.name, 'Omni', 'the migrated team is kept')
})

// The format before the merge of upstream 0.3.6: its files are read as they are and move on.
test('a file saved with version 1 is read and written with the current version', async (t) => {
  const { rt, statePath } = runtime(t, { version: 1, revision: 7, mainBotId: 'chief', bots: { chief: { id: 'chief', name: 'Omni' } }, rooms: {} })
  await rt.load()
  assert.equal(rt.readOnly(), undefined)
  assert.equal(rt.state.version, 2)
  assert.equal(rt.state.bots.chief.name, 'Omni')
  await rt.save()
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).version, 2)
})

test('a stamp that is not an exact integer is refused and left byte-identical', async (t) => {
  for (const stamp of ['"1"', 'null', '1.5']) {
    const original = `{"version":${stamp},"revision":77,"recoveryMarker":"keep"}`
    const { rt, statePath } = runtime(t, original)
    await rt.load()
    assert.match(rt.readOnly(), /cannot read \(format/, stamp)
    await rt.save()
    assert.equal(fs.readFileSync(statePath, 'utf8'), original, `version ${stamp} must not be rewritten`)
  }
})

test('a version this build does not list is refused, not migrated', async (t) => {
  const original = JSON.stringify({ version: -1, revision: 77, recoveryMarker: 'keep' })
  const { rt, statePath } = runtime(t, original)
  await rt.load()
  assert.match(rt.readOnly(), /cannot read \(format -1\)/)
  await rt.save()
  assert.equal(fs.readFileSync(statePath, 'utf8'), original)
})

test('a state from a newer version remains untouched', async (t) => {
  const original = JSON.stringify({ version: 999, revision: 77, recoveryMarker: 'keep' })
  const { rt, statePath } = runtime(t, original)
  await rt.load()
  assert.match(rt.readOnly(), /saved by a newer Omni; update Omni/)
  rt.state.prefs.marker = 'not saved'
  await rt.save()
  assert.equal(fs.readFileSync(statePath, 'utf8'), original)
})

test('a read error keeps the existing state read-only', async (t) => {
  const original = JSON.stringify({ version: 1, revision: 77, recoveryMarker: 'keep' })
  const { rt, statePath } = runtime(t, original)
  const restore = patchSync('readFileSync', originalRead => (path, ...args) => {
    if (path === statePath) throw Object.assign(new Error('synthetic read failure'), { code: 'EACCES' })
    return originalRead(path, ...args)
  })
  try {
    await rt.load()
  } finally {
    restore()
  }
  assert.match(rt.readOnly(), /could not be read \(EACCES\)/)
  await rt.save()
  assert.equal(fs.readFileSync(statePath, 'utf8'), original)
})

test('refresh adopts a fixed state file and clears read-only mode', async (t) => {
  const { rt, statePath } = runtime(t, { version: 999, revision: 77 })
  await rt.load()
  assert.match(rt.readOnly(), /could not be read/)
  const fixed = { version: 1, revision: 78, recoveryMarker: 'fixed file' }
  fs.writeFileSync(statePath, JSON.stringify(fixed))
  await rt.refresh()
  assert.equal(rt.readOnly(), undefined)
  assert.equal(rt.state.recoveryMarker, 'fixed file')
  rt.state.prefs.marker = 'saved after repair'
  await rt.save()
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'saved after repair')
})

const settleSkills = async rt => {
  await setImmediate()
  await rt.skillLibrary.settled?.()
}

async function workerSnapshotRoster(t) {
  const bot = { id: 'retired', sessionId: 'fixture-retired', name: 'Retired fixture', capabilities: [], createdAt: 1 }
  const seed = runtime(t, { version: 2, revision: 77, bots: { retired: bot }, capabilities: { items: {} } })
  const { rt, home, statePath } = seed
  stubSkillReviewer(rt, { notes: 'Fixture notes.' })
  installSkills(rt)
  await rt.load()
  await rt.save()
  const caller = { role: 'owner', id: 'fixture-owner' }
  await rt.skillLibrary.endpoint('skill-library-save', {
    name: 'notes', description: 'Fixture notes.', content: 'Copy the synthetic notes to the worksheet.',
  }, caller)
  await rt.skillLibrary.endpoint('bot-skill-add', { id: 'retired', name: 'notes' }, caller)
  await settleSkills(rt)
  const library = join(home, 'skill-library', 'library.json')
  const dir = join(home, 'skills', '.bots')
  const target = join(dir, 'retired.json')
  const fixed = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  assert.equal(fixed.version, 2)
  delete fixed.bots.retired
  fixed.mainBotIds = []
  fixed.revision += 100
  fixed.autoStamp = fixed.revision
  return { ...seed, fixed, dir, target, library }
}

test('#2084 case 11c current-format roster adoption retires a Bot without a skill write', async t => {
  const { rt, fixed, statePath, target, library } = await workerSnapshotRoster(t)
  assert.ok(fs.existsSync(target), 'initial assignment publishes the snapshot')
  const before = fs.readFileSync(library)
  const bytes = JSON.stringify(fixed)
  let gained = 0
  rt.onLockGained(() => gained++)
  fs.writeFileSync(statePath, bytes)
  await assert.rejects(rt.save(), { code: 'ELOCKLOST' })
  await rt.refresh()
  await settleSkills(rt)
  assert.equal(rt.botOf('retired'), undefined)
  assert.equal(gained, 0)
  assert.equal(fs.readFileSync(statePath, 'utf8'), bytes)
  assert.deepEqual(fs.readFileSync(library), before)
  assert.equal(fs.existsSync(target), false)
})

test('#2084 case 11c adoption listeners see current ownership after an outside-change save rejection', async t => {
  const { rt, fixed, statePath, warnings } = await workerSnapshotRoster(t)
  const events = []
  rt.onAdopted?.(() => { throw new Error('synthetic listener failure') })
  const remove = rt.onAdopted?.(() => events.push('disposed'))
  remove?.()
  rt.onAdopted?.(() => events.push([rt.teamCurrent(), rt.holdsLock(), rt.botOf('retired')]))
  fs.writeFileSync(statePath, JSON.stringify(fixed))
  await assert.rejects(rt.save(), { code: 'ELOCKLOST' })
  await rt.refresh()
  await settleSkills(rt)
  assert.deepEqual(events, [[true, true, undefined]], 'successful adoption notifies after clearing the tracked slot')
  assert.ok(warnings.some(args => /listener failed/.test(args[0]) && /synthetic listener failure/.test(String(args[1]))))
})

test('#2084 AS-R2 repaired refresh retires a Bot before any save or library read', async t => {
  const seed = await workerSnapshotRoster(t)
  const { home, fixed, statePath, dir, target, library } = seed
  await seed.dispose()
  const before = fs.readFileSync(library)
  if (!fs.existsSync(target)) {
    // On the base, seed the stale publication directly to exercise the repair boundary.
    const { hash } = JSON.parse(before).skills.notes
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(target, JSON.stringify({ version: 1, botId: 'retired',
      skills: [{ name: 'notes', mode: 'manual', hash }] }), { mode: 0o444 })
  }
  const { rt, dispose } = host(home, { version: 999, revision: 77 })
  t.after(dispose)
  installSkills(rt)
  await rt.load()
  await settleSkills(rt)
  assert.match(rt.readOnly(), /could not be read/)
  assert.equal(fs.existsSync(target), true)
  const bytes = JSON.stringify(fixed)
  fs.writeFileSync(statePath, bytes)
  await rt.refresh()
  await settleSkills(rt)
  assert.equal(rt.readOnly(), undefined)
  assert.equal(rt.botOf('retired'), undefined)
  assert.equal(fs.readFileSync(statePath, 'utf8'), bytes, 'refresh did not save a migration')
  assert.deepEqual(fs.readFileSync(library), before)
  assert.equal(fs.existsSync(target), false, 'lock-holder repair refresh reconciles before a save or library read')
})

for (const backupFails of [false, true]) {
  const condition = backupFails ? 'failed backup keeps the publisher read-only' : 'writable corrupt adoption revokes before any save or library read'
  test('#2084 revocation roster ' + condition, async t => {
    const { rt, home, statePath, target, library } = await workerSnapshotRoster(t)
    const before = fs.readFileSync(target)
    const beforeInfo = fs.lstatSync(target)
    const libraryBefore = fs.readFileSync(library)
    const malformed = '{"synthetic":'
    const backup = join(home, hashName(malformed))
    const adopted = []
    rt.onAdopted(() => adopted.push([rt.teamCurrent(), rt.holdsLock(), rt.teamLoaded()]))
    if (backupFails) {
      const restore = patchSync('copyFileSync', copy => (from, to, ...args) => {
        if (from === statePath && to === backup) throw Object.assign(new Error('synthetic backup refusal'), { code: 'EACCES' })
        return copy(from, to, ...args)
      })
      t.after(restore)
    }
    fs.writeFileSync(statePath, malformed)
    await assert.rejects(rt.save(), { code: 'ELOCKLOST' })
    await rt.refresh()
    await settleSkills(rt)
    assert.equal(rt.botOf('retired'), undefined)
    assert.equal(rt.teamLoaded(), false)
    assert.equal(rt.teamHealth(), null)
    assert.equal(rt.teamCurrent(), true)
    assert.equal(rt.holdsLock(), !backupFails)
    assert.equal(fs.readFileSync(statePath, 'utf8'), malformed)
    assert.deepEqual(fs.readFileSync(library), libraryBefore)
    if (backupFails) {
      assert.match(rt.readOnly(), /could not be read \(EACCES\)/)
      assert.deepEqual(backupsIn(home), [])
      assert.deepEqual(adopted, [])
      assert.deepEqual(fs.readFileSync(target), before)
      const { ino, mode, ctimeMs } = fs.lstatSync(target)
      assert.deepEqual([ino, mode, ctimeMs], [beforeInfo.ino, beforeInfo.mode, beforeInfo.ctimeMs])
    } else {
      assert.equal(rt.readOnly(), undefined)
      assert.equal(fs.readFileSync(backup, 'utf8'), malformed)
      assert.equal(fs.existsSync(target), false, 'writable adoption revokes the retired snapshot')
      assert.deepEqual(adopted, [[true, true, false]])
    }
  })
}

test('a state file changed while the lock was gone is adopted, this host\'s state kept aside', async (t) => {
  const { rt, home, statePath, warnings } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'ours'
  await rt.save()
  // A lock that only went missing changes nothing: the file is still this host's.
  fs.rmSync(join(home, 'state.lock'))
  await rt.refresh()
  assert.deepEqual(fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-')), [])
  // A tool with full file access can edit the team file and remove the lock.
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'outside edit' } }))
  fs.rmSync(join(home, 'state.lock'))
  await rt.refresh()
  assert.equal(rt.state.prefs.marker, 'outside edit')
  assert.equal(rt.readOnly(), undefined)
  assert.ok(warnings.some(args => /adopted/.test(String(args)) && /kept as/.test(String(args))))
  const backups = fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-'))
  assert.equal(backups.length, 1)
  assert.equal(JSON.parse(fs.readFileSync(join(home, backups[0]), 'utf8')).prefs.marker, 'ours')
  // The next save writes the adopted state, so the outside edit is not lost.
  rt.state.prefs.after = 'saved'
  await rt.save()
  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  assert.equal(saved.prefs.marker, 'outside edit')
  assert.equal(saved.prefs.after, 'saved')
})

test('a changed file is still adopted when keeping this host\'s state aside fails', async (t) => {
  const { rt, home, statePath, warnings } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'ours'
  await rt.save()
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'outside edit' } }))
  fs.rmSync(join(home, 'state.lock'))
  const restore = patch('writeFile', originalWrite => async (path, ...args) => {
    if (String(path).startsWith(`${statePath}.replaced-`)) throw Object.assign(new Error('synthetic write failure'), { code: 'EACCES' })
    return originalWrite(path, ...args)
  })
  try {
    await rt.refresh()
  } finally {
    restore()
  }
  assert.equal(rt.state.prefs.marker, 'outside edit')
  assert.ok(warnings.some(args => /is lost because/.test(String(args))))
  await rt.save()
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'outside edit')
})

test('a save that takes the lock back adopts a changed file first', async (t) => {
  const { rt, home, statePath, warnings } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'ours'
  await rt.save()
  // A tool with full file access edits the team file and removes the lock; the
  // next save runs before any refresh sees it.
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'outside edit' } }))
  fs.rmSync(join(home, 'state.lock'))
  rt.state.prefs.after = 'late change'
  await rt.save()
  // The file on disk was adopted, not overwritten by the old in-memory state.
  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  assert.equal(saved.prefs.marker, 'outside edit')
  assert.equal(rt.state.prefs.marker, 'outside edit')
  assert.equal(rt.state.prefs.after, undefined)
  assert.ok(warnings.some(args => /adopted/.test(String(args)) && /kept as/.test(String(args))))
  const backups = fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-'))
  assert.equal(backups.length, 1)
  const aside = JSON.parse(fs.readFileSync(join(home, backups[0]), 'utf8'))
  assert.equal(aside.prefs.marker, 'ours')
  assert.equal(aside.prefs.after, 'late change')
})

test('a save cannot slip between a reclaim and the adopt it waits on', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'ours'
  await rt.save()
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'outside edit' } }))
  fs.rmSync(join(home, 'state.lock'))
  let entered
  let unblock
  const atBackup = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  const restore = patch('writeFile', originalWrite => async (path, ...args) => {
    if (String(path).startsWith(`${statePath}.replaced-`)) {
      entered()
      await gate
    }
    return originalWrite(path, ...args)
  })
  try {
    const refreshing = rt.refresh()
    await atBackup
    // The reclaim already happened; this save must wait for the adopt, not write
    // the in-memory state it still holds.
    rt.state.prefs.after = 'racing save'
    const racing = rt.save()
    unblock()
    await refreshing
    await racing
    assert.equal(rt.state.prefs.marker, 'outside edit')
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'outside edit')
  } finally {
    unblock()
    restore()
  }
})

test('a save writes the unsaved change when the lock went away but the file did not', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  await rt.save()
  let entered
  let unblock
  const atMkdir = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  const restore = patch('mkdir', originalMkdir => async (path, ...args) => {
    if (path === home) {
      entered()
      await gate
    }
    return originalMkdir(path, ...args)
  })
  try {
    rt.state.bots.b1 = { id: 'b1', name: 'Renamed' }
    const saving = rt.save()
    await atMkdir
    // The lock file is deleted while the save waits, but the file is unchanged:
    // the reclaim keeps the in-memory state and the save writes the change.
    fs.rmSync(join(home, 'state.lock'))
    const refreshing = rt.refresh()
    unblock()
    await saving
    await refreshing
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).bots.b1.name, 'Renamed')
    assert.deepEqual(fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-')), [])
  } finally {
    unblock()
    restore()
  }
})

test('a save writes nothing after adopting a file from a newer Omni', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'ours'
  await rt.save()
  const future = JSON.stringify({ version: 999, revision: 77, prefs: { marker: 'future' } })
  fs.writeFileSync(statePath, future)
  fs.rmSync(join(home, 'state.lock'))
  rt.state.prefs.after = 'not saved'
  await rt.save()
  assert.match(rt.readOnly(), /saved by a newer Omni/)
  assert.equal(fs.readFileSync(statePath, 'utf8'), future)
  // The outside edit was still kept aside before it was adopted.
  const backups = fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-'))
  assert.equal(backups.length, 1)
  assert.equal(JSON.parse(fs.readFileSync(join(home, backups[0]), 'utf8')).prefs.marker, 'ours')
})

test('a save queued before the lock was lost does not write over an outside edit', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'ours'
  await rt.save()
  let entered
  let unblock
  const atMkdir = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  const restore = patch('mkdir', originalMkdir => async (path, ...args) => {
    if (path === home) {
      entered()
      await gate
    }
    return originalMkdir(path, ...args)
  })
  try {
    rt.state.prefs.after = 'queued save'
    const racing = rt.save()
    await atMkdir
    fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'outside edit' } }))
    fs.rmSync(join(home, 'state.lock'))
    const refreshing = rt.refresh()
    unblock()
    await assert.rejects(racing, { code: 'ELOCKLOST' })
    await refreshing
    assert.equal(rt.state.prefs.marker, 'outside edit')
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'outside edit')
  } finally {
    unblock()
    restore()
  }
})

test('a save paused while another host held the team does not overwrite its final state', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'ours'
  await rt.save()
  let entered
  let unblock
  const atMkdir = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  const restore = patch('mkdir', originalMkdir => async (path, ...args) => {
    if (path === home) {
      entered()
      await gate
    }
    return originalMkdir(path, ...args)
  })
  try {
    rt.state.prefs.after = 'stale snapshot'
    const saving = rt.save()
    await atMkdir
    // Another dsh takes the lock and writes; this host turns read-only and adopts.
    fs.writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-host', since: Date.now() }))
    fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'other write' } }))
    await rt.refresh()
    assert.match(rt.readOnly(), /another dsh/)
    // The other dsh writes its final state and exits; this host takes over.
    fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 901, prefs: { marker: 'final' } }))
    fs.rmSync(join(home, 'state.lock'))
    // Let the asynchronous read adopt the new team before the old write resumes.
    await rt.refresh()
    unblock()
    await assert.rejects(saving, { code: 'ELOCKLOST' })
    assert.equal(rt.state.prefs.marker, 'final')
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'final')
  } finally {
    unblock()
    restore()
  }
})

test('a changed file is adopted when another host left its lock behind', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'before'
  await rt.save()
  // A dsh that took over and is gone leaves its lock beside the file it wrote.
  fs.writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: 99999999, host: hostname(), token: 'other-host', since: Date.now() }))
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'taken over' } }))
  await rt.refresh()
  assert.equal(rt.state.prefs.marker, 'taken over')
  assert.equal(rt.readOnly(), undefined)
  const backups = fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-'))
  assert.equal(backups.length, 1)
  assert.equal(JSON.parse(fs.readFileSync(join(home, backups[0]), 'utf8')).prefs.marker, 'before')
  await rt.save()
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'taken over')
})

test('a reading host takes over the team once the dsh that held it is gone', async (t) => {
  const { rt, home, statePath, warnings } = runtime(t, { version: 1, revision: 4, prefs: { marker: 'first write' } })
  fs.writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-host', since: Date.now() }))
  await rt.load()
  assert.match(rt.readOnly(), /another dsh/)
  // The other dsh wrote its last state and closed, releasing the lock.
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 5, prefs: { marker: 'handed over' } }))
  fs.rmSync(join(home, 'state.lock'))
  await rt.refresh()
  assert.equal(rt.readOnly(), undefined)
  assert.equal(rt.state.prefs.marker, 'handed over')
  // A normal hand-over adopts silently: no copy of this host's state, no diagnostic.
  assert.deepEqual(fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-')), [])
  assert.ok(!warnings.some(args => /adopted/.test(String(args))))
  await rt.save()
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'handed over')
})

test('an unusable state lock warns and keeps the team saving', async (t) => {
  const { rt, home, statePath, warnings } = runtime(t)
  const lockPath = join(home, 'state.lock')
  const restore = patchSync('writeFileSync', originalWrite => (path, ...args) => {
    if (path === lockPath) throw Object.assign(new Error('synthetic lock failure'), { code: 'EACCES' })
    return originalWrite(path, ...args)
  })
  try {
    await rt.load()
    assert.equal(rt.readOnly(), undefined)
    assert.equal(warnings.filter(([template]) => template.includes('cannot lock')).length, 1)
    rt.state.prefs.marker = 'saved without a lock'
    await rt.save()
    await rt.refresh()
    assert.equal(rt.state.prefs.marker, 'saved without a lock')
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'saved without a lock')
  } finally {
    restore()
  }
})

test('a queued save rejects after another host takes the lock', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  await rt.save()
  let entered
  let unblock
  const atMkdir = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  let paused = false
  const restore = patch('mkdir', originalMkdir => async (path, ...args) => {
    if (path === home && !paused) {
      paused = true
      entered()
      await gate
    }
    return originalMkdir(path, ...args)
  })
  try {
    rt.state.prefs.marker = 'old owner'
    const active = rt.save()
    await atMkdir
    const queued = rt.save()
    fs.writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'new-owner' }))
    const ownerState = JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'new owner' } })
    fs.writeFileSync(statePath, ownerState)
    unblock()
    await assert.rejects(active, { code: 'ELOCKLOST' })
    await assert.rejects(queued, { code: 'ELOCKLOST' })
    assert.equal(fs.readFileSync(statePath, 'utf8'), ownerState)
    assert.equal(JSON.parse(fs.readFileSync(join(home, 'state.lock'), 'utf8')).token, 'new-owner')
  } finally {
    unblock()
    restore()
  }
})

test('a read-only host resolves awaited saves without writing', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  await rt.save()
  fs.writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'new-owner' }))
  const ownerState = JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'new owner' } })
  fs.writeFileSync(statePath, ownerState)
  await rt.refresh()
  assert.match(rt.readOnly(), /another dsh/)
  rt.state.prefs.marker = 'not saved'
  await rt.save()
  assert.equal(fs.readFileSync(statePath, 'utf8'), ownerState)
})

test('dispose waits for a pending save and prevents later writes', async (t) => {
  const { rt, home, statePath, dispose } = runtime(t)
  await rt.load()
  await rt.save()
  let entered
  let unblock
  const atRename = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  const restore = patch('rename', originalRename => async (from, to) => {
    if (to === statePath) {
      entered()
      await gate
    }
    return originalRename(from, to)
  })
  try {
    rt.state.prefs.marker = 'pending save'
    const pending = rt.save()
    await atRename
    const disposing = dispose()
    assert.equal(fs.existsSync(join(home, 'state.lock')), true)
    const revision = rt.state.revision
    const afterDispose = rt.save()
    assert.equal(rt.state.revision, revision)
    unblock()
    await pending
    await disposing
    await afterDispose
    assert.equal(fs.existsSync(join(home, 'state.lock')), false)
    const saved = fs.readFileSync(statePath, 'utf8')
    await rt.save()
    assert.equal(rt.state.revision, revision)
    assert.equal(fs.readFileSync(statePath, 'utf8'), saved)
  } finally {
    unblock()
    restore()
  }
})

// A team in the activated format takes the strict write path, whose checks run again before the rename.
const stopBehindSave = async (t, queue) => {
  const { rt, home, statePath, dispose } = runtime(t, rosterBytes(2).toString(), installProtected)
  await rt.load()
  if (queue.activated) {
    await rt.commitStateActivation([activationIds.registry], addRegistry, {
      afterWrite: data => { rt.botOf('a').roles = data.bots.a.roles },
    })
  }
  const entered = Promise.withResolvers()
  const gate = Promise.withResolvers()
  let held = false
  const restore = patch('writeFile', original => async (file, ...rest) => {
    if (!held && String(file).startsWith(`${statePath}.`) && String(file).endsWith('.tmp')) {
      held = true
      entered.resolve()
      await gate.promise
    }
    return original(file, ...rest)
  })
  try {
    rt.state.prefs.marker = 'in progress'
    const first = rt.save()
    await entered.promise
    const second = queue.next(rt)
    // An activation reads the team first: give it the turns it needs to queue its write.
    for (let turn = 0; turn < 20; turn += 1) await setImmediate()
    const disposing = dispose()
    assert.equal(fs.existsSync(join(home, 'state.lock')), true)
    gate.resolve()
    const results = await Promise.allSettled([first, second])
    await disposing
    assert.equal(fs.existsSync(join(home, 'state.lock')), false)
    return { results, saved: decoded(statePath) }
  } finally {
    gate.resolve()
    restore()
  }
}

test('dispose lets the saves of an activated team land, the one in progress and the one behind it', async (t) => {
  const { results, saved } = await stopBehindSave(t, { activated: true, next: rt => {
    rt.state.prefs.second = 'queued'
    return rt.save()
  } })
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'fulfilled'])
  assert.deepEqual([saved.prefs.marker, saved.prefs.second], ['in progress', 'queued'])
})

test('dispose does not let a queued activation change the format of the team file', async (t) => {
  const { results, saved } = await stopBehindSave(t, { activated: false, next: rt => rt.commitStateActivation(
    [activationIds.registry], addRegistry, { afterWrite: assert.fail }) })
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected'])
  assert.equal(saved.prefs.marker, 'in progress')
  assert.equal(Object.values(saved).some(value => Array.isArray(value) && value.includes(activationIds.registry)), false)
})

test('a notice dismissed once the host has stopped is not saved, though another write still holds the lock', async (t) => {
  const { rt, home, statePath, dispose } = runtime(t, rosterBytes(2).toString(), installProtected)
  await rt.load()
  await rt.commitStateActivation([activationIds.registry], addRegistry, {
    afterWrite: data => { rt.botOf('a').roles = data.bots.a.roles },
  })
  const notice = { id: 'w1-chief-authority-v1' }
  rt.state.migrationNotices = [notice]
  const before = fs.readFileSync(statePath, 'utf8')
  const other = Promise.withResolvers()
  rt.holdLockUntil(() => other.promise)
  const disposing = dispose()
  try {
    await assert.rejects(rt.dismissMigrationNotice(notice.id), { code: 'ELOCKLOST' })
    assert.equal(fs.existsSync(join(home, 'state.lock')), true)
    assert.equal(fs.readFileSync(statePath, 'utf8'), before)
    assert.deepEqual(rt.state.migrationNotices, [notice])
  } finally {
    other.resolve()
    await disposing
  }
  assert.equal(fs.existsSync(join(home, 'state.lock')), false)
})

for (const copy of [false, true]) {
  test(`an outside edit under the held lock survives a ${copy ? 'permission-copy' : 'normal'} save`, async (t) => {
    const { rt, home, statePath } = runtime(t)
    await rt.load()
    rt.state.prefs.marker = 'ours'
    await rt.save()
    const edited = JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'outside edit' } })
    fs.writeFileSync(statePath, edited)
    const saving = copy ? rt.saveCopy(state => { state.prefs.permission = 'stale change' }) : rt.save()
    await assert.rejects(saving, { code: 'ELOCKLOST' })
    await rt.refresh()
    assert.equal(fs.readFileSync(statePath, 'utf8'), edited)
    assert.equal(rt.state.prefs.marker, 'outside edit')
    const backups = fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-'))
    assert.equal(backups.length, 1)
    assert.equal(JSON.parse(fs.readFileSync(join(home, backups[0]), 'utf8')).prefs.marker, 'ours')
  })
}

test('a permission copy queued behind adoption cannot change the replacement team', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'ours'
  await rt.save()
  const edited = JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'outside edit' } })
  fs.writeFileSync(statePath, edited)
  fs.rmSync(join(home, 'state.lock'))
  await assert.rejects(rt.saveCopy(state => { state.prefs.permission = 'stale change' }), { code: 'ELOCKLOST' })
  assert.equal(fs.readFileSync(statePath, 'utf8'), edited)
  assert.equal(rt.state.prefs.marker, 'outside edit')
  assert.equal(rt.state.prefs.permission, undefined)
})

// #715: a model that quotes the Bot's name must find it, like findRooms does.
test('findBot unquotes a Bot ref before matching the name', async (t) => {
  const { rt } = runtime(t, {
    version: 1,
    mainBotIds: [],
    bots: {
      a1: { id: 'a1', name: 'Ada' },
      s2: { id: 's2', name: 'Sun Tzu' },
    },
    rooms: {},
  })
  await rt.load()
  for (const ref of ['Ada', 'ada', ' @Ada ', '"Ada"', "'Ada'", '“Ada”', '「Ada」']) {
    assert.equal(rt.findBot(ref)?.id, 'a1', ref)
  }
  assert.equal(rt.findBot('“Sun Tzu”')?.id, 's2')
  // An id still resolves itself; an unknown name still misses.
  assert.equal(rt.findBot('a1')?.id, 'a1')
  assert.equal(rt.findBot('"Nobody"'), undefined)
  assert.equal(rt.findBot(undefined), undefined)
})

test('rfc0039 [P] S1 save resolves true only for its committed write', async t => {
  const { rt, home } = runtime(t)
  await rt.load()
  assert.equal(await rt.save(), true)
  fs.writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'new-owner' }))
  assert.equal(await rt.save(), undefined)
})

test('rfc0039 [P] S2 lock reclaim moves the term not the epoch', async t => {
  const { rt, home } = runtime(t)
  await rt.load()
  const gen = rt.teamGeneration?.()
  assert.equal(rt.sameTeam?.(gen), true)
  fs.rmSync(join(home, 'state.lock'))
  assert.equal(await rt.save(), true)
  assert.deepEqual(rt.teamGeneration?.(), { epoch: gen.epoch, term: gen.term + 1 })
  assert.equal(rt.sameTeam?.(gen), false)
})

test('rfc0039 [P] S3 adopt moves the epoch not the term', async t => {
  const { rt, statePath } = runtime(t)
  await rt.load()
  const gen = rt.teamGeneration?.()
  assert.equal(rt.sameTeam?.(gen), true)
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'outside edit' } }))
  await rt.save().catch(() => {})
  await rt.save()
  assert.deepEqual(rt.teamGeneration?.(), { epoch: gen.epoch + 1, term: gen.term })
  assert.equal(rt.sameTeam?.(gen), false)
})

test('reclaim with Vault off keeps the team open when the outside roster comes from a newer Omni', async t => {
  const { rt, home, statePath, vault } = runtime(t, protectedTeam)
  publishConnectorKey(join(home, 'connector-key'))
  const clear = protectedTeam.connectors.service.custom.env.TOKEN
  vault.off()
  await rt.load()
  assert.equal(savedToken(fs.readFileSync(statePath)), clear)
  rt.state.prefs.marker = 'our edits'
  const outside = JSON.stringify({ version: 999, revision: 900, prefs: { marker: 'outside edit' } })
  fs.writeFileSync(statePath, outside)
  fs.unlinkSync(join(home, 'state.lock'))

  const backups = () => fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-'))
  await assert.rejects(rt.refresh(), { message: KEY_ERROR })
  assert.deepEqual(backups(), [])
  assert.equal(fs.readFileSync(statePath, 'utf8'), outside)
  assert.equal(rt.state.prefs.marker, 'our edits')
  assert.equal(rt.state.connectors.service.custom.env.TOKEN, clear)

  vault.on()
  await rt.refresh()
  assert.equal(backups().length, 1)
  const bytes = fs.readFileSync(join(home, backups()[0]), 'utf8')
  assert.equal(bytes.includes(clear), false)
  assert.equal(savedToken(bytes).enc, 'v1')
  assert.equal(JSON.parse(bytes).prefs.marker, 'our edits')
  assert.match(rt.readOnly(), /saved by a newer Omni/)
})
