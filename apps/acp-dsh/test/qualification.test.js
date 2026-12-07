// The qualification record (src/host/qualification.js) and its script (scripts/acp-qualify.mjs):
// a tuple is recorded only from a run whose required phases all passed, the same tuple again
// replaces its entry, revoke removes it, and the app takes a native session back only for the
// exact tuple while its setting is `qualified`. The real run is test/real-backend.test.js.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { AdapterStore } from '../src/host/install.js'
import { writeReceipt } from '../scripts/acp-receipts.mjs'
import { qualify } from '../scripts/acp-qualify.mjs'
import { cliVersionOf, continuityFor, qualificationOf, qualificationPath, readQualification, recordQualification, REQUIRED_PHASES, revokeQualification } from '../src/host/qualification.js'

const tuple = { route: 'acp-claude', scenario: 'synthetic-backend', backend: 'loopback-stub', sdk: '2.12.0', adapter: { name: 'claude-native', version: '2.1.332' }, cli: { version: '2.1.332 (Claude Code)' }, platform: 'darwin-arm64', node: 'v24.13.1' }
const passed = Object.fromEntries(REQUIRED_PHASES.map(phase => [phase, 'passed']))
const home = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-qualification-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a run qualifies its tuple only when every required phase passed', () => {
  assert.equal(cliVersionOf('2.1.332 (Claude Code)'), '2.1.332')
  assert.equal(cliVersionOf('codex-cli 0.170.0'), '0.170.0')
  const { entry } = qualificationOf([{ ...tuple, phases: passed }], { route: 'acp-claude', backend: 'loopback-stub', now: () => 'T' })
  assert.deepEqual(entry, { route: 'acp-claude', adapter: tuple.adapter, cli: { version: '2.1.332' }, platform: 'darwin-arm64', policy: 'bridged', backend: 'loopback-stub', method: 'resume', qualifiedAt: 'T', phases: passed })
  for (const phase of REQUIRED_PHASES) {
    const refused = qualificationOf([{ ...tuple, phases: { ...passed, [phase]: 'failed' } }], { route: 'acp-claude' })
    assert.deepEqual(refused, { refused: [phase] }, phase)
  }
  assert.deepEqual(qualificationOf([{ ...tuple, scenario: 'real-unprompted', phases: passed }], { route: 'acp-claude' }), { refused: ['no receipt'] }, 'only the end-to-end scenario qualifies')
  assert.deepEqual(qualificationOf([{ ...tuple, adapter: { ...tuple.adapter, version: 'unknown' }, phases: passed }], { route: 'acp-claude' }), { refused: ['adapter version'] })
})

test('the record: the same tuple replaces its entry, revoke removes it, an unreadable file holds nothing', (t) => {
  const file = qualificationPath(home(t))
  const { entry } = qualificationOf([{ ...tuple, phases: passed }], { route: 'acp-claude', now: () => 'first' })
  recordQualification(file, entry)
  recordQualification(file, { ...entry, qualifiedAt: 'second' })
  assert.deepEqual(readQualification(file).map(held => held.qualifiedAt), ['second'], 'idempotent: one entry per tuple')
  recordQualification(file, { ...entry, adapter: { ...entry.adapter, version: '0.114.0' } })
  assert.equal(readQualification(file).length, 2)
  assert.equal(revokeQualification(file, { route: 'acp-claude', adapterVersion: '0.114.0' }), 1)
  assert.equal(revokeQualification(file, { route: 'acp-claude' }), 1)
  assert.deepEqual(readQualification(file), [])
  assert.equal(revokeQualification(file, { route: 'acp-claude' }), 0)
  writeFileSync(file, '{ not json')
  assert.deepEqual(readQualification(file), [])
})

test('the app takes a session back only for the exact tuple, and only while the setting is qualified', () => {
  const entries = [{ route: 'acp-claude', adapter: tuple.adapter, cli: { version: '2.1.332' }, platform: 'darwin-arm64', policy: 'bridged', method: 'resume' }]
  const launch = { setting: 'qualified', route: 'acp-claude', adapterName: 'claude-native', adapterVersion: '2.1.332', cliVersion: '2.1.332', platform: 'darwin-arm64' }
  assert.deepEqual(continuityFor(entries, launch), { methods: ['resume'] })
  for (const [name, change] of [['off', { setting: 'off' }], ['no setting', { setting: undefined }], ['adapter name omitted', { adapterName: undefined }],
    ['adapter name empty', { adapterName: '' }], ['adapter name mismatch', { adapterName: 'codex-native' }],
    ['adapter', { adapterVersion: '2.1.333' }], ['cli', { cliVersion: '2.1.333' }],
    ['cli unknown', { cliVersion: undefined }], ['platform', { platform: 'linux-x64' }], ['route', { route: 'acp-codex' }]]) {
    assert.equal(continuityFor(entries, { ...launch, ...change }), undefined, name)
  }
})

test('acp-qualify: a passing scenario records the tuple, a failing one records nothing', (t) => {
  const dir = home(t)
  const lines = []
  const run = status => (command, args, { env }) => {
    writeReceipt(env.ACP_RECEIPT_DIR, { ...tuple, phases: status === 0 ? passed : { ...passed, continuity: 'failed' } })
    return { status, stdout: '' }
  }
  assert.equal(qualify({ route: 'acp-claude', cli: '/c', home: dir, run: run(1), log: line => lines.push(line) }).qualified, false)
  assert.deepEqual(readQualification(qualificationPath(dir)), [])
  assert.equal(qualify({ route: 'acp-claude', cli: '/c', home: dir, run: run(0), log: line => lines.push(line) }).qualified, true)
  assert.equal(qualify({ route: 'acp-claude', cli: '/c', home: dir, run: run(0), log: line => lines.push(line) }).qualified, true)
  const entries = JSON.parse(readFileSync(qualificationPath(dir), 'utf8')).entries
  assert.equal(entries.length, 1)
  assert.equal(entries[0].backend, 'loopback-stub')
  assert.match(lines.at(-1), /qualified claude-native 2\.1\.332 with CLI 2\.1\.332/)
})

test('continuityOf ignores stale legacy wrapper directories under adapters for native drivers', async (t) => {
  const dir = home(t)
  const prevHome = process.env.AUTOMAGIK_HOME
  process.env.AUTOMAGIK_HOME = dir
  t.after(() => {
    if (prevHome === undefined) delete process.env.AUTOMAGIK_HOME
    else process.env.AUTOMAGIK_HOME = prevHome
  })

  // Seed a stale legacy wrapper in a real AdapterStore
  const adaptersDir = join(dir, 'acp', 'adapters')
  const stalePkgDir = join(adaptersDir, 'agentclientprotocol__claude-agent-acp', '0.9.0', 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist')
  mkdirSync(stalePkgDir, { recursive: true })
  writeFileSync(join(stalePkgDir, 'index.js'), '// stale\n')
  writeFileSync(join(adaptersDir, 'agentclientprotocol__claude-agent-acp', 'current.json'), JSON.stringify({ version: '0.9.0' }))
  const store = new AdapterStore({ home: adaptersDir })
  assert.equal(store.binOf('@agentclientprotocol/claude-agent-acp', 'dist/index.js')?.version, '0.9.0')

  // Qualify the native driver with CLI version 2.1.332
  recordQualification(qualificationPath(dir), {
    route: 'acp-claude',
    adapter: { name: 'claude-native', version: '2.1.332' },
    cli: { version: '2.1.332' },
    platform: `${process.platform}-${process.arch}`,
    policy: 'bridged',
    backend: 'loopback-stub',
    method: 'resume',
    qualifiedAt: 'T',
    phases: passed,
  })

  const cli = join(dir, 'claude')
  writeFileSync(cli, '#!/bin/sh\necho "2.1.332 (Claude Code)"\n', { mode: 0o755 })
  const agents = new Map()
  const cleanups = []
  const ctx = {
    logger: { warn() {}, info() {} },
    llm: {
      registerAdapter(_providers, adapter) {
        for (const [id, agent] of adapter.agents) agents.set(id, agent)
        const handle = () => {}
        handle.replace = () => {}
        return handle
      },
      listProviders: () => ['acp-claude'].map(id => ({ id, name: id })),
      listModels: () => [],
    },
    agents: { get: () => undefined },
    get: () => undefined,
    provide() {},
    on() {},
    effect(fn) { cleanups.push(fn()) },
    emit() {},
  }
  t.after(() => { for (const c of cleanups) c?.() })
  apply(ctx, { claude: true, codex: false, continuity: 'qualified' }, {
    store,
    find: name => (name === 'claude' ? cli : undefined),
    signedIn: async () => true,
  })
  // Trigger async versionOfCli lookup and wait briefly for it to populate
  assert.equal(agents.get('acp-claude').continuity, undefined)
  for (let i = 0; i < 40; i += 1) {
    if (agents.get('acp-claude').continuity !== undefined) break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.deepEqual(agents.get('acp-claude').continuity, { methods: ['resume'] })
})

test('qualificationOf normalizes raw native CLI --version lines for continuityFor without --adapter', (t) => {
  const dir = home(t)
  const acpEnvKeys = ['AUTOMAGIK_TEST_CLAUDE_ACP', 'AUTOMAGIK_TEST_CODEX_ACP']
  const savedAcpEnv = acpEnvKeys.map(k => process.env[k])
  for (const k of acpEnvKeys) process.env[k] = `/stale-${k.toLowerCase()}`
  t.after(() => {
    acpEnvKeys.forEach((k, i) => {
      if (savedAcpEnv[i] === undefined) delete process.env[k]
      else process.env[k] = savedAcpEnv[i]
    })
  })
  const cases = [
    {
      route: 'acp-claude',
      driver: 'claude-native',
      legacyAdapter: '@agentclientprotocol/claude-agent-acp',
      raw: '2.1.332 (Claude Code)',
      expected: '2.1.332',
      cliEnvKey: 'AUTOMAGIK_TEST_CLAUDE',
    },
    {
      route: 'acp-codex',
      driver: 'codex-native',
      legacyAdapter: '@agentclientprotocol/codex-acp',
      raw: 'codex-cli 0.172.0',
      expected: '0.172.0',
      cliEnvKey: 'AUTOMAGIK_TEST_CODEX',
    },
  ]

  for (const c of cases) {
    const rawTuple = {
      route: c.route,
      scenario: 'synthetic-backend',
      backend: 'loopback-stub',
      sdk: '2.12.0',
      adapter: { name: c.driver, version: c.raw },
      cli: { version: c.raw },
      platform: `${process.platform}-${process.arch}`,
      node: process.version,
    }
    const { entry, refused } = qualificationOf([{ ...rawTuple, phases: passed }], {
      route: c.route, backend: 'loopback-stub', now: () => 'T',
    })
    assert.equal(refused, undefined)
    assert.equal(entry.adapter.version, c.expected)
    assert.equal(entry.cli.version, c.expected)
    assert.deepEqual(continuityFor([entry], {
      setting: 'qualified', route: c.route, adapterName: c.driver, adapterVersion: c.expected, cliVersion: c.expected,
    }), { methods: ['resume'] })
    assert.equal(continuityFor([{ ...entry, adapter: { name: c.legacyAdapter, version: c.expected } }], {
      setting: 'qualified', route: c.route, adapterName: c.driver, adapterVersion: c.expected, cliVersion: c.expected,
    }), undefined, 'wrapper-era adapter name must not match native driver')

    const routeHome = join(dir, c.route)
    let seenEnv
    const res = qualify({
      route: c.route,
      cli: `/bin/${c.driver}`,
      home: routeHome,
      run: (_cmd, _args, { env }) => {
        seenEnv = env
        writeReceipt(env.ACP_RECEIPT_DIR, { ...rawTuple, phases: passed })
        return { status: 0, stdout: '' }
      },
      log: () => {},
    })
    assert.equal(res.qualified, true)
    assert.equal(res.entry.adapter.version, c.expected)
    assert.equal(seenEnv[c.cliEnvKey], `/bin/${c.driver}`)
    assert.equal(seenEnv.AUTOMAGIK_TEST_CLAUDE_ACP, undefined)
    assert.equal(seenEnv.AUTOMAGIK_TEST_CODEX_ACP, undefined)
    const onDisk = readQualification(qualificationPath(routeHome))
    assert.equal(onDisk.length, 1)
    assert.deepEqual(continuityFor(onDisk, {
      setting: 'qualified', route: c.route, adapterName: c.driver, adapterVersion: c.expected, cliVersion: c.expected,
    }), { methods: ['resume'] })
  }
})
