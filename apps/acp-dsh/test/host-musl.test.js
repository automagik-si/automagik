import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agyPlatform } from '../src/host/agy-source.js'
import { cliPlatform } from '../src/host/clis.js'

// The diagnostic report's network section looks up the peer name of every open socket: with a
// CLI check's registry connections open, each report held the event loop for about a second,
// and a burst of them stalled a concurrent image draw's checks past their time.
test('the C library is read once, without the report section that looks up every socket', (t) => {
  const report = process.report
  const before = report.excludeNetwork
  report.excludeNetwork = false
  t.after(() => { report.excludeNetwork = before })
  const excluded = []
  t.mock.method(report, 'getReport', () => {
    excluded.push(report.excludeNetwork)
    return { header: { glibcVersionRuntime: '2.39' } }
  })
  for (let i = 0; i < 3; i += 1) {
    assert.equal(cliPlatform({ platform: 'linux', arch: 'x64', translated: false }).musl, false)
    assert.equal(agyPlatform({ platform: 'linux', arch: 'x64', translated: false }), 'linux_amd64')
  }
  assert.deepEqual(excluded, [true])
  assert.ok(excluded.length <= 1, `the report was made ${excluded.length} times`)
  assert.deepEqual(excluded.filter(value => value !== true), [], 'a report included the network section')
  assert.equal(report.excludeNetwork, false, 'the report setting is left as it was')
})

test('a desktop whose own report names no glibc is refused, with nobody saying it is musl', async (t) => {
  t.mock.method(process.report, 'getReport', () => ({ header: {} }))
  // The answer is kept for the process: another copy of the module asks again.
  const fresh = await import('../src/host/agy-source.js?musl')
  assert.throws(() => fresh.agyPlatform({ platform: 'linux', arch: 'x64' }), /does not support Linux with musl/)
  assert.equal(fresh.agyPlatform({ platform: 'darwin', arch: 'arm64' }), 'darwin_arm64')
  assert.equal(fresh.agyPlatform({ platform: 'win32', arch: 'x64' }), 'windows_amd64')
})
