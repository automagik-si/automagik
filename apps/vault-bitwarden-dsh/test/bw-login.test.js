import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { createVault } from '../src/adapter.js'
import { createBitwardenRunner, loginOutcome, plainText, readDemand } from '../src/connect.js'
import { startBw } from '../../vault-dsh/src/run.js'

const credentials = { email: 'fixture@example.invalid', password: 'synthetic fixture password' }
const session = Buffer.alloc(32, 73).toString('base64')
const codePrompt = '? Two-step login code: '
const devicePrompt = '? New device verification required. Enter OTP sent to login email: '
const list = '? Two-step login method: (Use arrow keys)\n❯ Authenticator App\n  Email\n  ──────────────\n  Cancel'
const allMethods = list.replace('  Email', '  Yubico OTP Security Key\n  Email')
const euServer = 'https://vault.bitwarden.eu'
const wrongCode = 'Two-step token is invalid. Try again.'
const wrongDevice = 'invalid new device otp'
const expired = 'Your session has timed out. Please go back and try logging in again.'
const unsupported = 'No providers available for this client.'
const rate = 'Rate limit exceeded. Try again later.'
const denied = (host = 'vault.bitwarden.com') =>
  'Invalid master password. Confirm your email is correct and your account was created on ' + host + '.'
const fail = code => ({ ok: false, code })
const completed = (code, stdout, stderr = '') => ({ code, stdout, stderr })
const success = (data, stderr) => completed(0, JSON.stringify({ success: true, data }), stderr)
const failure = message => completed(1, JSON.stringify({ success: false, message }))
const notice = folder => 'Could not find data file, "' + join(folder, 'data.json') + '"; creating it instead.\n'

function clock() {
  const scheduled = new Map()
  return {
    setTimeout(callback, ms) {
      const id = {}
      scheduled.set(id, { callback, ms })
      return id
    },
    clearTimeout(id) { scheduled.delete(id) },
    fire(ms) {
      const [id, timer] = [...scheduled].find(([, timer]) => timer.ms === ms) ?? []
      assert.ok(timer, 'expected a ' + ms + ' ms timer')
      scheduled.delete(id)
      timer.callback()
    },
  }
}

function fixture(t, { chunks = [codePrompt], configOutput = 'Saved setting `config`.',
  statusResponse, timers, legTimeout, holdStatus } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'bw-interactive-'))
  const bwFile = join(home, 'bw.js')
  writeFileSync(bwFile, 'fixture build')
  const calls = [], starts = [], reviews = [], commits = []
  const launched = Promise.withResolvers()
  const checkout = { storeId: 'fixture', revision: 1, record: undefined }
  const userId = randomUUID()
  const storage = {
    async checkout(review) { reviews.push(review); return { ...checkout } },
    async commit(previous, record, signal) {
      if (signal.aborted || previous.revision !== checkout.revision || previous.record !== checkout.record) return false
      assert.equal(starts.every(start => !existsSync(start.folder)), true, 'remove staged login data before commit')
      commits.push(record)
      checkout.record = record
      return true
    },
  }
  const run = createBitwardenRunner({
    home, systemTemp: home, env: {}, bridge: () => storage, timers, legTimeout,
    launch: { file: join(home, 'fake-node'), prefix: [bwFile], node: true },
    async run(args, options) {
      calls.push({ args, options })
      const { dataDir, session: credential } = options
      if (args[0] === '--version') return completed(0, '2026.10.1')
      if (args[0] === 'config') return completed(0, configOutput, notice(dataDir))
      if (args[0] === 'lock') return completed(0, '')
      assert.deepEqual(args, ['status'])
      if (credential !== undefined && statusResponse !== undefined) return statusResponse
      const serverUrl = calls.some(call => call.args[0] === 'config' && call.options.dataDir === dataDir) ? euServer : null
      if (credential === undefined && holdStatus !== undefined) await holdStatus
      return success({ template: { status: credential ? 'unlocked' : 'unauthenticated', serverUrl, userId } })
    },
    start(args, options) {
      const done = Promise.withResolvers()
      const writes = []
      let listener, killed = false
      const kill = () => { killed = true; done.resolve({ failure: 'cancelled' }) }
      options.signal.addEventListener('abort', kill, { once: true })
      const end = (result, { data = result.code === 0 } = {}) => {
        if (data) writeFileSync(join(options.dataDir, 'data.json'), '{"fixture":true}', { mode: 0o600 })
        done.resolve(result)
      }
      const child = {
        args, options, writes, end, get killed() { return killed },
        folder: options.dataDir, emit: value => listener(value),
        handle: {
          done: done.promise.finally(() => options.signal.removeEventListener('abort', kill)), kill,
          write(value) { writes.push(value + '\n'); return true },
          onStderr(next) { listener = next; for (const chunk of chunks) next(chunk) },
        },
      }
      starts.push(child)
      launched.resolve(child)
      return child.handle
    },
  })
  t.after(async () => {
    for (const child of starts) child.handle.kill()
    rmSync(home, { recursive: true, force: true })
  })
  return { run, userId, calls, starts, checkout, reviews, commits, launched: launched.promise,
    verify: () => run(['--version']),
    replace() {
      writeFileSync(bwFile + '.next', 'replacement CLI')
      renameSync(bwFile + '.next', bwFile)
    },
  }
}

test('readDemand parses the CLI prompts and ignores redraws and unrelated warnings', () => {
  for (const [prompt, kind] of [[codePrompt, 'code'], [devicePrompt, 'device']]) {
    assert.deepEqual(readDemand(prompt), { kind })
    assert.deepEqual(readDemand('\x1b[2K\r\x1b[1m' + prompt + '\x1b[22m'), { kind })
  }
  assert.equal(plainText('\x1b]0;title\x07\x1b]1;title\x1b\\\x1b7\x1b8a\rb'), 'a\nb')
  assert.deepEqual(readDemand(list), { kind: 'method', methods: [0, 1] })
  assert.deepEqual(readDemand('\x1b[2K' + allMethods + '\x1b[12D'), { kind: 'method', methods: [0, 3, 1] })
  assert.deepEqual(readDemand(list.replace('❯', '>')), { kind: 'method', methods: [0, 1] })
  assert.equal(readDemand(list.replace('Cancel', 'Can')), undefined)
  assert.deepEqual(readDemand('? Two-step login method:\n  Cancel'), { kind: 'refused' })
  assert.equal(readDemand(codePrompt + '123456\n', 'code'), undefined)
  assert.deepEqual(readDemand(list + '\n' + codePrompt, 'method'), { kind: 'code' })
  for (const prompt of ['Master password:', 'Email address:', 'client_id:', 'client_secret:']) {
    assert.deepEqual(readDemand(codePrompt + '\n? ' + prompt), { kind: 'refused' })
  }
  assert.equal(readDemand('fixture warning only\n'), undefined)
  const folder = join(tmpdir(), 'Master password:')
  assert.deepEqual(readDemand(notice(folder) + codePrompt, undefined, folder), { kind: 'code' })
})

test('loginOutcome accepts only the CLI JSON envelope and maps the documented failures', () => {
  for (const [message, code] of [[denied(), 'password'], [denied('vault.bitwarden.eu'), 'password'],
    [wrongCode, 'wrong-code'], [wrongDevice, 'wrong-code'], ['Code is required.', 'wrong-code'],
    [unsupported, 'unsupported'], [rate, 'rate'], [expired, 'expired'], ['Error: ' + expired, 'expired'],
    ['Login failed. No provider selected.', 'login'], ['Two-step login code is required.', 'login']]) {
    assert.deepEqual(loginOutcome(failure(message)), fail(code))
  }
  assert.deepEqual(loginOutcome(success({ raw: session }, codePrompt)), { ok: true, session })
  assert.deepEqual(loginOutcome(success({ raw: session + '\n' })), fail('login'))
  assert.deepEqual(loginOutcome(success({ raw: 'invalid' })), fail('login'))
  assert.deepEqual(loginOutcome(completed(1, 'not JSON', wrongCode)), fail('login'))
  assert.deepEqual(loginOutcome({ ...failure(wrongCode), code: 2 }), fail('login'))
})

test('single-method login sends the code only on stdin and publishes after status', async t => {
  const f = fixture(t, { chunks: ['\x1b[2K? Two-step ', 'login code: '] })
  await f.verify()
  const login = f.run.login(credentials)
  assert.deepEqual(await login.next(), { kind: 'code' })
  const child = await f.launched
  assert.equal(login.answer('718254'), true)
  assert.deepEqual(child.writes, ['718254\n'])
  child.end(success({ raw: session }, codePrompt + '718254\n'))
  assert.deepEqual(await login.next(), { ok: true, session, account: { identity: 'bw:https://vault.bitwarden.com#' + f.userId } })
  assert.deepEqual(child.args, ['login', credentials.email, '--passwordenv', 'BW_PASSWORD'])
  assert.equal(child.options.password, credentials.password)
  assert.ok([child, ...f.calls].every(({ args }) => args.every(
    arg => !arg.includes('718254') && !arg.includes(credentials.password))))
  assert.ok(f.calls.every(({ options }) => options.password === undefined))
  assert.equal(f.commits.length, 1)
  assert.equal((await f.run(['login'])).failure, 'refused')
})

test('an offered email method reaches the next prompt by its list position', async t => {
  const f = fixture(t, { chunks: [list.slice(0, -2), list.slice(-2)] })
  await f.verify()
  const login = f.run.login(credentials)
  assert.deepEqual(await login.next(), { kind: 'method', methods: [0, 1] })
  const child = await f.launched
  assert.equal(login.choose(2), true)
  child.emit('\x1b[2K? Two-step login method: Email\n')
  child.emit(codePrompt)
  assert.deepEqual(await login.next(), { kind: 'code' })
  assert.equal(login.answer(' 718-254 '), true)
  child.end(success({ raw: session }))
  assert.equal((await login.next()).ok, true)
  assert.deepEqual(child.writes, ['2\n', '718254\n'])
})

test('new-device verification answers the distinct prompt', async t => {
  const f = fixture(t, { chunks: [devicePrompt] })
  await f.verify()
  const login = f.run.login(credentials)
  assert.deepEqual(await login.next(), { kind: 'device' })
  const child = await f.launched
  assert.equal(login.answer(' 483920 '), true)
  assert.deepEqual(child.writes, ['483920\n'])
  child.end(success({ raw: session }))
  assert.equal((await login.next()).ok, true)
})

for (const [kind, prompt, message] of [['two-step', codePrompt, wrongCode], ['new-device', devicePrompt, wrongDevice]]) {
  test('a wrong ' + kind + ' code ends the attempt and deletes its scratch folder', async t => {
    const f = fixture(t, { chunks: [prompt] })
    await f.verify()
    const login = f.run.login(credentials)
    await login.next()
    const child = await f.launched
    login.answer('483920')
    child.end(failure(message))
    assert.deepEqual(await login.next(), fail('wrong-code'))
    assert.equal(existsSync(child.folder), false)
    assert.deepEqual(f.commits, [])
  })
}

test('EU config and login share the staged folder and record the EU account', async t => {
  const f = fixture(t)
  await f.verify()
  const login = f.run.login({ ...credentials, server: 'eu' })
  await login.next()
  const child = await f.launched
  const config = f.calls.find(call => call.args[0] === 'config')
  assert.deepEqual(config.args, ['config', 'server', euServer])
  assert.equal(config.options.dataDir, child.folder)
  assert.equal(config.options.password, undefined)
  login.answer('718254')
  child.end(success({ raw: session }))
  const answer = await login.next()
  assert.equal(answer.account.identity, 'bw:' + euServer + '#' + f.userId)
  assert.equal(f.commits[0].account, answer.account.identity)
})

test('an ambiguous EU config result never hands the CLI a password', async t => {
  const f = fixture(t, { configOutput: 'unexpected' })
  await f.verify()
  assert.deepEqual(await f.run.login({ ...credentials, server: 'eu' }).next(), fail('login'))
  assert.deepEqual(f.starts, [])
})

test('unsupported, rate-limited and timed-out CLI responses stay specific', async t => {
  for (const [message, code] of [[unsupported, 'unsupported'], [rate, 'rate'], [expired, 'expired']]) {
    const f = fixture(t, { chunks: [] })
    await f.verify()
    const login = f.run.login(credentials)
    const child = await f.launched
    child.end(failure(message))
    assert.deepEqual(await login.next(), fail(code))
    assert.equal(existsSync(child.folder), false)
  }
})

test('an unexpected credential prompt, a silent leg and cancellation kill the child', async t => {
  for (const mode of ['refused prompt', 'silent', 'cancel']) {
    const timers = clock()
    const chunks = mode === 'refused prompt' ? ['? Master password: '] : []
    const f = fixture(t, { chunks, timers, legTimeout: 20 })
    await f.verify()
    const login = f.run.login(credentials)
    const child = await f.launched
    if (mode === 'silent') timers.fire(20)
    if (mode === 'cancel') login.cancel()
    assert.deepEqual(await login.next(), fail('login'))
    assert.equal(child.killed, true)
    assert.equal(existsSync(child.folder), false)
    assert.deepEqual(f.commits, [])
  }
})

test('an unverified or replaced CLI receives neither password, code nor session', async t => {
  const unverified = fixture(t)
  assert.deepEqual(await unverified.run.login(credentials).next(), fail('version'))
  assert.deepEqual(unverified.starts, [])
  for (const when of ['at the prompt', 'after success']) {
    const f = fixture(t)
    await f.verify()
    const login = f.run.login(credentials)
    await login.next()
    const child = await f.launched
    if (when === 'at the prompt') {
      f.replace()
      login.answer('718254')
      assert.deepEqual(child.writes, [])
      assert.equal(child.killed, true)
    } else {
      login.answer('718254')
      child.end(success({ raw: session }))
      f.replace()
    }
    assert.deepEqual(await login.next(), fail('version'))
    assert.deepEqual(f.calls.filter(call => call.options.session !== undefined), [])
    assert.deepEqual(f.commits, [])
  }
})

test('a status poll completes without reaching or disturbing the waiting login child', async t => {
  const f = fixture(t)
  const service = createVault({}, { managed: true, run: f.run })
  const answer = await service.login(credentials)
  assert.equal(answer.step.kind, 'code')
  const child = await f.launched
  assert.equal((await service.status()).state, 'unauthenticated')
  assert.notEqual(f.calls.at(-1).options.dataDir, child.folder)
  assert.equal(child.killed, false)
  assert.deepEqual(child.writes, [])
  await service.dispose()
})

test('a status probe sent before a sign-in finishes does not lock the new session', async t => {
  const hold = Promise.withResolvers()
  const f = fixture(t, { holdStatus: hold.promise })
  const service = createVault({}, { managed: true, run: f.run })
  const first = await service.login(credentials)
  assert.equal(first.step.kind, 'code')
  const child = await f.launched
  const poll = service.status()                       // sent with no session, held in the fake
  const complete = service.login({ attempt: first.step.attempt, code: '718254' })
  await Promise.resolve()
  assert.deepEqual(child.writes, ['718254\n'])         // same pattern as :371-373
  child.end(success({ raw: session }))
  assert.deepEqual(await complete, { ok: true })
  hold.resolve()
  assert.notEqual((await poll).state, 'unlocked')
  await new Promise(setImmediate)
  assert.equal(service.connection, 'bw:https://vault.bitwarden.com#' + f.userId)
  assert.equal(f.calls.some(({ args }) => args[0] === 'lock'), false)
  await service.dispose()
})

test('a fresh checkout tolerates other secret edits but refuses a record that appeared during login', async t => {
  for (const conflicting of [false, true]) {
    const f = fixture(t)
    const review = { storeId: f.checkout.storeId }
    await f.verify()
    const login = f.run.login({ ...credentials, review })
    await login.next()
    const child = await f.launched
    f.checkout.revision++
    if (conflicting) f.checkout.record = { account: 'existing' }
    login.answer('718254')
    child.end(success({ raw: session }))
    const outcome = await login.next()
    assert.deepEqual(f.reviews, [review, undefined])
    if (conflicting) {
      assert.deepEqual(outcome, fail('login'))
      assert.equal(f.checkout.record.account, 'existing')
      assert.deepEqual(f.commits, [])
    } else {
      assert.equal(outcome.ok, true)
      assert.equal(f.commits.length, 1)
    }
  }
})

test('publication requires both a clean account status and a readable data file', async t => {
  for (const missing of ['account', 'data']) {
    const f = fixture(t, { statusResponse: missing === 'account'
      ? success({ template: { status: 'unlocked', serverUrl: null } })
      : undefined })
    await f.verify()
    const login = f.run.login(credentials)
    await login.next()
    const child = await f.launched
    login.answer('718254')
    child.end(success({ raw: session }), { data: missing !== 'data' })
    assert.deepEqual(await login.next(), fail('login'))
    assert.deepEqual(f.commits, [])
  }
})

test('the adapter publishes step shapes and keeps an attempt after an invalid method or code', async t => {
  const f = fixture(t, { chunks: [list] })
  const service = createVault({}, { managed: true, run: f.run })
  const first = await service.login(credentials)
  const { attempt } = first.step
  assert.match(attempt, /^[a-f\d-]{36}$/)
  assert.deepEqual(first, { ...fail('step'), step: { kind: 'method', attempt, methods: [0, 1] } })
  assert.deepEqual(await service.login({ attempt: randomUUID(), code: '718254' }), fail('login'))
  assert.deepEqual(await service.login({ attempt, method: 3 }), fail('format'))
  const child = await f.launched
  assert.deepEqual(child.writes, [])
  const answer = service.login({ attempt, method: 1 })
  await Promise.resolve()
  assert.deepEqual(child.writes, ['2\n'])
  child.emit(codePrompt)
  const next = await answer
  const id = next.step.attempt
  assert.deepEqual(next, { ...fail('step'), step: { kind: 'code', attempt: id, method: 1 } })
  assert.deepEqual(await service.login({ attempt: id, code: '718\n254' }), fail('format'))
  assert.deepEqual(await service.login({ attempt: id, code: 'c'.repeat(44) }), fail('format'))
  assert.deepEqual(child.writes, ['2\n'])
  const complete = service.login({ attempt: id, code: '718254' })
  await Promise.resolve()
  assert.deepEqual(child.writes, ['2\n', '718254\n'])
  child.end(success({ raw: session }))
  assert.deepEqual(await complete, { ok: true })
  assert.equal(service.connection, 'bw:https://vault.bitwarden.com#' + f.userId)
  await service.dispose()
})

test('an idle step expires, kills the child and remembers the expired attempt id', async t => {
  const f = fixture(t)
  const timers = clock()
  const service = createVault({}, { managed: true, run: f.run, timers })
  const { step } = await service.login(credentials)
  timers.fire(290000)
  assert.deepEqual(await service.login({ attempt: step.attempt, code: '718254' }), fail('expired'))
  await service.dispose()
  const child = await f.launched
  assert.equal(child.killed, true)
  assert.equal(existsSync(child.folder), false)
})

test('lock and dispose both wait for an interactive login and its scratch folder to close', async t => {
  for (const action of ['lock', 'dispose']) {
    const f = fixture(t)
    const service = createVault({}, { managed: true, run: f.run })
    assert.equal((await service.login(credentials)).step.kind, 'code')
    await service[action]()
    const child = await f.launched
    assert.equal(child.killed, true)
    assert.equal(existsSync(child.folder), false)
  }
})

test('a changed CLI fails login before spawn and a poll locks a waiting attempt', async t => {
  const f = fixture(t)
  const service = createVault({}, { managed: true, run: f.run })
  await service.status()
  f.replace()
  assert.deepEqual(await service.login(credentials), fail('login'))
  assert.deepEqual(f.starts, [])
  assert.equal((await service.status()).state, 'unauthenticated')
  const { step } = await service.login(credentials)
  assert.equal(step.kind, 'code')
  f.replace()
  await assert.rejects(service.status(), { message: 'The vault did not answer.' })
  const child = await f.launched
  assert.equal(child.killed, true, 'the identity mismatch invalidated the lifetime')
  assert.deepEqual(await service.login({ attempt: step.attempt, code: '718254' }), fail('login'))
  assert.deepEqual(child.writes, [])
  await service.dispose()
})

test('a poll that sees replacement at status dispatch still invalidates a waiting login', async t => {
  const f = fixture(t)
  const run = Object.assign((args, options) => {
    if (args[0] === 'status') f.replace()
    return f.run(args, options)
  }, f.run)
  const service = createVault({}, { managed: true, run })
  const { step } = await service.login(credentials)
  const child = await f.launched
  await assert.rejects(service.status(), { message: 'The vault did not answer.' })
  assert.equal(child.killed, true)
  assert.deepEqual(await service.login({ attempt: step.attempt, code: '718254' }), fail('login'))
  assert.deepEqual(child.writes, [])
  await service.dispose()
})

const pinnedBw = process.env.AUTOMAGIK_TEST_PINNED_BW

test('pinned Inquirer accepts pipe answers and renders the supported prompts (T-R3)', { skip: !pinnedBw, timeout: 5000 }, async () => {
  const inquirer = createRequire(pinnedBw)('inquirer')
  async function ask(question, kind, line) {
    const input = new PassThrough()
    const output = new PassThrough()
    let stderr = ''
    const ready = Promise.withResolvers()
    output.on('data', chunk => {
      stderr += chunk.toString('utf8')
      const demand = readDemand(stderr)
      if (demand !== undefined) ready.resolve(demand)
    })
    const result = inquirer.createPromptModule({ input, output })(question)
    try {
      const demand = await ready.promise
      assert.deepEqual(demand, kind === 'method' ? { kind, methods: [0, 3, 1] } : { kind })
      input.write(line + '\n')
      return await result
    } finally {
      input.destroy()
      output.destroy()
    }
  }
  const choices = ['Authenticator App', 'Yubico OTP Security Key', 'Email', new inquirer.Separator(), 'Cancel']
  assert.deepEqual(await ask({ type: 'list', name: 'method', message: 'Two-step login method:', choices }, 'method', '3'),
    { method: 'Email' })
  assert.deepEqual(await ask({ type: 'input', name: 'code', message: 'Two-step login code:' }, 'code', '718254'),
    { code: '718254' })
})

// As with the pinned status probe, the CLI can fetch unauthenticated settings.
test('pinned bw prompts over pipes and reports errors without credentials (T-R2)', { skip: !pinnedBw, timeout: 60000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'bw-interactive-pinned-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  for (const { args, prompt, line, message } of [
    { args: ['login'], prompt: 'Email address:', line: 'not-an-address', message: 'Email address is invalid.' },
    { args: ['login', credentials.email], prompt: 'Master password:', line: '', message: 'Master password is required.' },
  ]) {
    const folder = mkdtempSync(join(home, 'login-'))
    const child = startBw(args, { dataDir: folder, signal: AbortSignal.timeout(25000) }, {
      resolveHelper: () => ({ file: process.execPath, prefix: [pinnedBw], node: true }), cwd: folder,
    })
    let stderr = ''
    const ready = Promise.withResolvers()
    child.onStderr(chunk => {
      stderr += chunk
      if (plainText(stderr).includes(prompt)) ready.resolve(true)
    })
    try {
      assert.equal(await Promise.race([ready.promise, child.done.then(() => false)]), true, prompt)
      assert.equal(child.write(line), true)
      const answer = await child.done
      assert.equal(answer.code, 1)
      assert.deepEqual(JSON.parse(answer.stdout), { success: false, message })
    } finally {
      child.kill()
      await child.done
    }
  }
})
