import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { AgentRun } from '../src/host/acp.js'
import { AGENTS } from '../src/host/agents.js'
import { CliHomes } from '../src/host/cli-homes.js'
import { GROK_BILLING_TEXT, GROK_USAGE_RULE, GROK_USAGE_TEXT, grokLaunch, grokUsageCheck } from '../src/host/grok-account.js'
import { cliBytes, GROK, grokWorld, OFF_ARGS, until } from './fixtures/grok-world.js'
import { nativeWorld } from './fixtures/managed-native-world.js'

const unixOnly = { skip: process.platform === 'win32' && 'the fake CLI uses a POSIX shebang' }
const model = 'grok-4.7'
const textOf = chunks => JSON.stringify(chunks)
const ownerOn = { name: 'Test Bot', nativeTools: true, nativeToolsAgent: GROK }
const onArgs = ['--no-auto-update', '--no-subagents', '--permission-mode', 'default',
  '--deny', 'image_to_video', '--deny', 'reference_to_video',
  'agent', '--no-leader', 'stdio']
const billingMethods = ['_x.ai/billing', '_x.ai/auto-topup-rule']

// Grok Build 1.0.45 billing.rs wire shapes. M2 measured only signed-out errors on 1.0.104.
const periodEnd = '2026-12-07T00:00:00Z'
const period = { currentPeriod: { start: '2026-11-30T00:00:00Z', end: periodEnd } }
const billing = { config: { ...period, creditUsagePercent: 25, prepaidBalance: {} } }
const topup = { rule: { minBeforeHittingSl: { val: 100 }, topupAmount: { val: 500 }, maxAmountPerMonth: { val: 1500 } } }
const auth = { team_name: '', is_team_principal: false, backend_billed: false }

function world(t, {
  read = () => ownerOn, managed = true, control = {},
} = {}) {
  const w = nativeWorld(t, { managed, identity: (_id, options) => options?.policy
    ? { solverPolicy: { state: 'none' } } : read() })
  const homes = new CliHomes(join(w.dir, 'homes'))
  t.after(() => homes.dispose())
  const env = homes.environment('grok', { PATH: process.env.PATH })
  mkdirSync(env.GROK_HOME, { recursive: true })
  writeFileSync(join(env.GROK_HOME, 'auth.json'), '{}')
  const cli = join(w.dir, 'grok')
  writeFileSync(cli, cliBytes(w.dir, '9.9.9'), { mode: 0o755 })
  const setControl = value => writeFileSync(join(w.dir, 'acp-test-config.json'), JSON.stringify(value))
  setControl(control)
  w.adapter.agents.set(GROK, {
    ...AGENTS[GROK], installed: () => true, bridge: false,
    catalog: w.claude.catalog, spawn: context => grokLaunch(cli, env, context),
  })
  const path = join(w.dir, 'trace.jsonl')
  const trace = () => readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse)
  return { ...w, env, setControl, trace,
    starts: () => trace().filter(event => event.cli === 'agent'),
    billingReads: () => trace().filter(event => billingMethods.includes(event.method)),
    prompts: () => trace().filter(event => event.method === 'session/prompt') }
}

for (const [label, options, level, args] of [
  ['saved ON', {}, 'workspace-write', onArgs],
  ['standalone', { managed: false }, 'workspace-write', onArgs],
  ['saved OFF', { read: () => ({ ...ownerOn, nativeTools: false }) }, 'workspace-write', OFF_ARGS],
  ['Read only', {}, 'read-only', OFF_ARGS],
  ['unknown level', {}, undefined, OFF_ARGS],
  ['policy blocked', { read: () => ({ ...ownerOn, nativeToolsBlocked: true }) },
    'workspace-write', OFF_ARGS],
]) {
  test(`Grok starts with the right tool arguments for ${label}`, unixOnly, async t => {
    const w = world(t, options)
    w.services.sandboxPolicy.resolve = () => ({ mode: level })
    const result = await w.chat('chat').turn('Hello', GROK, [], model)
    assert.match(textOf(result), /SIMULATED Grok reply/)
    assert.deepEqual(w.starts().map(event => event.args), [args])
    const [start] = w.starts()
    assert.equal(start.env.GROK_DISABLE_API_KEY_AUTH, '1')
    assert.equal(start.hasApiKey, false)
    const trace = w.trace()
    assert.equal(trace.some(event => event.method === 'session/set_mode'), false)
    assert.deepEqual(trace.filter(event => event.method === 'session/new').map(event => event._meta),
      [{ yoloMode: false, autoMode: false }])
    assert.equal(w.prompts().length, 1)
  })
}

test('Grok refuses the turn when it advertises modes without default', unixOnly, async t => {
  const w = world(t, { control: { modes: { currentModeId: 'plan', availableModes: [{ id: 'plan' }] } } })
  const result = await w.chat('chat').turn('Hello', GROK, [], model)
  assert.match(textOf(result), /would not take DSH's permission level: it offers none of the modes default \(it offers plan\)/)
  assert.equal(result.at(-1).reason.failure.code, 'ACP_AGENT')
  assert.equal(w.trace().some(event => event.method === 'session/set_mode'), false)
  assert.deepEqual(w.prompts(), [])
})

test('a level drop replaces a live ON Grok process with an OFF process', unixOnly, async t => {
  const w = world(t)
  const chat = w.chat('chat')
  assert.match(textOf(await chat.turn('First', GROK, [], model)), /SIMULATED Grok reply/)
  const drop = { type: 'sandbox/mode', data: { mode: 'read-only' } }
  chat.session.append(drop.type, drop.data)
  w.adapter.noteEvent(chat.session, drop)
  assert.match(textOf(await chat.turn('Second', GROK, [], model)), /SIMULATED Grok reply/)
  const [on, off] = w.starts()
  assert.deepEqual([on.args, off.args], [onArgs, OFF_ARGS])
  assert.notEqual(on.pid, off.pid)
  assert.deepEqual(w.prompts().map(event => event.pid), [on.pid, off.pid])
})

test('the real catalog and status probe start Grok with OFF arguments', unixOnly, async t => {
  const w = grokWorld(t)
  w.config.grok = true
  w.ctx.emit('loader/volatile-update')
  await w.service.installCli(GROK)
  await w.settle()
  const { attemptId } = await w.service.loginStart(GROK)
  const status = () => w.service.loginStatus(GROK, attemptId).status
  await until(() => status() === 'waiting', 'waiting for Grok')
  w.confirm()
  await until(() => status() === 'ready', 'Grok confirmation')
  assert.equal((await w.service.inspect(GROK)).signedIn, true)
  await until(async () => (await w.models()).some(row => row.id === model), 'Grok catalog')
  const trace = w.trace()
  const probes = trace.filter(event => event.cli === 'agent')
  const calls = probe => trace.filter(event => event.pid === probe.pid).map(event => event.method)
  assert.ok(probes.some(probe => calls(probe).includes('session/new')))
  assert.ok(probes.some(probe => {
    const methods = calls(probe)
    return methods.includes('authenticate') && !methods.includes('session/new')
  }))
  for (const probe of probes) assert.deepEqual(probe.args, OFF_ARGS)
  assert.equal(trace.some(event => event.method === 'session/prompt'), false)
})

for (const [label, requested, control, expected] of [
  ['Auto', 'default', {}, /offers only the models/],
  ['third-party', 'claude-opus-x', {}, /offers only the models/],
  ['included but absent', 'grok-4.6', {}, /offers only the models/],
  ['model change unconfirmed', model, { rejectModel: true }, /could not confirm which model/],
]) {
  test(`the prompt gate refuses ${label} before usage or prompt`, unixOnly, async t => {
    const w = world(t, { control })
    const result = await w.chat('chat').turn('Hello', GROK, [], requested)
    assert.match(textOf(result), expected)
    assert.equal(result.at(-1).reason.failure.code, 'acp/grok-unproven')
    assert.equal(w.prompts().length, 0)
    assert.deepEqual(w.billingReads(), [])
  })
}

test('Grok checks usage again on a resumed turn and a scheduled turn', unixOnly, async t => {
  const w = world(t)
  const chat = w.chat('chat')
  assert.match(textOf(await chat.turn('First', GROK, [], model)), /SIMULATED Grok reply/)
  w.setControl({ billing: { config: { ...period, prepaidBalance: { val: 500 } } } })
  for (const source of [{ kind: 'user', handoff: true, resume: true }, { kind: 'schedule' }]) {
    const message = createUserMessage({ content: [{ type: 'text', text: 'Next' }], source })
    const result = await chat.turn(message, GROK, [], model)
    assert.ok(textOf(result).includes(GROK_BILLING_TEXT))
    assert.equal(result.at(-1).reason.failure.code, 'acp/grok-unproven')
    assert.equal(w.prompts().length, 1)
  }
  const [prompt] = w.prompts()
  assert.deepEqual(w.billingReads().map(({ method, pid }) => [method, pid]),
    [...billingMethods, ...billingMethods, ...billingMethods].map(method => [method, prompt.pid]))
  assert.deepEqual(w.trace().filter(({ method }) => method === 'session/prompt' || billingMethods.includes(method))
    .map(({ method }) => method), [...billingMethods, 'session/prompt', ...billingMethods, ...billingMethods])
})

for (const [label, control, message] of [
  ['Auto Top-up', { topup: { rule: { enabled: true } } }, GROK_BILLING_TEXT],
  ['pay-as-you-go', { billing: { config: { ...period, onDemandCap: { val: 1 } } } },
    GROK_BILLING_TEXT],
  ['team billing', { authMeta: { ...auth, is_team_principal: true } }, GROK_BILLING_TEXT],
  ['API key authentication', { authMeta: { ...auth, auth_mode: 'ApiKey' } }, GROK_USAGE_TEXT],
]) {
  test(`Grok with native images refuses ${label} before prompting`, unixOnly, async t => {
    const w = world(t, { control })
    const result = await w.chat('chat').turn('Draw a circle and make it blue', GROK, [], model)
    assert.deepEqual(w.starts().map(event => event.args), [onArgs])
    assert.deepEqual(w.billingReads().map(event => event.method), billingMethods)
    assert.ok(textOf(result).includes(message))
    assert.equal(result.at(-1).reason.failure.code, 'acp/grok-unproven')
    assert.deepEqual(w.prompts(), [])
  })
}

test('Grok declines a 1.0.104 billing RPC error before the prompt', unixOnly, async t => {
  const w = world(t, { control: { billingRefused: true } })
  const result = await w.chat('chat').turn('Hello', GROK, [], model)
  assert.ok(textOf(result).includes(GROK_USAGE_TEXT))
  assert.equal(result.at(-1).reason.failure.code, 'acp/grok-unproven')
  assert.deepEqual(w.billingReads().map(event => event.method), billingMethods)
  assert.deepEqual(w.prompts(), [])
})

for (const [label, values, why] of [
  ['omitted and empty amounts with disabled top-up', {}],
  ['explicit zero and the legacy period end', {
    billing: { config: { billingPeriodEnd: periodEnd, prepaidBalance: { val: 0 }, onDemandCap: { val: 0 } } },
    topup: { rule: { enabled: false } },
  }],
  ['nested result envelopes and no top-up rule', { billing: { result: billing }, topup: { result: {} } }],
  ['prepaid credit', { billing: { config: { ...period, prepaidBalance: { val: 500 } } } }, 'credit'],
  ['pay-as-you-go cap', { billing: { config: { ...period, onDemandCap: { val: 1000 } } } }, 'credit'],
  ['auto top-up with zero credit', { topup: { rule: { ...topup.rule, enabled: true } } }, 'credit'],
  ['team name', { auth: { ...auth, team_name: 'Billing team' } }, 'team'],
  ['team principal', { auth: { ...auth, is_team_principal: true } }, 'team'],
  ['backend billing', { auth: { ...auth, backend_billed: true } }, 'refused'],
  ['API key', { auth: { ...auth, auth_mode: 'ApiKey' } }, 'refused'],
  ['missing auth metadata', { auth: undefined }, 'unrecognized'],
  ['missing period', { billing: { config: { prepaidBalance: {} } } }, 'unrecognized'],
  ['unknown amount', { billing: { config: { ...period, prepaidBalance: { val: '0' } } } }, 'unrecognized'],
  ['raw top-up', { topup: { raw: '{}' } }, 'unrecognized'],
  ['malformed top-up flag', { topup: { rule: { enabled: 'false' } } }, 'unrecognized'],
]) {
  test(`Grok usage rule with 1.0.45 shapes: ${label}`, () => {
    assert.deepEqual(GROK_USAGE_RULE({ auth, billing, topup, ...values }),
      why === undefined ? { ok: true } : { ok: false, why })
  })
}

for (const [label, why] of [['shared deadline', 'timeout'], ['turn stop signal', 'refused']]) {
  test(`Grok billing reads honor the ${label}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { env } = world(t)
    const run = new AgentRun({ env })
    const dispose = t.mock.method(run, 'dispose')
    const controller = new AbortController()
    const methods = []
    run.conn = { readGrokBilling: method => {
      methods.push(method)
      return new Promise(() => {})
    } }
    const check = grokUsageCheck(run, { signal: controller.signal })
    assert.deepEqual(methods, billingMethods)
    if (why === 'timeout') t.mock.timers.tick(20_000)
    else controller.abort()
    assert.deepEqual(await check, { ok: false, why })
    assert.equal(dispose.mock.callCount(), 1)
  })
}
