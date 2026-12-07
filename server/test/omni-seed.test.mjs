import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs, {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { seedBundledOmni, shouldSeedBundledOmni } from '../omni-seed.mjs'

const autostart = { AUTOMAGIK_OMNI_AUTOSTART: '1' }
const pgserveBin = 'pgserve/bin'
const pgserveCache = `${pgserveBin}/linux-x64`

test('bundled Omni seeding respects multiuser, explicit autostart and exact CSV preload entries', () => {
  for (const env of [
    autostart,
    { AUTOMAGIK_MULTIUSER: '0', AUTOMAGIK_OMNI_AUTOSTART: ' 1 ' },
    { AUTOMAGIK_PRELOAD: 'genie, Omni , bots' },
    { AUTOMAGIK_PRELOAD: ',,omni,' },
  ]) assert.equal(shouldSeedBundledOmni(env), true, JSON.stringify(env))
  for (const env of [
    {},
    { AUTOMAGIK_MULTIUSER: '1', ...autostart },
    { AUTOMAGIK_MULTIUSER: '1', AUTOMAGIK_PRELOAD: 'genie,omni' },
    { AUTOMAGIK_MULTIUSER: 'invalid', ...autostart },
    { AUTOMAGIK_MULTIUSER: 'true', AUTOMAGIK_PRELOAD: 'omni' },
    { AUTOMAGIK_OMNI_AUTOSTART: ' 0 ', AUTOMAGIK_PRELOAD: 'omni' },
    { AUTOMAGIK_OMNI_AUTOSTART: 'true' },
    { AUTOMAGIK_PRELOAD: 'omni-canvas,genie,some-omni,,' },
  ]) assert.equal(shouldSeedBundledOmni(env), false, JSON.stringify(env))
})

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'omni-seed-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bundleRoot = join(root, 'bundle'), botsHome = join(root, 'bots'), omniHome = join(root, 'omni')
  const sandbox = join(omniHome, 'sandbox')
  const ports = { api: 20001, pg: 20002, nats: 20003 }
  const stamp = '2026-01-02T03:04:05.000Z'
  const bun = 'fixture Bun binary'
  const manifest = {
    schemaVersion: 1, version: '2.261109.2', autopg: '3.3.0',
    bun: { version: '1.4.4', sha256: createHash('sha256').update(bun).digest('hex') },
  }
  const files = {
    'bun/bun': bun,
    'sandbox/bin/nats-server': 'fixture nats',
    'sandbox/autopg/bin/postgres': 'fixture postgres',
    [`sandbox/${pgserveCache}/.version`]: 'fixture version',
    [`sandbox/${pgserveCache}/bin/initdb`]: 'fixture initdb',
    [`sandbox/${pgserveCache}/bin/postgres`]: 'fixture postgres',
    'sandbox/runtime/node_modules/@automagik/omni/bin/omni': 'fixture Omni',
    'manifest.json': JSON.stringify(manifest),
  }
  for (const [path, content] of Object.entries(files)) {
    const target = join(bundleRoot, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  symlinkSync('postgres', join(bundleRoot, 'sandbox', pgserveCache, 'bin', 'postmaster'))
  const run = (options = {}) => seedBundledOmni({
    bundleRoot, botsHome, omniHome, env: autostart, now: () => stamp, allocatePorts: async () => ports,
    log: () => {}, warn: assert.fail, ...options,
  })
  return { root, bundleRoot, sandbox, omniHome, botsHome, ports, stamp, manifest, files, run }
}

const readJson = file => JSON.parse(readFileSync(file, 'utf8'))

test('fresh seed publishes private JSON atomically and writes the supervisor marker last', async t => {
  const f = fixture(t)
  const configPath = join(f.sandbox, 'config', 'config.json')
  const sandboxPath = join(f.sandbox, 'sandbox.json')
  const pairPath = join(f.botsHome, 'omni.json')
  const marker = join(f.sandbox, 'automagik-supervised.json')
  const writes = []
  const renameSync = fs.renameSync
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target.endsWith('.json')) {
      assert.equal(dirname(source), dirname(target))
      assert.match(basename(source), /\.tmp$/)
      assert.equal(statSync(source).mode & 0o777, 0o600)
      assert.equal(existsSync(target), false)
      assert.equal(existsSync(marker), false)
      if (target === marker) {
        for (const path of [configPath, sandboxPath, pairPath]) assert.equal(statSync(path).mode & 0o777, 0o600)
      }
      writes.push(basename(target))
    }
    return renameSync(source, target)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })

  assert.deepEqual(await f.run(), { seeded: true, version: f.manifest.version, ports: f.ports, linked: true })
  assert.deepEqual(writes, ['config.json', 'sandbox.json', 'omni.json', 'automagik-supervised.json'])
  const config = readJson(configPath), meta = readJson(sandboxPath), pair = readJson(pairPath)
  assert.equal(config.apiUrl, 'http://127.0.0.1:20001')
  assert.match(config.apiKey, /^omni_sk_[0-9a-f]{32}$/)
  assert.equal(config.server.dataDir, join(f.sandbox, 'data'))
  assert.equal(config.server.databaseUrl, 'postgresql://postgres:postgres@localhost:20002/omni')
  assert.deepEqual(pair, { url: config.apiUrl, key: config.apiKey, pairedAt: f.stamp })
  assert.deepEqual(meta.ports, f.ports)
  assert.equal(meta.createdAt, f.stamp)
  assert.equal(meta.version, f.manifest.version)
  assert.equal(meta.autopg, f.manifest.autopg)
  assert.equal(readFileSync(meta.bun, 'utf8'), f.files['bun/bun'])
  assert.equal(statSync(meta.bun).mode & 0o777, 0o755)
  assert.deepEqual(readJson(marker), { version: f.manifest.version, bun: f.manifest.bun })
  for (const [path, content] of Object.entries(f.files)) {
    if (path.startsWith('sandbox/')) {
      const copied = join(f.omniHome, path)
      assert.ok(lstatSync(copied).isFile())
      assert.equal(readFileSync(copied, 'utf8'), content)
    }
  }
  assert.equal(readlinkSync(join(f.sandbox, pgserveCache, 'bin', 'postmaster')), 'postgres')
  assert.deepEqual(readdirSync(f.omniHome).sort(), ['automagik-bun', 'sandbox'])
  assert.deepEqual(readdirSync(f.botsHome), ['omni.json'])

  assert.deepEqual(await f.run({ allocatePorts: assert.fail }), { seeded: false, reason: 'already-present' })
  assert.deepEqual(readJson(configPath), config)
  assert.deepEqual(readJson(pairPath), pair)
  assert.equal(writes.length, 4)
})

test('backfills only the missing pgserve binaries of an already seeded sandbox', async t => {
  const f = fixture(t)
  await f.run()
  const cache = join(f.sandbox, pgserveBin)
  rmSync(cache, { recursive: true, force: true })
  const data = join(f.sandbox, 'data', 'pg-state')
  writeFileSync(data, 'existing database')
  const pgserveState = join(f.sandbox, 'pgserve', 'db-state')
  writeFileSync(pgserveState, 'existing pgserve state')
  const paths = [
    data, pgserveState, join(f.sandbox, 'config', 'config.json'), join(f.sandbox, 'sandbox.json'),
    join(f.sandbox, 'automagik-supervised.json'), join(f.botsHome, 'omni.json'),
  ]
  const snapshot = () => paths.map(path => [statSync(path).ino, readFileSync(path, 'utf8')])
  const before = snapshot()
  const logs = []
  const renameSync = fs.renameSync
  t.mock.method(fs, 'renameSync', (source, target) => {
    assert.equal(target, cache)
    assert.equal(existsSync(target), false)
    assert.equal(readFileSync(join(source, 'linux-x64', 'bin', 'postgres'), 'utf8'), 'fixture postgres')
    return renameSync(source, target)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })

  const run = () => f.run({ allocatePorts: assert.fail, log: line => logs.push(line) })
  assert.deepEqual(await run(), { seeded: false, reason: 'already-present', backfilledPgserve: true })
  assert.equal(readFileSync(join(f.sandbox, pgserveCache, '.version'), 'utf8'), 'fixture version')
  assert.equal(readlinkSync(join(f.sandbox, pgserveCache, 'bin', 'postmaster')), 'postgres')
  assert.deepEqual(await run(), { seeded: false, reason: 'already-present' })
  assert.deepEqual(snapshot(), before)
  assert.deepEqual(readdirSync(join(f.sandbox, 'pgserve')).sort(), ['bin', 'db-state'])
  assert.equal(logs.length, 1)
  assert.match(logs[0], /backfilled.*pgserve\/bin/)
})

for (const name of ['sandbox.json', 'automagik-supervised.json', 'automagik-install.json']) {
  test(`existing ${name} suppresses seeding on its own`, async t => {
    const f = fixture(t)
    mkdirSync(f.sandbox, { recursive: true })
    const marker = join(f.sandbox, name)
    writeFileSync(marker, 'existing state')
    assert.deepEqual(await f.run({ allocatePorts: assert.fail }), { seeded: false, reason: 'already-present' })
    assert.equal(readFileSync(marker, 'utf8'), 'existing state')
    assert.deepEqual(readdirSync(f.sandbox), [name])
    assert.equal(existsSync(f.botsHome), false)
  })
}

test('rejects a sandbox symlink before staging or reading markers through it', async t => {
  const f = fixture(t), target = join(f.root, 'existing-sandbox')
  mkdirSync(f.omniHome)
  mkdirSync(target)
  writeFileSync(join(target, 'sandbox.json'), 'existing state')
  symlinkSync(target, f.sandbox)

  await assert.rejects(f.run({ allocatePorts: assert.fail }), /unexpected directory at .*sandbox/)
  assert.equal(readlinkSync(f.sandbox), target)
  assert.deepEqual(readdirSync(f.omniHome), ['sandbox'])
  assert.equal(existsSync(f.botsHome), false)
})

test('leaves a non-empty sandbox without markers alone', async t => {
  const f = fixture(t), config = join(f.sandbox, 'config')
  mkdirSync(config, { recursive: true })

  const result = await f.run({ allocatePorts: assert.fail })
  assert.deepEqual(result, { seeded: false, reason: 'already-present' })
  assert.deepEqual(readdirSync(f.omniHome), ['sandbox'])
  assert.deepEqual(readdirSync(f.sandbox), ['config'])
  assert.deepEqual(readdirSync(config), [])
  assert.equal(existsSync(join(f.botsHome, 'omni.json')), false)
})

test('publishes a complete staged sandbox over an empty owned directory', async t => {
  const f = fixture(t)
  mkdirSync(f.sandbox, { recursive: true })

  assert.equal((await f.run()).seeded, true)
  const config = readJson(join(f.sandbox, 'config', 'config.json'))
  assert.equal(config.apiKey, readJson(join(f.botsHome, 'omni.json')).key)
})

for (const asSymlink of [false, true]) {
  test(`preserves an existing omni.json ${asSymlink ? 'symlink' : 'file'} when seeding`, async t => {
    const f = fixture(t), path = join(f.botsHome, 'omni.json')
    mkdirSync(f.botsHome)
    if (asSymlink) symlinkSync('owner-pairing.json', path)
    else writeFileSync(path, 'existing pairing')
    const result = await f.run()
    assert.equal(result.seeded, true)
    assert.equal(result.linked, false)
    if (asSymlink) assert.equal(readlinkSync(path), 'owner-pairing.json')
    else assert.equal(readFileSync(path, 'utf8'), 'existing pairing')
  })
}

test('rejects a Bun checksum mismatch before publishing state', async t => {
  const f = fixture(t)
  writeFileSync(join(f.bundleRoot, 'bun', 'bun'), 'tampered')
  await assert.rejects(f.run({ allocatePorts: assert.fail }), /bundled Bun checksum mismatch/)
  const bunDir = join(f.omniHome, 'automagik-bun', `1.4.4-${f.manifest.bun.sha256.slice(0, 12)}`)
  assert.deepEqual(readdirSync(bunDir), [])
  assert.equal(existsSync(f.sandbox), false)
  assert.equal(existsSync(f.botsHome), false)
})

test('rejects an invalid bundle manifest without changing the workspace', async t => {
  const f = fixture(t)
  writeFileSync(join(f.bundleRoot, 'manifest.json'), JSON.stringify({ ...f.manifest, schemaVersion: 2 }))
  await assert.rejects(f.run({ allocatePorts: assert.fail }), /invalid bundled Omni manifest/)
  assert.equal(existsSync(f.omniHome), false)
  assert.equal(existsSync(f.botsHome), false)
})

test('rejects a bundle whose pgserve/bin is absent or is not a directory', async t => {
  const f = fixture(t)
  const cache = join(f.bundleRoot, 'sandbox', pgserveBin)
  rmSync(cache, { recursive: true })
  await assert.rejects(f.run({ allocatePorts: assert.fail }), /missing bundled Omni sandbox\/pgserve\/bin/)
  writeFileSync(cache, 'not a directory')
  await assert.rejects(f.run({ allocatePorts: assert.fail }), /missing bundled Omni sandbox\/pgserve\/bin/)
  assert.equal(existsSync(f.omniHome), false)
})

test('disabled seeding and missing bundles leave the workspace untouched', async t => {
  const f = fixture(t)
  assert.deepEqual(await f.run({ env: {}, allocatePorts: assert.fail }), { seeded: false, reason: 'disabled' })
  assert.deepEqual(await f.run({ bundleRoot: join(f.root, 'absent'), allocatePorts: assert.fail }),
    { seeded: false, reason: 'no-bundle' })
  assert.equal(existsSync(f.omniHome), false)
})
