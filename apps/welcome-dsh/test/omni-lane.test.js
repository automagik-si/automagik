// Omni's signed release lane (omni-lane.js): the pinned key, the signature before the parse, the
// sequence record, the npm path when it does not answer, and the package check. Signed with a key
// made per run, served by a fake fetch or by a mirror on loopback.
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  OMNI_LANE_KEYS, OMNI_LANE_URL, createOmniLane, ensureOmniPackage, laneRelease, laneUnreachable, laneUrlOf, verifyOmniLane,
} from '../src/host/omni-lane.js'

const PRODUCTION_KEY = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAa1ZDA6O54kba66SFR536+hIOGhiDZQZZRuvGKEkqh5w=\n-----END PUBLIC KEY-----\n'
const version = '2.261202.3'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const pack = Buffer.from('the packed Omni CLI')

function signer(keyId = 'omni-2026-10') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    keys: [{ keyId, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) }],
    sign: bytes => sign(null, Buffer.from(bytes), privateKey).toString('base64'),
  }
}

function manifest(fields = {}, url = `https://github.com/automagik-si/omni/releases/download/v${version}/automagik-omni-${version}.tgz`) {
  return {
    schemaVersion: 1, publisher: 'omni', kind: 'omni-channels', keyId: 'omni-2026-10', sequence: 42,
    issuedAt: '2026-12-02T10:00:00Z', repository: 'https://github.com/automagik-si/omni',
    channels: { latest: version, next: version },
    releases: [{
      version, channel: 'stable', commit: 'c'.repeat(40), publishedAt: '2026-12-02T09:58:00Z',
      package: { name: `automagik-omni-${version}.tgz`, url, sha256: sha(pack), size: pack.length, bundle: url + '.bundle' },
    }],
    ...fields,
  }
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'omni-lane-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// A fake fetch serving `files` ({ url: bytes | status | function }).
function serving(files) {
  const asked = []
  const fetch = async (url) => {
    asked.push(url)
    const body = typeof files[url] === 'function' ? files[url]() : files[url]
    if (body === undefined || typeof body === 'number') return new Response(null, { status: body ?? 404 })
    if (body instanceof Error) throw body
    return new Response(body)
  }
  return { fetch, asked }
}

const laneFiles = (key, data, url = OMNI_LANE_URL) => {
  const bytes = Buffer.from(JSON.stringify(data))
  return { [url]: bytes, [url + '.sig']: key.sign(bytes) }
}

test('the pinned key is Omni\'s release-lane key, omni-2026-10', () => {
  assert.deepEqual(OMNI_LANE_KEYS.map(key => ({ ...key })), [{ keyId: 'omni-2026-10', publicKey: PRODUCTION_KEY }])
  const carried = JSON.parse(readFileSync(new URL('../src/host/publisher-keys.json', import.meta.url), 'utf8'))
  assert.deepEqual(OMNI_LANE_KEYS.map(key => ({ ...key })), carried.omni)
  assert.equal(OMNI_LANE_URL, 'https://github.com/automagik-si/omni/releases/download/omni-lane/channels.json')
})

const omniCheckout = process.env.OMNI_CHECKOUT
test('the pinned key is the one Omni signs its release lane with (its plugin-lane/keys.json)', {
  skip: omniCheckout ? false : 'OMNI_CHECKOUT is not set: no Omni checkout to read plugin-lane/keys.json from',
}, () => {
  const omni = JSON.parse(readFileSync(join(omniCheckout, 'plugin-lane', 'keys.json'), 'utf8'))
  assert.deepEqual(OMNI_LANE_KEYS.map(key => ({ ...key })), omni.keys.filter(key => key.keyId === 'omni-2026-10'))
})

test('the signature is checked before the bytes are parsed, and only a channels manifest passes', () => {
  const key = signer()
  const good = Buffer.from(JSON.stringify(manifest()))
  assert.equal(verifyOmniLane(good, key.sign(good), key.keys).sequence, 42)
  // Unsigned bytes are never parsed: not JSON, and still a signature refusal.
  assert.throws(() => verifyOmniLane(Buffer.from('not json'), key.sign(good), key.keys), /does not match its signature/)
  assert.throws(() => verifyOmniLane(good, signer().sign(good), key.keys), /does not match its signature/)
  assert.throws(() => verifyOmniLane(good, key.sign(good), OMNI_LANE_KEYS), /does not match its signature/)
  const notJson = Buffer.from('{"schemaVersion":1')
  assert.throws(() => verifyOmniLane(notJson, key.sign(notJson), key.keys), /not JSON/)
  for (const fields of [{ schemaVersion: 2 }, { publisher: 'genie' }, { kind: 'plugin-lane' }, { keyId: 'omni-2027-01' }, { sequence: -1 }, { sequence: 1.5 }, { releases: {} }, { channels: null }]) {
    const bytes = Buffer.from(JSON.stringify(manifest(fields)))
    assert.throws(() => verifyOmniLane(bytes, key.sign(bytes), key.keys), /not a channels manifest/, JSON.stringify(fields))
  }
})

test('a listed release names its package; an unlisted one is null; a malformed entry is refused', () => {
  const lane = manifest()
  assert.deepEqual(laneRelease(lane, version), {
    version, commit: 'c'.repeat(40), name: `automagik-omni-${version}.tgz`,
    url: `https://github.com/automagik-si/omni/releases/download/v${version}/automagik-omni-${version}.tgz`, sha256: sha(pack), size: pack.length,
  })
  assert.equal(laneRelease(lane, '2.261201.2'), null)
  const broken = pkg => manifest({ releases: [{ version, package: { ...manifest().releases[0].package, ...pkg } }] })
  for (const pkg of [{ name: 'other.tgz' }, { url: 'http://github.com/x.tgz' }, { url: 'file:///etc/passwd' }, { sha256: 'abc' }, { size: 0 }, { size: 512 * 1024 * 1024 }]) {
    assert.throws(() => laneRelease(broken(pkg), version), /without a package/, JSON.stringify(pkg))
  }
  assert.equal(laneRelease(broken({ url: 'http://127.0.0.1:9/x.tgz' }), version).url, 'http://127.0.0.1:9/x.tgz')
})

test('OMNI_RELEASE_CHANNELS_URL names a mirror only over https or on loopback', () => {
  assert.equal(laneUrlOf({}), OMNI_LANE_URL)
  assert.equal(laneUrlOf({ OMNI_RELEASE_CHANNELS_URL: 'https://mirror.example/channels.json' }), 'https://mirror.example/channels.json')
  assert.equal(laneUrlOf({ OMNI_RELEASE_CHANNELS_URL: 'http://127.0.0.1:8080/channels.json' }), 'http://127.0.0.1:8080/channels.json')
  for (const value of ['http://mirror.example/channels.json', 'file:///tmp/channels.json', 'https://user:pw@mirror.example/c.json', 'nonsense']) {
    assert.equal(laneUrlOf({ OMNI_RELEASE_CHANNELS_URL: value }), OMNI_LANE_URL, value)
  }
})

test('a lane that does not answer is unreachable; one that answers and does not verify is refused after one retry', async (t) => {
  const env = { AUTOMAGIK_HOME: scratch(t) }
  const key = signer()
  for (const files of [{}, { [OMNI_LANE_URL]: 500, [OMNI_LANE_URL + '.sig']: 500 }, { [OMNI_LANE_URL]: new Error('offline'), [OMNI_LANE_URL + '.sig']: new Error('offline') }]) {
    const lane = createOmniLane({ ...serving(files), env, keys: key.keys, retryMs: 0 })
    assert.equal((await lane.read()).state, 'unreachable')
    assert.deepEqual(await lane.find(version), { lane: 'unreachable' })
  }
  const bytes = Buffer.from(JSON.stringify(manifest()))
  const forged = serving({ [OMNI_LANE_URL]: bytes, [OMNI_LANE_URL + '.sig']: signer().sign(bytes) })
  const waits = []
  const lane = createOmniLane({ fetch: forged.fetch, env, keys: key.keys, retryMs: 5, wait: async ms => { waits.push(ms) } })
  await assert.rejects(lane.find(version), error => error.code === 'omni-ai/refused' && /signature/.test(error.message) && !laneUnreachable(error))
  assert.deepEqual(waits, [5])
  assert.equal(forged.asked.length, 4)
  // The refusal is kept for a minute: no second retry storm.
  await assert.rejects(lane.find(version), /signature/)
  assert.equal(forged.asked.length, 4)
  assert.equal(existsSync(join(env.AUTOMAGIK_HOME, 'welcome', 'omni-lane.json')), false)
})

test('the seconds while the lane\'s two files are replaced pass on the retry', async (t) => {
  const env = { AUTOMAGIK_HOME: scratch(t) }
  const key = signer()
  const old = Buffer.from(JSON.stringify(manifest({ sequence: 41 })))
  const files = laneFiles(key, manifest())
  let reads = 0
  const { fetch } = serving({ [OMNI_LANE_URL]: () => (reads++ === 0 ? old : files[OMNI_LANE_URL]), [OMNI_LANE_URL + '.sig']: files[OMNI_LANE_URL + '.sig'] })
  const lane = createOmniLane({ fetch, env, keys: key.keys, retryMs: 0 })
  assert.equal((await lane.find(version)).lane, 'listed')
})

test('a lane older than the last one taken is refused, and the record only moves forward', async (t) => {
  const env = { AUTOMAGIK_HOME: scratch(t) }
  const record = join(env.AUTOMAGIK_HOME, 'welcome', 'omni-lane.json')
  const key = signer()
  const read = sequence => createOmniLane({ ...serving(laneFiles(key, manifest({ sequence }))), env, keys: key.keys, retryMs: 0 }).find(version)
  assert.equal((await read(42)).lane, 'listed')
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), { sequence: 42 })
  assert.equal(statSync(record).mode & 0o777, 0o600)
  assert.equal((await read(42)).lane, 'listed')
  await assert.rejects(read(41), /older \(sequence 41\) than the one already taken here \(42\)/)
  assert.equal((await read(43)).lane, 'listed')
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), { sequence: 43 })
  assert.deepEqual(await read(44).then(() => createOmniLane({ ...serving(laneFiles(key, manifest({ sequence: 44 }))), env, keys: key.keys }).find('2.261201.2')), { lane: 'unlisted' })
  writeFileSync(record, 'damaged')
  await assert.rejects(read(50), /damaged/)
})

test('a lane signed with another key, even a valid one, never reaches the npm path', async (t) => {
  const env = { AUTOMAGIK_HOME: scratch(t) }
  const { fetch } = serving(laneFiles(signer(), manifest()))
  await assert.rejects(createOmniLane({ fetch, env, retryMs: 0 }).find(version), /signature/)
})

test('the package is downloaded once, checked against the lane and kept with its .sha256', async (t) => {
  const dir = join(scratch(t), 'packages')
  const release = laneRelease(manifest(), version)
  const { fetch, asked } = serving({ [release.url]: pack })
  const path = await ensureOmniPackage(release, { dir, fetch })
  assert.equal(path, join(dir, `automagik-omni-${version}.tgz`))
  assert.deepEqual(readFileSync(path), pack)
  assert.equal(readFileSync(path + '.sha256', 'utf8'), `${sha(pack)}  automagik-omni-${version}.tgz\n`)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(await ensureOmniPackage(release, { dir, fetch }), path)
  assert.equal(asked.length, 1)
  // A kept file that no longer matches is downloaded again.
  writeFileSync(path, 'tampered')
  assert.equal(await ensureOmniPackage(release, { dir, fetch }), path)
  assert.deepEqual(readFileSync(path), pack)
  assert.equal(asked.length, 2)
})

test('package bytes that are not the lane\'s are refused and nothing is kept; a download that does not answer is unreachable', async (t) => {
  const release = laneRelease(manifest(), version)
  for (const body of [Buffer.from('the packed Omni CLJ'), Buffer.from('short'), Buffer.concat([pack, Buffer.from('!')])]) {
    const dir = join(scratch(t), 'packages')
    await assert.rejects(ensureOmniPackage(release, { dir, fetch: serving({ [release.url]: body }).fetch }),
      error => error.code === 'omni-ai/refused' && /Nothing was installed/.test(error.message) && !laneUnreachable(error))
    assert.equal(existsSync(dir), false)
  }
  for (const body of [503, new Error('reset')]) {
    const dir = join(scratch(t), 'packages')
    await assert.rejects(ensureOmniPackage(release, { dir, fetch: serving({ [release.url]: body }).fetch }), laneUnreachable)
  }
})

test('end to end on a loopback mirror: real HTTP, a test key, the lane, then the package', async (t) => {
  const key = signer()
  const files = new Map()
  const server = createServer((request, response) => {
    const body = files.get(request.url)
    response.writeHead(body ? 200 : 404).end(body)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  const data = manifest({}, `${base}/v${version}/automagik-omni-${version}.tgz`)
  const bytes = Buffer.from(JSON.stringify(data))
  files.set('/omni-lane/channels.json', bytes)
  files.set('/omni-lane/channels.json.sig', key.sign(bytes))
  files.set(`/v${version}/automagik-omni-${version}.tgz`, pack)
  const home = scratch(t)
  const env = { AUTOMAGIK_HOME: home, OMNI_RELEASE_CHANNELS_URL: `${base}/omni-lane/channels.json` }
  const lane = createOmniLane({ env, keys: key.keys, retryMs: 0 })
  const found = await lane.find(version)
  assert.equal(found.lane, 'listed')
  const path = await ensureOmniPackage(found.release, { dir: join(home, 'packages') })
  assert.deepEqual(readFileSync(path), pack)
  // The production key does not take the test key's lane.
  await assert.rejects(createOmniLane({ env: { ...env, AUTOMAGIK_HOME: scratch(t) }, retryMs: 0 }).find(version), /signature/)
  files.clear()
  assert.equal((await createOmniLane({ env, keys: key.keys }).read()).state, 'unreachable')
})

test('one caller giving up never ends another caller\'s read of the lane', async (t) => {
  const env = { AUTOMAGIK_HOME: scratch(t) }
  const key = signer()
  const files = laneFiles(key, manifest())
  let release
  const gate = new Promise(resolve => { release = resolve })
  const fetch = async (url) => {
    await gate
    return new Response(files[url])
  }
  const lane = createOmniLane({ fetch, env, keys: key.keys, retryMs: 0 })
  const impatient = new AbortController()
  const first = lane.find(version, impatient.signal)
  const second = lane.find(version, AbortSignal.timeout(5000))
  impatient.abort(new Error('gave up'))
  await assert.rejects(first, /gave up/)
  release()
  assert.equal((await second).lane, 'listed')
})
