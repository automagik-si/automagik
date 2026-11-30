import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createVault } from '../src/bw/adapter.js'
import { createBitwardenRunner, loginBitwarden, sweepBitwardenScratch } from '../src/bw/connect.js'

const digest = value => createHash('sha256').update(value).digest('hex')
const unauthenticatedStatus = '{"success":true,"data":{"object":"template","template":{"serverUrl":null,"lastSync":null,"status":"unauthenticated"}}}'
const dataFileNotice = folder => 'Could not find data file, "' + join(folder, 'data.json') + '"; creating it instead.\n'
const pinnedBw = process.env.AUTOMAGIK_TEST_PINNED_BW

test('password and one-time code reach only the approved child channels', async () => {
  const password = 'synthetic password used once'
  const code = '718254'
  const session = Buffer.alloc(32, 73).toString('base64')
  const commands = []
  const run = async (args, options) => {
    commands.push({ args, options })
    return { code: 0, stdout: session, stderr: '' }
  }
  const answer = await loginBitwarden({ email: 'fixture@example.invalid', password, code, method: 0 }, run)
  assert.equal(digest(answer.session), digest(session))
  assert.equal(commands.length, 1)
  const [{ args, options }] = commands
  assert.deepEqual(args.slice(0, 4), ['login', 'fixture@example.invalid', '--passwordenv', 'BW_PASSWORD'])
  assert.equal(args[args.indexOf('--code') + 1] === code, true)
  assert.equal(args.includes(password), false)
  assert.equal(digest(options.password), digest(password))
  assert.equal(options.sensitive, true)
})

test('a fresh folder drops only the CLI\'s data-file notice', async t => {
  const home = mkdtempSync(join(tmpdir(), 'bw-notice-fixture-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const checkout = { storeId: 'fixture', record: undefined }
  const bridge = () => ({
    checkout: async () => ({ ...checkout }),
    async commit() { assert.fail('status should not commit here') },
  })
  let stderrFor = dataFileNotice
  let emitted
  const run = createBitwardenRunner({
    home, bridge, systemTemp: home, env: {},
    launch: { file: join(home, 'fake-node'), prefix: [], node: true },
    run: async (args, options) => {
      const file = join(options.dataDir, 'data.json')
      if (!existsSync(file)) writeFileSync(file, '{}', { mode: 0o600 })
      emitted = stderrFor(options.dataDir)
      return { code: 0, stdout: args[0] === '--version' ? '2026.10.1\n' : unauthenticatedStatus, stderr: emitted }
    },
  })
  assert.deepEqual(await run(['--version']), { code: 0, stdout: '2026.10.1\n', stderr: '' })
  assert.deepEqual(await run(['status']), { code: 0, stdout: unauthenticatedStatus, stderr: '' })

  stderrFor = folder => dataFileNotice(folder + '-other')
  assert.equal((await run(['status'])).stderr, emitted)
  stderrFor = folder => dataFileNotice(folder) + 'unexpected\n'
  assert.equal((await run(['status'])).stderr, 'unexpected\n')
  stderrFor = folder => 'unexpected\n' + dataFileNotice(folder)
  assert.equal((await run(['status'])).stderr, emitted)

  stderrFor = dataFileNotice
  checkout.record = { account: 'bw:fixture', value: { data: Buffer.from('{}').toString('base64') } }
  assert.equal((await run(['status'])).stderr, emitted)
})

test('the real CLI\'s two-step answers open the code field only before a code is sent', async t => {
  const credentials = { email: 'fixture@example.invalid', password: 'synthetic password' }
  for (const stderr of ['Code is required.', 'Login failed. No provider selected.']) {
    const run = async () => ({ code: 1, stdout: '', stderr })
    assert.deepEqual(await loginBitwarden(credentials, run), { ok: false, code: 'code' })
    assert.deepEqual(await loginBitwarden({ ...credentials, code: '718254', method: 0 }, run), { ok: false, code: 'login' })
  }
  for (const stderr of [
    'Invalid master password. Confirm your email is correct and your account was created on vault.bitwarden.com.',
    'No providers available for this client.',
    '\u001b[91mCode is required.\u001b[39m',
    'Two-step login code is required.',
  ]) {
    const run = async () => ({ code: 1, stdout: '', stderr })
    assert.deepEqual(await loginBitwarden(credentials, run), { ok: false, code: 'login' })
  }
  assert.deepEqual(await loginBitwarden(credentials, async () => ({ code: 2, stdout: '', stderr: 'Code is required.' })),
    { ok: false, code: 'login' })

  const home = mkdtempSync(join(tmpdir(), 'bw-login-fixture-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const run = createBitwardenRunner({
    home, bridge: () => ({ checkout: async () => ({ record: undefined }) }), systemTemp: home, env: {},
    launch: { file: join(home, 'fake-node'), prefix: [], node: true },
    run: async (args, { dataDir }) => {
      assert.equal(args[0], 'login')
      writeFileSync(join(dataDir, 'data.json'), '{}', { mode: 0o600 })
      return { code: 1, stdout: '', stderr: dataFileNotice(dataDir) + 'Code is required.' }
    },
  })
  assert.deepEqual(await loginBitwarden(credentials, run), { ok: false, code: 'code' })
})

test('a managed CLI checks its pinned version once', async () => {
  const commands = []
  let versionStderr = ''
  const run = async args => {
    commands.push(args[0])
    return args[0] === '--version' ? { code: 0, stdout: '2026.10.1\n', stderr: versionStderr }
      : { code: 0, stdout: unauthenticatedStatus, stderr: '' }
  }
  const service = createVault({}, { managed: true, run })
  assert.equal((await service.status()).state, 'unauthenticated')
  assert.equal((await service.status()).state, 'unauthenticated')
  assert.deepEqual(commands, ['--version', 'status', 'status'])

  commands.length = 0
  const retry = createVault({}, { managed: true, run })
  versionStderr = 'x'
  await assert.rejects(retry.status(), { message: 'The vault did not answer.' })
  versionStderr = ''
  assert.equal((await retry.status()).state, 'unauthenticated')
  assert.deepEqual(commands, ['--version', '--version', 'status'])
})

// Needs network: the CLI makes an unauthenticated settings request to api.bitwarden.com
// in every fresh folder (data.json global_config_byServer).
test('pinned bw 2026.10.1 reports unauthenticated from a fresh folder', {
  skip: !pinnedBw, timeout: 60000,
}, async t => {
  const home = mkdtempSync(join(tmpdir(), 'pinned-bw-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const runner = createBitwardenRunner({
    home, bridge: () => ({ checkout: async () => ({ record: undefined }) }), systemTemp: home, env: {},
    launch: { file: process.execPath, prefix: [pinnedBw], node: true },
  })
  const service = createVault({}, { managed: true, run: runner })
  const version = await runner(['--version'], { timeout: 15000, response: false })
  assert.equal(version.code, 0)
  assert.equal(version.stdout.trim(), '2026.10.1')
  assert.equal(version.stderr, '')
  assert.equal((await service.status()).state, 'unauthenticated')
  assert.equal((await service.status()).state, 'unauthenticated')
})

test('the managed CLI state is removed before publication and after sign-out', async t => {
  const home = mkdtempSync(join(tmpdir(), 'bw-state-fixture-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const password = randomBytes(20).toString('hex')
  const data = randomBytes(64)
  const session = randomBytes(32).toString('base64')
  const userId = randomUUID()
  const checkout = { storeId: 'fixture', record: undefined }
  const commandFolders = []
  const results = { code: 0, stderr: '' }
  const bridge = () => ({
    checkout: async () => ({ ...checkout }),
    async commit(previous, next) {
      assert.equal(previous.record === checkout.record, true)
      assert.equal(commandFolders.every(folder => !existsSync(folder)), true)
      checkout.record = next
      return true
    },
  })
  const run = createBitwardenRunner({
    home, bridge, systemTemp: home, env: {},
    launch: { file: join(home, 'fake-node'), prefix: [], node: true },
    run: async (args, options) => {
      const folder = options.dataDir
      const file = join(folder, 'data.json')
      commandFolders.push(folder)
      if (args[0] === 'login') {
        assert.equal(options.password === password, true)
        assert.equal(args.includes(password), false)
        writeFileSync(file, data, { mode: 0o600 })
        return { ...results, stdout: session }
      }
      assert.equal(digest(readFileSync(file)), digest(data))
      if (args[0] === 'status') return { ...results,
        stdout: JSON.stringify({ success: true, data: { template: { status: 'unlocked', serverUrl: null, userId } } }) }
      return { ...results, stdout: '' }
    },
  })
  assert.equal((await loginBitwarden({ email: 'fixture@example.invalid', password }, run)).ok, true)
  assert.equal(digest(Buffer.from(checkout.record.value.data, 'base64')), digest(data))
  assert.equal((await run(['status'])).code, 0)
  assert.equal((await run(['logout'])).code, 0)
  assert.equal(checkout.record, undefined)
  assert.equal(commandFolders.every(folder => !existsSync(folder)), true)
})

test('a replaced managed CLI file gets no session before it is verified again', async t => {
  // On 4d1b8f021 the first no-session assertion finds a list launch with the session.
  const home = mkdtempSync(join(tmpdir(), 'bw-replaced-fixture-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const bwFile = join(home, 'bw.js')
  writeFileSync(bwFile, 'first build')
  const password = randomBytes(20).toString('hex')
  const data = randomBytes(64)
  const session = randomBytes(32).toString('base64')
  const userId = randomUUID()
  const checkout = { storeId: 'fixture', record: undefined }
  const launches = []
  const bridge = () => ({
    checkout: async () => ({ ...checkout }),
    async commit(previous, next) {
      assert.equal(previous.record === checkout.record, true)
      checkout.record = next
      return true
    },
  })
  const result = { code: 0, stderr: '' }
  const runner = createBitwardenRunner({
    home, bridge, systemTemp: home, env: {},
    launch: { file: join(home, 'fake-node'), prefix: [bwFile], node: true },
    async run(args, options) {
      const kind = args[0]
      launches.push({ kind, session: options.session })
      if (kind === '--version') return { ...result, stdout: '2026.10.1' }
      if (kind === 'login') {
        assert.equal(options.password === password, true)
        writeFileSync(join(options.dataDir, 'data.json'), data, { mode: 0o600 })
        return { ...result, stdout: session }
      }
      if (kind === 'status') return { ...result,
        stdout: JSON.stringify({ success: true, data: { template: { status: 'unlocked', serverUrl: null, userId } } }) }
      if (kind === 'list') return { ...result, stdout: '{"success":true,"data":{"object":"list","data":[]}}' }
      assert.fail('unexpected CLI command: ' + kind)
    },
  })
  const service = createVault({}, { managed: true, run: runner })
  assert.equal((await service.status()).state, 'locked')
  assert.equal((await service.login({ email: 'fixture@example.invalid', password })).ok, true)
  const connection = service.connection
  assert.equal((await service.listItems({ connection })).ok, true)
  assert.ok(launches.some(launch => launch.kind === 'list' && launch.session === session))

  const next = join(home, 'bw.js.next')
  writeFileSync(next, 'second build')
  renameSync(next, bwFile)
  launches.length = 0

  const answer = await service.listItems({ connection })
  assert.deepEqual(launches.filter(launch => launch.session !== undefined), [])
  assert.equal(answer.ok, false)
  assert.equal((await service.status()).state, 'locked')
  assert.deepEqual(launches.map(launch => launch.kind), ['--version', 'status'])
  assert.deepEqual(launches.filter(launch => launch.session !== undefined), [])
})

test('startup removes a tracked abandoned command and preserves unrelated folders', async t => {
  const home = mkdtempSync(join(tmpdir(), 'bw-cleanup-fixture-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const scratch = mkdtempSync(join(home, 'automagik-bw-'))
  const other = mkdtempSync(join(home, 'automagik-bw-'))
  const proof = randomUUID()
  const index = join(home, 'bw-scratch')
  mkdirSync(index, { mode: 0o700 })
  writeFileSync(join(index, proof), JSON.stringify({ pid: process.pid, folder: scratch }), { mode: 0o600 })
  writeFileSync(join(scratch, '.automagik-owner'), proof, { mode: 0o600 })
  writeFileSync(join(scratch, 'data.json'), randomBytes(60), { mode: 0o600 })
  await sweepBitwardenScratch({ home })
  assert.equal(existsSync(scratch), false)
  assert.equal(existsSync(other), true)
})

test('a runner created without a launch reports a missing CLI identity', () => {
  const run = createBitwardenRunner({ bridge: () => undefined })
  assert.equal(run.identity(), 'missing')
})
