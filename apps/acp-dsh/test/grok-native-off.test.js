import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { AGENTS } from '../src/host/agents.js'
import { CliHomes } from '../src/host/cli-homes.js'
import { grokLaunch } from '../src/host/grok-account.js'
import { cliBytes, GROK, grokWorld, OFF_ARGS, until } from './fixtures/grok-world.js'
import { nativeWorld } from './fixtures/managed-native-world.js'

const unixOnly = { skip: process.platform === 'win32' && 'the fake CLI uses a POSIX shebang' }
const model = 'grok-4.7'
const textOf = chunks => JSON.stringify(chunks)
const ownerOn = { name: 'Test Bot', nativeTools: true, nativeToolsAgent: GROK }
const onArgs = ['--no-auto-update', '--no-subagents',
  '--deny', 'image_gen', '--deny', 'image_edit', '--deny', 'image_to_video',
  'agent', '--no-leader', 'stdio']

function world(t, {
  read = () => ownerOn, managed = true, control = {}, rule = () => ({ ok: true }),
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
  writeFileSync(join(w.dir, 'acp-test-config.json'), JSON.stringify(control))
  w.adapter.grokUsageRule = rule
  w.adapter.agents.set(GROK, {
    ...AGENTS[GROK], installed: () => true, bridge: false,
    catalog: w.claude.catalog, spawn: context => grokLaunch(cli, env, context),
  })
  const path = join(w.dir, 'trace.jsonl')
  const trace = () => readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse)
  return { ...w, trace,
    starts: () => trace().filter(event => event.cli === 'agent'),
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
    assert.equal(w.prompts().length, 1)
  })
}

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
    assert.equal(w.trace().some(event => event.cli === 'usage'), false)
  })
}

test('Grok checks usage again on a resumed turn and a scheduled turn', unixOnly, async t => {
  let proven = true
  const w = world(t, { rule: text => ({
    ok: proven && text.trim() === 'SIMULATED: included usage only', why: 'credit',
  }) })
  const chat = w.chat('chat')
  assert.match(textOf(await chat.turn('First', GROK, [], model)), /SIMULATED Grok reply/)
  proven = false
  for (const source of [{ kind: 'user', handoff: true, resume: true }, { kind: 'schedule' }]) {
    const message = createUserMessage({ content: [{ type: 'text', text: 'Next' }], source })
    const result = await chat.turn(message, GROK, [], model)
    assert.match(textOf(result), /could not confirm that this message stays within/)
    assert.equal(result.at(-1).reason.failure.code, 'acp/grok-unproven')
    assert.equal(w.prompts().length, 1)
  }
  assert.equal(w.trace().filter(event => event.cli === 'usage').length, 3)
})
