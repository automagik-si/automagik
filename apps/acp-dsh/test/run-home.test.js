// fixtures/run-home.js, without a real CLI: its folder goes only after everything that ran there.
import assert from 'node:assert/strict'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { AgentRun } from '../src/host/acp.js'
import { runHome } from './fixtures/run-home.js'

const skip = process.platform === 'win32' ? 'POSIX signals and process groups' : false
const until = async (ready) => {
  const deadline = Date.now() + 10_000
  while (!ready() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(ready(), true)
}
// Asked to end, it writes into the folder `delay` ms later and exits 0, or 3 if the folder is gone.
const SLOW = `const fs = require('node:fs'), { join } = require('node:path'), [root, name, delay] = process.argv.slice(1)
process.on('SIGTERM', () => setTimeout(() => { try { fs.writeFileSync(join(root, name + '.last'), ''); process.exit(0) } catch { process.exit(3) } }, Number(delay)))
setInterval(() => {}, 1000)
fs.writeFileSync(join(root, name), '')`

function setup(options) {
  const hooks = []
  const { root, owned } = runHome({ after: hook => hooks.push(hook) }, 'acp-run-home-', options)
  const run = () => owned(new AgentRun({ name: 'Probe', cwd: root, env: process.env, mcpServers: [] }))
  const start = async (agent, name, delay = 400) => {
    const { child } = agent.spawnChild(process.execPath, ['-e', SLOW, root, name, String(delay)])
    await until(() => existsSync(join(root, name)))
    return child
  }
  assert.equal(hooks.length, 1)
  return { root, run, start, cleanup: hooks[0] }
}

test('the folder goes after the current process and one the driver replaced', { skip }, async () => {
  const { root, run, start, cleanup } = setup()
  const agent = run()
  const replaced = await start(agent, 'replaced')
  agent.clearChild()
  const current = await start(agent, 'current', 0)
  await cleanup()
  await until(() => replaced.exitCode !== null)
  assert.deepEqual([replaced.exitCode, current.exitCode], [0, 0], 'both wrote their last file while the folder was there')
  assert.equal(existsSync(root), false)
})

test('a run disposed in the test, and one that never started, are cleaned up too', { skip }, async () => {
  const { root, run, start, cleanup } = setup()
  const agent = run()
  run()
  const child = await start(agent, 'disposed')
  agent.dispose()
  await cleanup()
  assert.equal(child.exitCode, 0)
  assert.equal(existsSync(root), false)
})

test('one run that will not stop fails the test and keeps the folder, and the others still end', { skip }, async (t) => {
  const { root, run, start, cleanup } = setup()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const stuck = run()
  let asked = 0
  stuck.stop = async () => { asked++; throw new Error('has not stopped') }
  const child = await start(run(), 'other')
  await assert.rejects(cleanup(), /has not stopped/)
  assert.equal(asked, 2, 'asked once more before it counts')
  assert.equal(child.exitCode, 0)
  assert.equal(existsSync(root), true)
})

test('a replaced process that outlives the wait fails the test and keeps the folder', { skip }, async (t) => {
  const { root, run, start, cleanup } = setup({ goneMs: 50 })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const agent = run()
  const child = await start(agent, 'replaced')
  agent.clearChild()
  await assert.rejects(cleanup(), /has not ended/)
  assert.equal(existsSync(root), true)
  await until(() => child.exitCode !== null)
})
