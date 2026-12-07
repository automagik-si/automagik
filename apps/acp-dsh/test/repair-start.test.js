// Missing-module evidence stays private and repairs only the connector folder that failed.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { apply } from '../index.js'
import { AgentRun } from '../src/host/acp.js'
import { AcpAdapter } from '../src/host/adapter.js'
import { Catalog } from '../src/host/catalog.js'

const FAKE = join(import.meta.dirname, '..', 'dev', 'fake-agent.mjs')
const sentence = ' Its connector looks damaged, so it is being reinstalled: send this again in a minute.'
function scratch(t) {
  const home = mkdtempSync(join(tmpdir(), 'acp-repair-start-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}
function failingScript(dir, text) {
  const file = join(dir, 'broken.mjs')
  writeFileSync(file, `process.stderr.write(${JSON.stringify(text)}, () => process.exit(1))\n`)
  return file
}

for (const diagnostic of [
  "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'lost' imported from /adapters/pkg/1.0.0/dist/index.js",
  "Error: Cannot find module 'lost'\nRequire stack:\n- /adapters/pkg/1.0.0/dist/index.js\ncode: 'MODULE_NOT_FOUND'",
  'MODULE_NOT_FOUND\nRequire stack:\n- /adapters/pkg/1.0.0/dist/index.js',
  "Cannot find package 'lost' imported from /adapters/pkg/1.0.0/dist/index.js",
]) {
  test(`startup exit keeps bounded evidence for ${diagnostic.split('\n')[0]}`, async (t) => {
    const home = scratch(t)
    const text = `Node diagnostic\n${diagnostic}\n${'x'.repeat(2400)}\n}\n\nNode.js test\n`
    const script = failingScript(home, text)
    const run = new AgentRun({ name: 'Probe', command: process.execPath, args: [script], cwd: home })
    t.after(() => run.dispose())
    await assert.rejects(run.start(), (error) => {
      assert.match(error.message, /^Probe exited \(1\): }  Node.js test$/)
      assert.equal(error.missingModule.length, 2000)
      assert.match(error.missingModule, /^(ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find module|Cannot find package)/)
      assert.ok(error.missingModule.includes('/adapters/pkg/1.0.0'))
      assert.equal(error.message.includes('/adapters'), false)
      return true
    })
  })
}

test('an ordinary startup crash carries no missing-module evidence', async (t) => {
  const home = scratch(t)
  const run = new AgentRun({ name: 'Probe', command: process.execPath, args: [failingScript(home, 'TypeError: ordinary crash\n')], cwd: home })
  t.after(() => run.dispose())
  await assert.rejects(run.start(), error => error.missingModule === undefined && /ordinary crash/.test(error.message))
})

function turnHost(t, { rollback = false, repair = () => true, error } = {}) {
  const home = scratch(t)
  const broken = failingScript(home, "Error: Cannot find module 'lost'\nRequire stack:\n- /adapters/pkg/1.0.0/dist/index.js\n}\n\nNode.js test\n")
  const world = { back: false, repairs: [], rolled: [], warnings: [] }
  const dshAgent = { session: { id: 's1', header: { cwd: home } }, ctx: { tools: { register: () => () => {} } } }
  const ctx = { agents: { get: () => dshAgent }, get: () => undefined, logger: { warn: line => world.warnings.push(line) } }
  const agent = {
    name: 'Probe agent',
    catalog: new Catalog({ id: 'acp-probe', name: 'Probe agent', defaultName: 'Probe agent', fallback: [{ id: 'default', name: 'Probe agent' }], key: () => undefined, spawn: () => ({ command: process.execPath, args: [FAKE] }), log: () => {} }),
    spawn: () => {
      if (error) throw error
      return { command: process.execPath, args: [world.back ? FAKE : broken] }
    },
    rollback: reason => { world.rolled.push(reason); world.back = rollback; return rollback },
    repair: reason => { world.repairs.push(reason); return repair(reason) },
  }
  const adapter = new AcpAdapter(ctx, new Map([['acp-probe', agent]]), { dshTools: () => false })
  t.after(() => adapter.dispose())
  world.turn = async () => {
    const chunks = []
    for await (const chunk of adapter.stream(markAgentLoopRequest({ provider: 'acp-probe', model: 'default', sessionId: 's1', messages: [{ role: 'user', content: [{ type: 'text', text: 'plain' }] }] }))) chunks.push(chunk)
    return chunks
  }
  return world
}

test('a failed startup requests repair and adds exactly the promised sentence', async (t) => {
  const w = turnHost(t)
  const chunks = await w.turn()
  assert.equal(w.repairs.length, 1)
  assert.equal(w.rolled.length, 1)
  assert.ok(w.repairs[0].missingModule.includes('/adapters/pkg/1.0.0'))
  assert.equal(chunks.at(-1).reason.failure.message, `Probe agent did not start: ${w.repairs[0].message}${sentence}`)
  assert.equal(w.warnings.some(line => line.includes('/adapters/pkg')), false)
})

test('successful rollback takes priority and never requests repair', async (t) => {
  const w = turnHost(t, { rollback: true })
  const chunks = await w.turn()
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(w.rolled.length, 1)
  assert.deepEqual(w.repairs, [])
})

for (const repair of [() => false, () => { throw new Error('repair unavailable') }]) {
  test('a repair declined or throwing adds no promise to the failed turn', async (t) => {
    const w = turnHost(t, { repair })
    const chunks = await w.turn()
    assert.equal(w.repairs.length, 1)
    assert.equal(chunks.at(-1).reason.failure.message, `Probe agent did not start: ${w.repairs[0].message}`)
  })
}

for (const [code, message] of [
  ['acp_bridge_missing', 'missing bridge'],
  ['acp-account/busy', 'account busy'],
  ['acp_stopped', 'stopped'],
  ['acp_unanswered', 'unanswered'],
  [-32000, 'Authentication required'],
]) {
  test(`startup exclusion ${code} does not request repair`, async (t) => {
    const error = Object.assign(new Error(message), { code, missingModule: 'MODULE_NOT_FOUND /adapters/pkg/1.0.0', ms: 1000 })
    const w = turnHost(t, { error })
    await w.turn()
    assert.deepEqual(w.repairs, [])
    assert.deepEqual(w.rolled, [])
  })
}

function plugin(t) {
  const w = { repairs: [], updates: [], warnings: [], published: 0 }
  const store = {
    binOf: () => undefined,
    update: async (...args) => { w.updates.push(args) },
    repair: async (...args) => { w.repairs.push(args) },
  }
  w.store = store
  const ctx = {
    llm: {
      registerAdapter: (ids, adapter) => {
        w.adapter = adapter
        const unregister = () => {}
        unregister.replace = () => { w.published++ }
        return unregister
      },
      listProviders: () => [],
    },
    agents: { get: () => undefined }, get: () => undefined,
    provide: (name, value) => { if (name === 'acpAgents') w.service = value },
    on: () => {}, effect: fn => { t.after(fn()) },
    logger: { warn: line => w.warnings.push(line), info: () => {} },
  }
  apply(ctx, { dshTools: false, hermes: true }, {
    store, find: name => ['claude', 'hermes'].includes(name) ? `/bin/${name}` : undefined,
    signedIn: async () => undefined,
  })
  w.agent = w.adapter.agents.get('acp-claude')
  return w
}

test('native CLI drivers do not run npm connector repair or rollback', async (t) => {
  const w = plugin(t)
  assert.equal(w.agent.repair, undefined)
  assert.equal(w.agent.rollback, undefined)
  assert.equal(w.adapter.agents.get('acp-hermes').repair, undefined)
  await w.service.retry('acp-claude')
  assert.deepEqual(w.repairs, [])
  assert.deepEqual(w.updates, [])
  const connector = (await w.service.status()).agents.find(agent => agent.id === 'acp-claude').connector
  assert.deepEqual(connector, { state: 'ready', direct: true, driver: 'claude-native' })
  assert.equal(connector.native, undefined)
})
