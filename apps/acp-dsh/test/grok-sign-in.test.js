import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { AgentRun } from '../src/host/acp.js'
import { CliHomes, HOME_ENV } from '../src/host/cli-homes.js'
import { grokAccount, grokLaunch, grokSignedIn } from '../src/host/grok-account.js'
import { CliLogins, isLoginUrl, LINK_TTL_MS, STARTUP_MS } from '../src/host/login.js'
import { AGENTS } from '../src/host/agents.js'
import {
  cursorLoginUrl, grokLoginOutput, grokLoginUrl, grokLoginUrlWithoutCode, grokUserCode,
  invalidGrokLoginUrls,
} from './fixtures/grok-sign-in-cases.mjs'
import { cliBytes, OFF_ARGS } from './fixtures/grok-world.js'
import { plantWindowsRecord, proved } from './support/windows-record.js'

const id = 'acp-grok'
const settle = () => new Promise(resolve => setImmediate(resolve))
const scratch = t => {
  const dir = mkdtempSync(join(tmpdir(), 'grok-sign-in-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('the measured xAI device link is accepted with an optional user_code parameter', () => {
  assert.equal(isLoginUrl(id, grokLoginUrl), true)
  assert.equal(isLoginUrl(id, grokLoginUrlWithoutCode), true)
  for (const [label, value] of invalidGrokLoginUrls) {
    assert.equal(isLoginUrl(id, value), false, label)
  }
})

async function attempt(t, confirmation = true) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 })
  const home = scratch(t)
  const env = { HOME: home, [HOME_ENV]: home, GROK_HOME: join(home, '.grok'),
    GROK_DISABLE_AUTOUPDATER: '1', GROK_DISABLE_API_KEY_AUTH: '1' }
  const cli = join(home, 'grok')
  const child = new EventEmitter()
  Object.assign(child, {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null,
  })
  const close = (code, signal = null) => {
    child.exitCode = code
    child.signalCode = signal
    child.emit('close', code, signal)
  }
  const kills = []
  child.kill = signal => {
    kills.push(signal)
    queueMicrotask(() => close(null, signal))
    return true
  }
  const writes = []
  child.stdin.on('data', chunk => writes.push(String(chunk)))
  const spawns = []
  const checks = []
  const logins = new CliLogins({
    now: () => Date.now(),
    resolve: async () => ({ cli, env }),
    grokStatus: async (...args) => {
      checks.push(args)
      return checks.length === 1 ? false : confirmation
    },
    spawn: (...args) => { spawns.push(args); return child },
  })
  t.after(() => logins.dispose())
  const started = logins.start(id)
  await settle()
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0][0], cli)
  assert.deepEqual(spawns[0][1], ['--no-auto-update', 'login', '--device-auth'])
  assert.equal(spawns[0][2].cwd, home)
  for (const [key, value] of Object.entries(env)) assert.equal(spawns[0][2].env[key], value)
  assert.ok(isAbsolute(spawns[0][2].env.BROWSER))
  return { child, checks, close, kills, writes,
    view: () => logins.status(id, started.attemptId),
    cancel: () => logins.cancel(id, started.attemptId) }
}

test('Grok reads the split device prompt on stderr and confirms only after exit zero', async t => {
  const h = await attempt(t)
  h.child.stdout.write('https://example.test/ignored\n')
  assert.equal(h.view().status, 'starting')
  const [prefix, prompt] = grokLoginOutput.split('Confirm this code in your browser:')
  h.child.stderr.write(prefix)
  assert.equal(h.view().status, 'starting')
  assert.equal(h.view().url, undefined)
  const output = `Confirm this code in your browser:${prompt}`
  for (let at = 0; at < output.length; at += 7) h.child.stderr.write(output.slice(at, at + 7))
  const waiting = h.view()
  assert.equal(waiting.status, 'waiting')
  assert.equal(waiting.url, grokLoginUrl)
  assert.equal(waiting.userCode, grokUserCode)
  assert.equal(waiting.prompt, undefined)
  assert.equal(waiting.expiresBy, 'app')
  assert.equal(waiting.expiresAt, Date.now() + LINK_TTL_MS)
  assert.deepEqual(h.writes, [])
  assert.equal(h.checks.length, 1)
  h.close(0)
  await settle()
  assert.equal(h.view().status, 'ready')
  assert.equal(h.view().url, undefined)
  assert.equal(h.view().userCode, undefined)
  assert.equal(h.checks.length, 2)
})

for (const [label, output] of [
  ['Cursor link', `${cursorLoginUrl}\n${grokLoginOutput}`],
  ['missing printed code', grokLoginOutput.replace(`  ${grokUserCode}\n`, '')],
  ['mismatched printed code', grokLoginOutput.replace(`  ${grokUserCode}\n`, '  WXYZ-ABCD\n')],
  ['link without a code parameter', grokLoginOutput.replace(grokLoginUrl, grokLoginUrlWithoutCode)],
]) {
  test(`Grok refuses a ${label}`, async t => {
    const h = await attempt(t)
    h.child.stderr.write(output)
    assert.equal(h.view().status, 'failed')
    assert.equal(h.view().cause, 'unsupported sign-in link')
    assert.equal(h.view().url, undefined)
    assert.equal(h.view().userCode, undefined)
    assert.equal(h.checks.length, 1)
  })
}

for (const [label, action, status, checks] of [
  ['startup timeout', () => {}, 'failed', 1],
  ['nonzero exit', h => h.close(1), 'failed', 1],
  ['sign-in outside the home', h => h.close(0), 'failed', 2],
  ['cancel', h => h.cancel(), 'cancelled', 1],
  ['link expiry', () => {}, 'expired', 1],
]) {
  test(`Grok login ends on ${label}`, async t => {
    const outside = label === 'sign-in outside the home'
    const h = await attempt(t, outside ? 'outside' : true)
    if (label !== 'startup timeout') {
      h.child.stderr.write(grokLoginOutput)
      assert.equal(h.view().status, 'waiting')
    }
    action(h)
    if (label === 'startup timeout') t.mock.timers.tick(STARTUP_MS)
    if (label === 'link expiry') t.mock.timers.tick(LINK_TTL_MS)
    await settle()
    assert.equal(h.view().status, status)
    assert.equal(h.view().url, undefined)
    assert.equal(h.checks.length, checks)
    if (outside) assert.equal(h.view().cause, 'sign-in outside home')
    if (['cancel', 'startup timeout', 'link expiry'].includes(label)) {
      assert.deepEqual(h.kills, ['SIGTERM'])
    }
  })
}

test('startup recovery clears Grok ownership with Windows Job exit proof', async t => {
  const root = scratch(t)
  const probes = []
  const homes = new CliHomes(root, {
    probe: request => { probes.push(request); return proved(request) },
  })
  t.after(() => homes.dispose())
  const home = homes.environment('grok').HOME
  const record = plantWindowsRecord(root, home)
  assert.equal(await homes.recoverLogins('grok'), true)
  assert.equal(existsSync(record.file), false)
  assert.equal(existsSync(record.control), false)
  assert.equal(probes.length, 1)
  assert.equal(probes[0].job, record.job)
  assert.equal(homes.environment('grok').HOME, home)
})

const unixOnly = { skip: process.platform === 'win32' && 'the fake CLI uses a POSIX shebang' }
for (const [label, control, file, expected] of [
  ['method absent', { cachedToken: false }, true, false],
  ['authenticate succeeds with file', { cachedToken: true, authMeta: {
    team_name: 'Test team', is_team_principal: true, backend_billed: true, subscription_tier: 'Test tier',
  } }, true, true],
  ['authenticate succeeds without file', { cachedToken: true }, false, 'outside'],
  ['authentication required', { cachedToken: true, auth: 'required' }, true, false],
  ['other authentication failure', { cachedToken: true, auth: 'error' }, true, undefined],
  ['timeout', { cachedToken: true, auth: 'wait' }, true, undefined],
]) {
  test(`Grok status: ${label}`, unixOnly, async t => {
    const dir = scratch(t)
    const homes = new CliHomes(join(dir, 'homes'))
    t.after(() => homes.dispose())
    const env = homes.environment('grok', { PATH: process.env.PATH })
    if (file) {
      mkdirSync(env.GROK_HOME, { recursive: true })
      writeFileSync(join(env.GROK_HOME, 'auth.json'), '{}')
    }
    const cli = join(dir, 'grok')
    writeFileSync(cli, cliBytes(dir, '9.9.9'), { mode: 0o755 })
    writeFileSync(join(dir, 'acp-test-config.json'), JSON.stringify(control))
    class Run extends AgentRun {
      constructor(spec) {
        assert.equal(spec.startMs, 15_000)
        super({ ...spec, startMs: control.auth === 'wait' ? 1000 : spec.startMs })
      }
      async start(options) {
        await super.start(options)
        if (control.authMeta) {
          assert.deepEqual(this.grokAuthMeta, {
            team_name: 'team', is_team_principal: true, backend_billed: true, auth_mode: undefined,
          })
          assert.throws(() => this.conn.readGrokBilling('session/prompt'), /Unsupported Grok Build billing method/)
        }
      }
    }
    assert.equal(await grokSignedIn(cli, env, { Run }), expected)
    const trace = readFileSync(join(dir, 'trace.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    const methods = control.cachedToken ? ['initialize', 'authenticate'] : ['initialize']
    assert.deepEqual(trace[0].args, OFF_ARGS)
    assert.deepEqual(trace.filter(row => row.method).map(row => row.method), methods)
    for (const row of trace.filter(row => row.method === 'authenticate')) {
      assert.equal(row.methodId, 'cached_token')
      assert.equal(row.headless, true)
    }
    assert.equal(grokLaunch(cli, env).sessionAuth, AGENTS[id].sessionAuth)
    if (control.authMeta) assert.deepEqual(await grokAccount(cli, env, Run), { kind: 'account', org: 'Test team', plan: 'Test tier' })
  })
}
