import assert from 'node:assert/strict'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { CLI_CHECK_EVERY_MS } from '../src/host/clis.js'
import { GROK, grokWorld, OFF_ARGS, recordedLink, until } from './fixtures/grok-world.js'

test('Grok Build installs on click, signs in privately and sends only proven turns', {
  skip: process.platform === 'win32' && 'the fake Grok executable uses a POSIX shebang',
  timeout: 65_000,
}, async t => {
  let usageProven = false
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const w = grokWorld(t, { grokUsageRule: text => ({
    ok: usageProven && text.trim() === 'SIMULATED: included usage only', why: 'unqualified',
  }) })
  const first = await w.row()
  assert.ok(first, 'Coding agents is missing the Grok Build row (acp-grok)')
  assert.equal(first.on, false)
  assert.equal(first.cli.state, 'missing')
  assert.equal(first.cli.install, 'manual')
  const installDir = join(w.home, 'grok')
  assert.equal(existsSync(installDir), false)
  assert.deepEqual(w.feed.calls, [])
  assert.deepEqual(w.trace(), [])

  w.config.grok = true
  w.ctx.emit('loader/volatile-update')
  t.mock.timers.tick(5000)
  t.mock.timers.tick(CLI_CHECK_EVERY_MS)
  await w.service.retry(GROK)
  await w.service.refresh()
  await w.settle()
  assert.deepEqual(w.feed.calls, [])
  assert.deepEqual(w.trace(), [])
  t.mock.timers.reset()

  await w.service.installCli(GROK)
  await w.settle()
  const installed = await w.row()
  assert.equal(installed.cli.state, 'ready')
  assert.equal(installed.cli.managed, true)
  assert.equal(installed.cli.updates, 'app')
  assert.equal(installed.cli.version, '9.9.9')
  const versions = () => readdirSync(installDir).filter(name => /^\d/.test(name)).sort()
  const [original] = versions()
  assert.equal(versions().length, 1)
  assert.deepEqual(readdirSync(join(installDir, original)), ['bin'])
  assert.deepEqual(w.feed.calls, ['latest', 'agent-host-9.9.9-linux-x86_64.sha256',
    'agent-host-9.9.9-linux-x86_64.gz'])

  w.feed.version = '9.9.10'
  await w.service.retry(GROK)
  await w.settle()
  assert.equal((await w.row()).cli.version, '9.9.10')
  assert.equal(versions().length, 2)
  w.feed.calls.length = 0
  await w.service.retry(GROK)
  await w.settle()
  // The manifest includes the checksum. Reading the same version never downloads a binary.
  assert.deepEqual(w.feed.calls, ['latest', 'agent-host-9.9.10-linux-x86_64.sha256'])
  assert.equal(versions().length, 2)
  assert.equal(w.trace().some(event => event.version === '1.0.0'), false)

  const signIn = await w.service.loginStart(GROK, { label: 'test-bot' })
  const waiting = attemptId => until(() => {
    const attempt = w.service.loginStatus(GROK, attemptId)
    return attempt?.status === 'waiting' ? attempt : undefined
  }, 'the simulated sign-in link')
  const link = await waiting(signIn.attemptId)
  assert.equal(link.url, recordedLink)
  assert.equal(link.userCode, undefined)
  assert.equal(link.prompt, undefined)
  assert.equal(link.expiresBy, 'app')
  assert.equal(JSON.stringify(await w.service.status()).includes(recordedLink), false)
  const login = w.trace().find(event => event.cli === 'login')
  assert.ok(login.env.HOME.startsWith(join(w.dir, 'test-homes')))
  assert.equal(login.env.GROK_HOME, join(login.env.HOME, '.grok'))
  assert.equal(login.env.GROK_DISABLE_API_KEY_AUTH, '1')
  assert.equal(login.env.GROK_DISABLE_AUTOUPDATER, '1')
  assert.equal(login.hasApiKey, false)
  w.confirm()
  await until(() => w.service.loginStatus(GROK, signIn.attemptId)?.status === 'ready', 'ready')
  assert.equal((await w.row()).signedIn, true)
  const models = await until(async () => {
    const rows = await w.models()
    return rows.length > 0 ? rows : undefined
  }, 'the catalog')
  assert.deepEqual(models.map(row => row.id).sort(), ['grok-4.5', 'grok-4.7'])

  const releaseIdentity = w.service.botIdentity((id, options) => options?.policy
    ? { solverPolicy: { state: 'none' } } : { name: id })
  t.after(releaseIdentity)
  const text = chunks => chunks.map(chunk => JSON.stringify(chunk)).join('\n')
  const promptCount = () => w.trace().filter(event => event.method === 'session/prompt').length
  assert.match(text(await w.turn('grok-4.7')), /could not confirm that this message stays within/)
  assert.equal(promptCount(), 0)
  usageProven = true
  await w.service.endSession('test-bot')
  const before = w.trace().length
  assert.match(text(await w.turn('grok-4.7')), /SIMULATED Grok reply/)
  const sent = w.trace().slice(before)
  assert.deepEqual(sent.find(event => event.args)?.args, OFF_ARGS)
  assert.deepEqual(sent.map(event => event.method ?? event.cli).filter(event => event !== 'agent'),
    ['initialize', 'authenticate', 'session/new', 'session/set_config_option', 'usage',
      'session/prompt'])
  assert.equal(sent.find(event => event.method === 'authenticate')?.methodId, 'cached_token')
  assert.equal(sent.find(event => event.method === 'session/set_config_option')?.configId, 'model')

  for (const model of ['claude-opus-x', 'default']) {
    assert.match(text(await w.turn(model)), /Grok Build offers only the models/)
    assert.equal(promptCount(), 1)
  }
  assert.match(text(await w.turn('grok-4.7', 'report a tool')),
    /Grok Build tried to use a tool while native tools are off/)
  assert.equal(existsSync(join(w.dir, 'tool-side-effect')), false)

  await w.service.accountSignOutNative(GROK)
  assert.equal((await w.row()).signedIn, false)
  assert.match(text(await w.turn('grok-4.7')), /Settings/)
  rmSync(join(w.dir, 'confirm'))
  const fresh = await w.service.accountSwitch(GROK, { label: 'test-bot', fresh: true })
  const next = await waiting(fresh.attemptId)
  assert.equal(next.url, recordedLink)
  assert.notEqual(next.chatFresh, true, 'a fresh sign-in does not keep the previous home')
  const newLogin = w.trace().findLast(event => event.cli === 'login')
  assert.notEqual(newLogin.env.HOME, login.env.HOME)
  assert.equal(existsSync(join(newLogin.env.GROK_HOME, 'auth.json')), false)
  await w.service.loginCancel(GROK, fresh.attemptId)
})
