import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { crc32, deflateRawSync } from 'node:zlib'
import {
  assembleOmni, assembleSandboxRuntime, extractZipFile, normalizeBundlePermissions, sandboxAutopgVersion,
  stripForbiddenFiles, verifyChannelsLane,
} from '../assemble-omni.mjs'
import { symlinks, walk } from '../secrecy.mjs'

test('verifies the Omni channels lane and rejects tampered bytes and a signed wrong publisher', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const lane = { schemaVersion: 1, kind: 'omni-channels', publisher: 'omni', keyId: 'test-key', releases: [] }
  const keys = [{ keyId: lane.keyId, publicKey: publicKey.export({ format: 'pem', type: 'spki' }) }]
  const encode = object => Buffer.from(JSON.stringify(object))
  const signature = bytes => sign(null, bytes, privateKey).toString('base64')
  const bytes = encode(lane), sig = signature(bytes)
  const wrongPublisher = encode({ ...lane, publisher: 'genie' })
  assert.deepEqual(verifyChannelsLane(bytes, sig, keys), lane)
  assert.throws(() => verifyChannelsLane(wrongPublisher, sig, keys), /signature does not match/)
  assert.throws(() => verifyChannelsLane(wrongPublisher, signature(wrongPublisher), keys), /is malformed/)
})

function zipFile(name, bytes, method) {
  const filename = Buffer.from(name)
  const data = method === 8 ? deflateRawSync(bytes) : bytes
  const crc = crc32(bytes)
  const local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(method, 8)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(bytes.length, 22)
  local.writeUInt16LE(filename.length, 26)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(method, 10)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(bytes.length, 24)
  central.writeUInt16LE(filename.length, 28)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + filename.length, 12)
  end.writeUInt32LE(local.length + filename.length + data.length, 16)
  return Buffer.concat([local, filename, data, central, filename, end])
}

for (const [method, name] of [[0, 'stored'], [8, 'deflate']]) {
  test(`extracts a binary from a ${name} ZIP entry`, () => {
    const bytes = Buffer.from([0, 42, 255, 218])
    const zip = zipFile('bun-linux-x64/bun', bytes, method)
    assert.deepEqual(extractZipFile(zip, '/bun'), bytes)
    assert.throws(() => extractZipFile(zip, '/absent'), /ZIP archive does not contain/)
  })
}

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'assemble-omni-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('rejects signed Omni releases with omitted or empty commits', async t => {
  const root = sandbox(t)
  const welcomePkgPath = join(root, 'package.json'), keysPath = join(root, 'keys.json')
  const pin = { version: '2.261109.2', commit: 'a'.repeat(40) }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const keys = [{ keyId: 'test-key', publicKey: publicKey.export({ format: 'pem', type: 'spki' }) }]
  writeFileSync(welcomePkgPath, JSON.stringify({ automagik: { omni: pin } }))
  writeFileSync(keysPath, JSON.stringify({ omni: keys }))

  for (const commit of [undefined, '']) {
    const body = Buffer.from(JSON.stringify({
      schemaVersion: 1, kind: 'omni-channels', publisher: 'omni', keyId: 'test-key',
      releases: [{ version: pin.version, commit }],
    }))
    const signature = sign(null, body, privateKey).toString('base64')
    const laneUrl = 'https://example.invalid/channels.json'
    const fetch = async (url) => {
      assert.ok(url === laneUrl || url === `${laneUrl}.sig`)
      return new Response(url === laneUrl ? body : signature)
    }
    await assert.rejects(
      assembleOmni({ out: join(root, 'out'), laneUrl, welcomePkgPath, keysPath, fetch }),
      /omni-lane commit .* does not match pinned/,
    )
  }
})

test('requires a non-empty autopg version in the installed sandbox metadata', () => {
  for (const metadata of [{}, { autopg: '' }, { autopg: ' ' }, { autopg: 3 }]) {
    assert.throws(() => sandboxAutopgVersion(metadata), /sandbox metadata lacks an autopg version/)
  }
  assert.equal(sandboxAutopgVersion({ autopg: '3.4.0' }), '3.4.0')
})

function installedSandbox(root) {
  const build = join(root, 'build')
  for (const part of ['bin', 'autopg', 'runtime/node_modules']) mkdirSync(join(build, part), { recursive: true })
  return build
}

test('assembles the PostgreSQL cache with executable binaries, libraries and relative symlinks', t => {
  const root = sandbox(t), build = installedSandbox(root), out = join(root, 'out')
  const cacheKey = 'pgserve/bin/linux-x64'
  const cache = join(build, cacheKey)
  mkdirSync(join(cache, 'bin'), { recursive: true })
  mkdirSync(join(cache, 'lib'))
  writeFileSync(join(cache, '.version'), 'fixture version')
  for (const bin of ['initdb', 'postgres']) writeFileSync(join(cache, 'bin', bin), bin, { mode: 0o700 })
  writeFileSync(join(cache, 'lib', 'libpq.so.5'), 'fixture library', { mode: 0o600 })
  symlinkSync('libpq.so.5', join(cache, 'lib', 'libpq.so'))
  writeFileSync(join(cache, 'payload.tgz'), 'archive')
  writeFileSync(join(cache, 'types.d.ts'), 'declaration')
  const bundledSandbox = join(out, 'sandbox')
  const bundledCache = join(bundledSandbox, cacheKey)

  assembleSandboxRuntime(build, bundledSandbox)
  normalizeBundlePermissions(out)

  assert.deepEqual(readdirSync(bundledCache).sort(), ['.version', 'bin', 'lib'])
  assert.equal(readFileSync(join(bundledCache, '.version'), 'utf8'), 'fixture version')
  for (const bin of ['initdb', 'postgres']) {
    const path = join(bundledCache, 'bin', bin)
    assert.equal(readFileSync(path, 'utf8'), bin)
    assert.equal(lstatSync(path).mode & 0o777, 0o755)
  }
  assert.equal(lstatSync(join(bundledCache, 'lib', 'libpq.so.5')).mode & 0o777, 0o644)
  assert.equal(readlinkSync(join(bundledCache, 'lib', 'libpq.so')), 'libpq.so.5')
  assert.equal(readFileSync(join(bundledCache, 'lib', 'libpq.so'), 'utf8'), 'fixture library')

  writeFileSync(join(root, 'external'), 'external')
  symlinkSync('../../../../../../external', join(cache, 'lib', 'outside'))
  assert.throws(() => assembleSandboxRuntime(build, join(root, 'other-out', 'sandbox')), /external symlink forbidden/)
})

test('fails assembly when pgserve/bin is missing or lacks a complete PostgreSQL cache', t => {
  const root = sandbox(t), build = installedSandbox(root), out = join(root, 'out')
  assert.throws(() => assembleSandboxRuntime(build, out), /sandbox install is missing pgserve\/bin/)
  const cache = join(build, 'pgserve', 'bin', 'linux-x64')
  mkdirSync(join(cache, 'bin'), { recursive: true })
  writeFileSync(join(cache, '.version'), 'fixture version')
  writeFileSync(join(cache, 'bin', 'initdb'), 'fixture initdb')
  assert.throws(() => assembleSandboxRuntime(build, out), /pgserve\/bin is missing a PostgreSQL cache/)
})

test('normalizes bundle permissions and leaves relative symlinks intact', t => {
  const root = sandbox(t), dir = join(root, 'runtime')
  const file = join(dir, 'config.json'), executable = join(dir, 'run')
  const link = join(dir, 'run-link'), outside = join(root, 'outside')
  const outsideLink = join(dir, 'outside-link')
  mkdirSync(dir, { mode: 0o700 })
  writeFileSync(file, '', { mode: 0o600 })
  writeFileSync(executable, '', { mode: 0o700 })
  writeFileSync(outside, '', { mode: 0o600 })
  symlinkSync('run', link)
  symlinkSync('../outside', outsideLink)

  normalizeBundlePermissions(dir)

  const mode = path => lstatSync(path).mode & 0o777
  assert.equal(mode(dir), 0o755)
  assert.equal(mode(file), 0o644)
  assert.equal(mode(executable), 0o755)
  assert.equal(mode(outside), 0o600)
  assert.equal(readlinkSync(link), 'run')
  assert.equal(readlinkSync(outsideLink), '../outside')
})

test('rejects absolute symlinks even when the target exists inside the bundle', t => {
  const root = sandbox(t), target = join(root, 'runtime.js'), link = join(root, 'absolute')
  writeFileSync(target, 'runtime')
  symlinkSync(target, link)
  assert.throws(() => stripForbiddenFiles(root), /absolute symlink forbidden/)
})

test('rejects relative symlinks resolving outside the bundle', t => {
  const parent = sandbox(t), root = join(parent, 'bundle')
  mkdirSync(root)
  writeFileSync(join(parent, 'external'), 'external file')
  symlinkSync('../external', join(root, 'relative'))
  assert.throws(() => stripForbiddenFiles(root), /external symlink forbidden/)
})

test('removes pruned package links, declarations and archives while keeping live relative links', t => {
  const root = sandbox(t)
  const modules = join(root, 'runtime', 'node_modules')
  const bin = join(modules, '.bin'), pkg = join(modules, 'example')
  mkdirSync(bin, { recursive: true })
  mkdirSync(pkg)
  writeFileSync(join(pkg, 'run.js'), 'healthy')
  writeFileSync(join(pkg, 'types.d.ts'), 'declaration')
  writeFileSync(join(pkg, 'payload.tar.gz'), 'archive')
  writeFileSync(join(pkg, 'nested.ZIP'), 'archive')
  symlinkSync('../@anthropic-ai/sdk/cli.js', join(bin, 'anthropic-ai-sdk'))
  symlinkSync('anthropic-ai-sdk', join(bin, 'sdk-alias'))
  symlinkSync('../example/types.d.ts', join(bin, 'types'))
  symlinkSync('../example/payload.tar.gz', join(bin, 'payload'))
  symlinkSync('../example/run.js', join(bin, 'run'))
  symlinkSync('run', join(bin, 'run-alias'))
  symlinkSync('cycle-b', join(bin, 'cycle-a'))
  symlinkSync('cycle-a', join(bin, 'cycle-b'))

  assert.ok(symlinks(root, walk(root)).some(entry => entry.kind === 'dangling'
    && entry.file === 'runtime/node_modules/.bin/anthropic-ai-sdk'))
  stripForbiddenFiles(root)

  assert.deepEqual(symlinks(root, walk(root)), [])
  assert.deepEqual(readdirSync(bin).sort(), ['run', 'run-alias'])
  assert.deepEqual(readdirSync(pkg), ['run.js'])
  assert.ok(lstatSync(join(bin, 'run')).isSymbolicLink())
  assert.equal(readFileSync(join(bin, 'run-alias'), 'utf8'), 'healthy')
})
