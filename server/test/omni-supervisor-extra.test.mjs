import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { runStartup } from '../entrypoint.mjs'

test('the image grants the Omni capability to DSH and retains the spawn fallback', () => {
  // main() is intentionally not run here: it launches the real core and DSH.
  const source = readFileSync(new URL('../entrypoint.mjs', import.meta.url), 'utf8')
  const launch = source.slice(source.indexOf('const launchDsh = () => {'), source.indexOf('await runStartup('))
  assert.match(launch, /child = spawn\(process\.execPath, dshArgs\(publicArgs\), \{\s*env: \{ \.\.\.env, AUTOMAGIK_OMNI_SUPERVISOR: '1' \}/)
  assert.match(launch, /child\.once\('spawn', \(\) => \{\s*if \(!stopping\) supervisor\.start\(\)/)
  // The view's private directories (delivery 8 names them once, for the view and the volume leases).
  assert.match(source, /const gatePrivateDirs = \{[\s\S]*?secrets, omni: omniHome/)
  assert.match(source, /prepareGateView\(gateView, dirname\(gateView\), gatePrivateDirs/)
})

test('the image starts Omni after seeding and before launching DSH', async () => {
  const source = readFileSync(new URL('../entrypoint.mjs', import.meta.url), 'utf8')
  const start = source.indexOf('    try {\n      runFirstBoot(')
  const coreTail = source.slice(start, source.indexOf('\n  }\n\n  const dshVendorFailures', start))
  for (const { seeded, marker, stopping, starts } of [
    { seeded: true, marker: false, stopping: false, starts: true },
    { seeded: false, marker: true, stopping: false, starts: true },
    { seeded: false, marker: false, stopping: false, starts: false },
    { seeded: true, marker: true, stopping: true, starts: false },
  ]) {
    const events = [], env = {}
    const omniHome = '/workspace/omni'
    const launchCore = runInNewContext(`async () => { ${coreTail} }`, {
      env, home: '/workspace', build: {}, omniHome, botsHome: '/workspace/bots',
      log: assert.fail, warn: assert.fail, stopping, join,
      runFirstBoot() {},
      async seedBundledOmni() { await Promise.resolve(); events.push('seed'); return { seeded } },
      existsSync(path) {
        assert.equal(path, join(omniHome, 'sandbox', 'automagik-supervised.json'))
        return marker
      },
      supervisor: { start() { events.push('omni') } },
    })
    await runStartup({ env, launchCore, launchDsh: () => events.push('dsh'), exit: assert.fail, warn: assert.fail })
    assert.deepEqual(events, starts ? ['seed', 'omni', 'dsh'] : ['seed', 'dsh'])
  }
})

test('entrypoint shutdown waits for Omni and DSH before stopping core', async () => {
  const source = readFileSync(new URL('../entrypoint.mjs', import.meta.url), 'utf8')
  const shutdown = source.slice(source.indexOf('const shutdown = (code,'), source.indexOf('for (const signal of'))
  assert.match(shutdown, /Promise\.allSettled\(\[supervisor\.stop\(\), stopChild\(child, signal\)\]\)/)
  const events = []
  let finishOmni, finishDsh
  const omni = new Promise(resolve => { finishOmni = resolve })
  const dsh = new Promise(resolve => { finishDsh = resolve })
  const child = { kind: 'dsh' }
  const core = { kind: 'core' }
  runInNewContext(`${shutdown}\nshutdown(7)`, {
    supervisor: { stop: () => { events.push('omni'); return omni } },
    stopChild: target => {
      events.push(target.kind)
      return target === child ? dsh : Promise.resolve()
    },
    child, core, stopping: false, warn: message => { throw new Error(message) },
    supervision: { abort() {} }, supervised: undefined,
    isRunning: () => false,
    setTimeout: () => ({ unref() {} }),
    process: { exit: code => events.push(`exit ${code}`) },
  })
  assert.deepEqual(events, ['omni', 'dsh'])
  finishDsh()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, ['omni', 'dsh'])
  finishOmni()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, ['omni', 'dsh', 'core', 'exit 7'])
})

test('with the update supervisor hosted, shutdown aborts it and stops core only after it returns', async () => {
  const source = readFileSync(new URL('../entrypoint.mjs', import.meta.url), 'utf8')
  const shutdown = source.slice(source.indexOf('const shutdown = (code,'), source.indexOf('for (const signal of'))
  const events = []
  let finishSupervised
  const supervised = new Promise(resolve => { finishSupervised = resolve })
  const core = { kind: 'core' }
  runInNewContext(`${shutdown}\nshutdown(0, 'SIGTERM')`, {
    supervisor: { stop: () => { events.push('omni'); return Promise.resolve() } },
    stopChild: target => {
      events.push(target?.kind ?? 'no dsh child')
      return Promise.resolve()
    },
    child: undefined, core, stopping: false, warn: message => { throw new Error(message) },
    supervision: { abort: () => events.push('abort') }, supervised,
    isRunning: () => false,
    setTimeout: () => ({ unref() {} }),
    process: { exit: code => events.push(`exit ${code}`) },
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, ['abort', 'omni', 'no dsh child'])
  finishSupervised(1)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, ['abort', 'omni', 'no dsh child', 'core', 'exit 0'])
})

test('the image carries the supervisor and schedules the Omni restart smoke after the scan', () => {
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
  const dockerfile = read('../Dockerfile')
  const workflow = read('../../.github/workflows/server-image.yml')
  const compose = read('../compose.gate.yml')
  const smoke = read('../omni-smoke.mjs')
  assert.match(dockerfile, /COPY server\/entrypoint\.mjs[\s\S]*?server\/omni-supervisor\.mjs/)
  assert.ok(workflow.indexOf('Secrecy (extract rootfs and scan)') < workflow.indexOf('run: node server/omni-smoke.mjs'))
  assert.match(workflow, /timeout-minutes: 90/)
  assert.match(compose, /stop_grace_period: 90s/)
  assert.match(smoke, /const route = '\/api\/omni-ai'/)
  assert.match(smoke, /\['restart', '-t', '90', container\]/)
})
