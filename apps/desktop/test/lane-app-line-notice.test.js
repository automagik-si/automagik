import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { updatePresentation } from '../src/frame.js'
import * as laneModule from '../src/lane.js'

// Read from the module, so a lane.js without it fails each test here on its own.
const { checkLane, laneDecision, PUBLISHERS } = laneModule
const appLineNotice = (...args) => {
  assert.equal(typeof laneModule.appLineNotice, 'function', 'lane.js exports appLineNotice')
  return laneModule.appLineNotice(...args)
}

// A copy installed from the deb (update.js updateMode 'notify') downloads nothing: it only says a
// release is out. Automagik's lane is built against one app line, so while the app stays on an
// older line its plugins wait too (lane.js laneDecision 'app-line'). The update log and the
// sidebar both say so, instead of only "3.191.0 is out" every quarter hour.

const publisher = PUBLISHERS[0]
const name = '@automagik/bots-dsh'
const plugin = { name, version: '3.191.0', url: 'https://github.com/example/plugin.tgz', engines: { dsh: '>=0.2.1' } }
const lane = { schemaVersion: 1, keyId: 'test', publisher: 'automagik', sequence: 1910000, version: '3.191.0', base: '3.191.0', plugins: [plugin] }
const context = { publisher, appVersion: '3.189.0', dshVersion: '0.2.5', installed: { [name]: '3.189.0' } }
const LINE = 'lane: automagik 3.191.0 needs the app on 3.191; this app is 3.189.0 (line 3.189), so its plugins wait'

test('an app-line refusal names the publisher, the refused version, the app and both lines', () => {
  const decision = laneDecision(lane, context)
  assert.equal(decision.reason, 'app-line')
  assert.equal(appLineNotice(decision, { publisher: 'automagik', version: '3.191.0', appVersion: '3.189.0' }, new Set()), LINE)
})

test('the refusal is told once per version and publisher; a newer refused version is told again', () => {
  const told = new Set()
  const decision = laneDecision(lane, context)
  const at = version => ({ publisher: 'automagik', version, appVersion: '3.189.0' })
  assert.equal(appLineNotice(decision, at('3.191.0'), told), LINE)
  assert.equal(appLineNotice(decision, at('3.191.0'), told), null)
  assert.equal(appLineNotice(decision, at('3.191.0'), told), null)
  const next = laneDecision({ ...lane, sequence: 1910001, version: '3.191.1' }, context)
  assert.equal(appLineNotice(next, at('3.191.1'), told), 'lane: automagik 3.191.1 needs the app on 3.191; this app is 3.189.0 (line 3.189), so its plugins wait')
  assert.equal(appLineNotice(next, at('3.191.1'), told), null)
  // Another publisher's lane at the same version is its own.
  assert.match(appLineNotice(decision, { ...at('3.191.0'), publisher: 'other' }, told), /^lane: other 3\.191\.0 needs the app on 3\.191;/)
})

test('any other decision is not told', () => {
  const told = new Set()
  for (const [value, ctx] of [
    [lane, { ...context, appVersion: '3.191.0' }],
    [{ ...lane, base: '3.191.2' }, { ...context, appVersion: '3.191.0' }],
    [lane, { ...context, appVersion: '3.191.0', installed: { [name]: '3.191.0' } }],
    [lane, { ...context, last: 1910001 }],
    [null, context],
  ]) {
    const decision = laneDecision(value, ctx)
    assert.notEqual(decision.reason, 'app-line')
    assert.equal(appLineNotice(decision, { publisher: 'automagik', version: '3.191.0', appVersion: ctx.appVersion }, told), null)
  }
  assert.equal(appLineNotice(null, { publisher: 'automagik', version: '3.191.0', appVersion: '3.189.0' }, told), null)
  assert.equal(told.size, 0)
})

function signed(value) {
  const pair = generateKeyPairSync('ed25519')
  const bytes = Buffer.from(JSON.stringify(value))
  const signature = Buffer.from(sign(null, bytes, pair.privateKey).toString('base64'))
  return {
    publisher: { ...publisher, url: 'https://example.test/lane.json', keys: [{ keyId: 'test', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }) }] },
    fetch: async url => ({ ok: true, arrayBuffer: async () => (url.endsWith('.sig') ? signature : bytes) }),
  }
}

test('a check of the lane writes the refusal to its log once, however many checks see it', async () => {
  const lines = []
  const told = new Set()
  const first = signed(lane)
  for (let check = 0; check < 3; check++) assert.equal(await checkLane({ ...context, ...first, log: line => lines.push(line), told }), null)
  assert.deepEqual(lines, [LINE])
  const newer = signed({ ...lane, sequence: 1910001, version: '3.191.1' })
  await checkLane({ ...context, ...newer, log: line => lines.push(line), told })
  await checkLane({ ...context, ...newer, log: line => lines.push(line), told })
  assert.equal(lines.length, 2)
  assert.match(lines[1], /^lane: automagik 3\.191\.1 needs the app on 3\.191; this app is 3\.189\.0 \(line 3\.189\)/)
  // A lane this app takes says nothing of a line.
  const taken = signed({ ...lane, base: '3.189.0', version: '3.189.1', plugins: [{ ...plugin, version: '3.189.1' }] })
  assert.ok(await checkLane({ ...context, ...taken, log: line => lines.push(line), told }))
  assert.equal(lines.length, 2)
})

// main.js is the Electron entry (it cannot be imported under node --test): its wiring is read at
// source.
const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')

test('the app hands each lane check the update log', () => {
  const look = main.slice(main.indexOf('async function lookOnce()'), main.indexOf('// Start again into the staged plugins:'))
  const call = look.split('\n').find(line => line.includes('await checkLane({'))
  assert.ok(call, 'lookOnce checks each lane')
  assert.match(call, /\blog: laneLog\b/)
})

// What the sidebar needs to say it, in the reader's language (bots-dsh desktop-update.js
// updatePill): the reason, the lane's line and the app's, never a finished English sentence.
const NOTICE = { code: 'app-line', line: '3.191', app: '3.189' }
const out = { version: '3.191.0', state: 'available', page: 'https://github.com/automagik-si/automagik/releases/tag/desktop-v3.191.0' }
const waiting = laneDecision(lane, context)
const appVersion = '3.189.0'

test('from the deb, an app update that is out says the plugins wait for it', () => {
  assert.deepEqual(updatePresentation(out, { mode: 'notify', waiting, appVersion }), { phase: 'available', version: '3.191.0', notice: NOTICE })
  const shown = updatePresentation(out, { mode: 'notify', waiting, appVersion, lane: { changes: [], auto: true } })
  assert.equal(shown.phase, 'available')
  assert.deepEqual(shown.notice, NOTICE)
  assert.deepEqual(shown.app, { phase: 'available', version: '3.191.0', notice: NOTICE })
  assert.deepEqual(shown.plugins, { phase: 'idle', changes: [], auto: true })
})

test('every other mode, reason and phase keeps its text exactly', () => {
  const bare = { phase: 'available', version: '3.191.0' }
  assert.deepEqual(updatePresentation(out), bare)
  assert.deepEqual(updatePresentation(out, { mode: 'auto', waiting, appVersion }), bare)
  assert.deepEqual(updatePresentation(out, { mode: 'notify' }), bare)
  for (const reason of ['invalid-lane', 'older-sequence', 'app-minimum', 'trial-failed', 'dsh-range', 'up-to-date', 'check-failed', 'not-checked', null]) {
    assert.deepEqual(updatePresentation(out, { mode: 'notify', waiting: { ...waiting, reason }, appVersion }), bare)
  }
  // A line that is not a version line is never shown.
  assert.deepEqual(updatePresentation(out, { mode: 'notify', waiting: { ...waiting, line: '/private/x' }, appVersion }), bare)
  assert.deepEqual(updatePresentation(null, { mode: 'notify', waiting, appVersion }), { phase: 'idle' })
  assert.deepEqual(updatePresentation(null, { mode: 'notify', waiting, appVersion, checking: true }), { phase: 'checking' })
  assert.deepEqual(updatePresentation(null, { mode: 'notify', waiting, appVersion, failed: true }), { phase: 'error', failure: 'check' })
  assert.deepEqual(updatePresentation({ version: '3.191.0', state: 'ready' }, { mode: 'notify', waiting, appVersion }), { phase: 'ready', version: '3.191.0' })
  assert.deepEqual(updatePresentation({ version: '3.191.0', state: 'downloading', percent: 5 }, { mode: 'notify', waiting, appVersion }), { phase: 'downloading', version: '3.191.0', percent: 5 })
  assert.deepEqual(updatePresentation(out, { mode: 'auto', waiting, lane: { changes: [], auto: true } }).app, bare)
})

test('the notice goes only where installing the release out moves the plugins: a newer line, and that release on it', () => {
  // The lane's line is older than the app's (a prerelease, another channel): installing helps nothing.
  const older = laneDecision({ ...lane, base: '3.188.0', version: '3.188.1' }, context)
  assert.equal(older.reason, 'app-line')
  assert.deepEqual(updatePresentation({ ...out, version: '3.188.1' }, { mode: 'notify', waiting: older, appVersion }), { phase: 'available', version: '3.188.1' })
  assert.deepEqual(updatePresentation(out, { mode: 'notify', waiting: older, appVersion }), { phase: 'available', version: '3.191.0' })
  // The release that is out is not on the lane's line: installing it leaves the plugins waiting.
  assert.deepEqual(updatePresentation({ ...out, version: '3.190.0' }, { mode: 'notify', waiting, appVersion }), { phase: 'available', version: '3.190.0' })
  assert.deepEqual(updatePresentation({ ...out, version: '3.192.0' }, { mode: 'notify', waiting, appVersion }), { phase: 'available', version: '3.192.0' })
  // Without the app's version, nothing is said.
  assert.deepEqual(updatePresentation(out, { mode: 'notify', waiting }), { phase: 'available', version: '3.191.0' })
  // Lines compare as numbers: 3.10 is after 3.9.
  const ten = laneDecision({ ...lane, base: '3.10.0', version: '3.10.0' }, { ...context, appVersion: '3.9.4' })
  assert.deepEqual(updatePresentation({ ...out, version: '3.10.0' }, { mode: 'notify', waiting: ten, appVersion: '3.9.4' }),
    { phase: 'available', version: '3.10.0', notice: { code: 'app-line', line: '3.10', app: '3.9' } })
  const nine = laneDecision({ ...lane, base: '3.9.0', version: '3.9.1' }, { ...context, appVersion: '3.10.0' })
  assert.deepEqual(updatePresentation({ ...out, version: '3.9.1' }, { mode: 'notify', waiting: nine, appVersion: '3.10.0' }), { phase: 'available', version: '3.9.1' })
})

test('the app gives the sidebar its update mode and the lane decision', () => {
  const present = main.slice(main.indexOf('const presentUpdate = () =>'), main.indexOf('function publishUpdate()'))
  assert.ok(present.length > 0)
  assert.match(present, /\bmode: updateMode\(/)
  assert.match(present, /\bwaiting: /)
  assert.match(present, /laneDecisions/)
  assert.match(present, /\bappVersion: app\.getVersion\(\)/)
})
