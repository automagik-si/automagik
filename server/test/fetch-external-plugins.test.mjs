import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { EXTERNAL_LANES, fetchExternalPlugins, verifyExternalLane } from '../fetch-external-plugins.mjs'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const keyId = 'test-key'
const keys = [{ keyId, publicKey: publicKey.export({ format: 'pem', type: 'spki' }) }]
const signature = bytes => sign(null, bytes, privateKey).toString('base64')
const encode = lane => Buffer.from(JSON.stringify(lane))
const laneFor = (publisher, plugins = []) => ({ schemaVersion: 1, publisher, keyId, plugins })
const digest = (bytes, algorithm, encoding) => createHash(algorithm).update(bytes).digest(encoding)

test('verifies the exact Ed25519-signed bytes before parsing lane JSON', () => {
  const lane = laneFor('omni'), bytes = encode(lane)
  const options = { publisher: 'omni', keys }
  assert.deepEqual(verifyExternalLane(bytes, signature(bytes), options), lane)
  assert.throws(
    () => verifyExternalLane(Buffer.concat([bytes, Buffer.from('\n')]), signature(bytes), options),
    /signature does not match/,
  )
  const invalidJson = Buffer.from('{')
  assert.throws(() => verifyExternalLane(invalidJson, signature(bytes), options), /signature does not match/)
  assert.throws(() => verifyExternalLane(invalidJson, signature(invalidJson), options), /not valid JSON/)
})

for (const [change, error] of [
  [{ keyId: 'other-key' }, /keyId other-key does not match signer/],
  [{ publisher: 'genie' }, /publisher genie mismatch/],
  [{ schemaVersion: 2 }, /schema 2 is unsupported/],
]) {
  test(`rejects a signed lane with mismatched ${Object.keys(change)[0]}`, () => {
    const bytes = encode({ ...laneFor('omni'), ...change })
    assert.throws(() => verifyExternalLane(bytes, signature(bytes), { publisher: 'omni', keys }), error)
  })
}

function fixture(t, changeLast = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'external-plugin-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const out = join(dir, 'vendor'), responses = new Map(), calls = [], artifacts = []
  for (const { publisher, laneUrl, plugins } of EXTERNAL_LANES) {
    const entries = plugins.map(name => {
      const bytes = Buffer.from(`archive for ${name}`)
      const url = `https://plugins.example.invalid/${name}/upstream-filename.tgz`
      const entry = {
        name, version: publisher === 'genie' ? '3.20.1' : '2.261109.2',
        url, size: bytes.length, sha256: digest(bytes, 'sha256', 'hex'),
        integrity: `sha512-${digest(bytes, 'sha512', 'base64')}`,
      }
      responses.set(url, bytes)
      artifacts.push({ entry, bytes })
      return entry
    })
    if (publisher === 'genie') Object.assign(entries.at(-1), changeLast)
    const lane = encode(laneFor(publisher, entries))
    responses.set(laneUrl, lane)
    responses.set(`${laneUrl}.sig`, signature(lane))
  }
  const run = () => fetchExternalPlugins({
    out, publisherKeys: { omni: keys, genie: keys }, attempts: 1, log: () => {},
    fetch: async url => {
      calls.push(url)
      assert.ok(responses.has(url), `unexpected fetch ${url}`)
      return new Response(responses.get(url))
    },
  })
  return { out, calls, artifacts, run }
}

test('writes both publishers’ verified archives under their canonical vendor filenames', async t => {
  const f = fixture(t)
  const { plugins } = await f.run()
  const files = [
    'automagik-omni-channels-dsh-2.261109.2.tgz',
    'automagik-omni-canvas-dsh-2.261109.2.tgz',
    'automagik-genie-dsh-3.20.1.tgz',
  ]
  assert.deepEqual(readdirSync(f.out).sort(), files.toSorted())
  assert.equal(Object.keys(plugins).length, files.length)
  for (const [index, { entry, bytes }] of f.artifacts.entries()) {
    const file = files[index]
    assert.deepEqual(plugins[entry.name], { file, version: entry.version, size: entry.size, sha256: entry.sha256 })
    assert.deepEqual(readFileSync(join(f.out, file)), bytes)
  }
})

for (const url of [
  'http://plugins.example.invalid/genie.tgz',
  'https://user@plugins.example.invalid/genie.tgz',
  'https://plugins.example.invalid/genie.tgz#fragment',
  'file:///genie.tgz',
]) {
  test(`rejects signed tarball URL ${url} before fetching it`, async t => {
    const f = fixture(t, { url })
    await assert.rejects(f.run(), /URL must be https without credentials/)
    assert.ok(!f.calls.includes(url))
    assert.equal(existsSync(f.out), false)
  })
}

for (const [field, value, error] of [
  ['size', 1, /bytes, not the lane's 1/],
  ['size', 0, /invalid size/],
  ['sha256', '0'.repeat(64), /sha256 does not match/],
  ['integrity', 'sha512-wrong', /sha512 integrity does not match/],
  ['integrity', undefined, /sha512 integrity does not match/],
]) {
  test(`writes no archives when the last tarball has invalid ${field} (${value ?? 'missing'})`, async t => {
    const f = fixture(t, { [field]: value })
    await assert.rejects(f.run(), error)
    assert.equal(existsSync(f.out), false)
  })
}
