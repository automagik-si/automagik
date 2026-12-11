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
