import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { ensureCli, versionParent } from '../src/clis/install.js'
import { ensureManagedCli } from '../src/clis/ensure.js'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')

test('the install version probe sets Node launch variables only for bw', () => {
  const env = { PATH: '/usr/bin' }
  const appDataDir = '/fixture/app-data'
  assert.deepEqual(versionParent({ file: '/fixture/electron', prefix: ['/fixture/bw.js'], node: true }, appDataDir, env), {
    ...env, ELECTRON_RUN_AS_NODE: '1', BITWARDENCLI_APPDATA_DIR: appDataDir, NODE_NO_WARNINGS: '1',
  })
  assert.deepEqual(versionParent({ file: '/fixture/bws', prefix: [] }, appDataDir, env), { PATH: '/usr/bin' })
})

test('a verified managed executable is published once and reused', async t => {
  const home = mkdtempSync(join(tmpdir(), 'managed-vault-cli-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const archive = Buffer.from('fixture archive for bws')
  const executable = Buffer.from('fixture executable for bws')
  const calls = { download: 0, unpack: 0, version: 0 }
  const options = {
    home,
    platform: 'linux',
    arch: 'x64',
    pins: { bws: { version: '2.1.0', assets: {
      'linux-x64': { url: 'https://fixtures.invalid/bws.zip', sha256: hash(archive), bin: 'bws' },
    } } },
    fetch: async () => {
      calls.download++
      return new Response(archive)
    },
    unpack: async bytes => {
      calls.unpack++
      assert.equal(hash(bytes), hash(archive))
      return executable
    },
    run: async (launch, args) => {
      calls.version++
      assert.deepEqual(args, ['--version'])
      assert.equal(hash(readFileSync(launch.file)), hash(executable))
      return { code: 0, stdout: 'bws 2.1.0\n', stderr: '' }
    },
  }
  const [first, second] = await Promise.all([ensureCli('bws', options), ensureCli('bws', options)])
  assert.equal(first.ok, true)
  assert.deepEqual(second, first)
  assert.equal(existsSync(first.launch.file), true)
  assert.deepEqual(calls, { download: 1, unpack: 1, version: 1 })

  const bad = await ensureCli('bws', {
    ...options,
    pins: { bws: { ...options.pins.bws, version: '2.1.1' } },
    fetch: async () => new Response('bad checksum'),
    unpack: () => assert.fail('an archive must authenticate before unpacking'),
  })
  assert.deepEqual(bad, { ok: false, code: 'checksum' })
  const nextPin = { bws: { ...options.pins.bws, version: '2.1.1' } }
  assert.deepEqual(await ensureCli('bws', { ...options, pins: nextPin }), { ok: false, code: 'version' })
  const stopped = new AbortController()
  const interrupted = await ensureCli('bws', {
    ...options, pins: nextPin, signal: stopped.signal,
    run: async () => {
      stopped.abort()
      return { code: 0, stdout: 'bws 2.1.1\n', stderr: '' }
    },
  })
  assert.deepEqual(interrupted, { ok: false, code: 'cancelled' })
  assert.deepEqual(readdirSync(join(home, 'clis', 'bws')), ['2.1.0'])
  assert.equal(hash(readFileSync(first.launch.file)), hash(executable))
})

// The host's Bitwarden setup (RFC 0034 Q10 amendment) reaches the installer only through the Vault service.
async function vaultService(t, ensure) {
  const { apply } = await import('../index.js')
  let service
  apply({ get: () => undefined, provide(_name, value) { service = value }, effect() {} }, {}, { ensure })
  t.after(() => service.prepareQuit())
  return service
}

test('the Vault service fetches only bws, against the shipped 2.1.0 pin, and refuses a download whose sha256 differs', async t => {
  const home = mkdtempSync(join(tmpdir(), 'managed-vault-cli-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const pins = JSON.parse(readFileSync(new URL('../src/clis/pins.json', import.meta.url), 'utf8'))
  assert.equal(pins.bws.version, '2.1.0')
  assert.equal(pins.bws.assets['linux-x64'].sha256, 'ba8233c3a4aee5d43e3c73bbd04d99e9bc5aba13bbbfd06d89b073abe732b860')
  const fetched = []
  const service = await vaultService(t, (id, options) => ensureCli(id, {
    ...options, home, platform: 'linux', arch: 'x64',
    fetch: async url => { fetched.push(url); return new Response('a tampered bws archive') },
    unpack: () => assert.fail('an archive must authenticate before unpacking'),
    run: () => assert.fail('an unverified executable must never run'),
  }))
  assert.equal(Object.keys(service).includes('ensureCli'), false)
  assert.deepEqual(await service.ensureCli({ id: 'bw' }), { ok: false, code: 'refused' })
  assert.deepEqual(await service.ensureCli({ id: '../bws' }), { ok: false, code: 'refused' })
  assert.deepEqual(await service.ensureCli({ id: 'bws' }), { ok: false, code: 'checksum' })
  assert.deepEqual(fetched, [pins.bws.assets['linux-x64'].url])
  assert.equal(existsSync(join(home, 'clis', 'bws', '2.1.0')), false)
  assert.deepEqual(readdirSync(join(home, 'clis', 'bws')).filter(name => !name.startsWith('.install.lock')), [])
})

test('the Vault service bws fetch is idempotent: a verified copy is reused without a second download', async t => {
  const home = mkdtempSync(join(tmpdir(), 'managed-vault-cli-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const archive = Buffer.from('fixture archive for the Vault service')
  let downloads = 0
  const service = await vaultService(t, (id, options) => ensureCli(id, {
    ...options, home, platform: 'linux', arch: 'x64',
    pins: { bws: { version: '2.1.0', assets: { 'linux-x64': { url: 'https://fixtures.invalid/bws.zip', sha256: hash(archive), bin: 'bws' } } } },
    fetch: async () => { downloads++; return new Response(archive) },
    unpack: async () => Buffer.from('fixture executable'),
    run: async () => ({ code: 0, stdout: 'bws 2.1.0\n', stderr: '' }),
  }))
  assert.deepEqual(await service.ensureCli({ id: 'bws' }), { ok: true })
  assert.deepEqual(await service.ensureCli({ id: 'bws' }), { ok: true })
  assert.equal(downloads, 1)
})

const bwArchiveCases = [
  {
    name: 'allows a bare package directory',
    members: [['d', 'package'], ['-', 'package/package.json']],
    lastCall: 'version',
  },
  {
    name: 'allows an alternate consistent root',
    members: [['-', 'alternate/package.json'], ['d', 'alternate/']],
    lastCall: 'version',
  },
  {
    name: 'refuses mixed roots',
    members: [['-', 'package/package.json'], ['-', 'alternate/README.md']],
    lastCall: '-tzf',
  },
  {
    name: 'refuses a parent segment',
    members: [['-', 'package/package.json'], ['-', 'package/../README.md']],
    lastCall: '-tzf',
  },
  {
    name: 'refuses a link member',
    members: [['-', 'package/package.json'], ['l', 'package/shortcut', ' -> package.json']],
    lastCall: '-tvzf',
  },
]

const bwVersion = '2026.10.1'
const bwBin = 'node_modules/@bitwarden/cli/build/bw.js'

function bwFixture(t, { members, calls, lastCall = 'version', run }) {
  const home = mkdtempSync(join(tmpdir(), 'managed-vault-cli-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const archive = Buffer.from('fixture bytes for bw package listing')
  const integrity = 'sha512-' + createHash('sha512').update(archive).digest('base64')
  const packageName = '@bitwarden/cli'
  return {
    home,
    platform: 'linux',
    pins: { bw: { version: bwVersion, bin: bwBin } },
    bwLock: { version: bwVersion, packages: { [packageName]: [`${packageName}@${bwVersion}`, integrity] } },
    fetch: async () => {
      calls.push('fetch')
      return new Response(archive)
    },
    runPackageTool: async (_tool, [action, , ...args]) => {
      calls.push(action)
      if (action === '-tzf') return { stdout: members.map(([, path]) => path + '\n').join('') }
      if (action === '-tvzf') return { stdout: members.map(([type, path, suffix = '']) =>
        `${type}rw-r--r-- 0/0 0 2026-01-01 00:00 ${path}${suffix}\n`).join('') }
      assert.equal(lastCall, 'version', 'refused members must never reach extraction')
      assert.equal(action, '-xzf')
      const target = args[1]
      assert.deepEqual(args, ['-C', target, '--strip-components', '1', '--no-same-owner', '--no-same-permissions'])
      writeFileSync(join(target, 'package.json'), JSON.stringify({ name: packageName, version: bwVersion }))
      mkdirSync(join(target, 'build'))
      writeFileSync(join(target, 'build', 'bw.js'), 'fixture executable for bw')
      return { stdout: '' }
    },
    run,
  }
}

for (const { name, members, lastCall } of bwArchiveCases) {
  test(`managed bw archive ${name}`, async t => {
    const expectedCalls = ['fetch', '-tzf', '-tvzf', '-xzf', 'version']
    const calls = []
    const options = bwFixture(t, {
      members, calls, lastCall,
      run: async (launch, args, { cwd }) => {
        calls.push('version')
        assert.deepEqual(args, ['--version'])
        assert.deepEqual(launch.prefix, [join(cwd, bwBin)])
        assert.equal(existsSync(launch.prefix[0]), true)
        return { code: 0, stdout: bwVersion + '\n', stderr: '' }
      },
    })
    const result = await ensureCli('bw', options)
    const { home } = options
    if (lastCall === 'version') {
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.deepEqual(result.launch.prefix, [join(home, 'clis', 'bw', bwVersion, bwBin)])
      assert.equal(readFileSync(join(home, 'clis', 'bw', bwVersion, '.installed'), 'utf8'), bwVersion)
    } else {
      assert.deepEqual(result, { ok: false, code: 'checksum' })
      assert.deepEqual(readdirSync(join(home, 'clis', 'bw')), [])
    }
    assert.deepEqual(calls, expectedCalls.slice(0, expectedCalls.indexOf(lastCall) + 1))
  })
}

const firstRunNotice = dir => `Could not find data file, "${join(dir, 'data.json')}"; creating it instead.\n`
const bwVersionCases = [
  { name: 'accepts the exact first-run notice and discards probe data', ok: true },
  { name: 'refuses unrelated stderr', overrides: () => ({ stderr: 'unexpected stderr\n' }) },
  { name: 'refuses the first-run notice for another path', overrides: dir => ({ stderr: firstRunNotice(dir + '-other') }) },
  { name: 'refuses a nonzero exit', overrides: () => ({ code: 1 }) },
  { name: 'refuses prefixed stdout', overrides: () => ({ stdout: `bw ${bwVersion}\n` }) },
]

for (const { name, overrides, ok = false } of bwVersionCases) {
  test(`managed bw version ${name}`, async t => {
    const calls = []
    let stage
    let probeDir
    let mode
    const options = bwFixture(t, {
      members: [['d', 'package'], ['-', 'package/package.json']],
      calls,
      run: async (_launch, args, { cwd, appDataDir = cwd }) => {
        calls.push('version')
        assert.deepEqual(args, ['--version'])
        stage = cwd
        probeDir = appDataDir
        mode = statSync(probeDir).mode & 0o777
        writeFileSync(join(probeDir, 'data.json'), '{}')
        return { code: 0, stdout: bwVersion + '\n', stderr: firstRunNotice(probeDir), ...overrides?.(probeDir) }
      },
    })
    const result = await ensureCli('bw', options)
    const folder = join(options.home, 'clis', 'bw')
    assert.deepEqual(calls, ['fetch', '-tzf', '-tvzf', '-xzf', 'version'])
    if (ok) {
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.notEqual(probeDir, stage)
      assert.equal(dirname(probeDir), dirname(stage))
      if (process.platform !== 'win32') assert.equal(mode, 0o700)
      const managed = join(folder, bwVersion)
      assert.equal(readFileSync(join(managed, '.installed'), 'utf8'), bwVersion)
      assert.equal(existsSync(join(managed, 'data.json')), false)
    } else {
      assert.deepEqual(result, { ok: false, code: 'version' })
      assert.deepEqual(readdirSync(folder), [])
    }
    assert.equal(existsSync(probeDir), false)
  })
}

test('the provider CLI entry forwards only the cancellation signal', async () => {
  let fetched = 0
  const spy = async () => { fetched++ }
  assert.deepEqual(await ensureManagedCli('bw', { signal: AbortSignal.abort(), pins: {}, bwLock: {}, fetch: spy }),
    { ok: false, code: 'cancelled' })
  assert.equal(fetched, 0)
  // Read from the source: the pre-aborted call above returns before ensureCli could use a forwarded bwLock or fetch.
  const source = readFileSync(new URL('../src/clis/ensure.js', import.meta.url), 'utf8')
  assert.deepEqual([...source.matchAll(/ensureCli\(([^)]*)\)/g)].map(([, args]) => args), ['id, { signal }'])
})

test('a cold bw install reads the shipped package lock', async t => {
  const home = mkdtempSync(join(tmpdir(), 'managed-bw-lock-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const lock = JSON.parse(readFileSync(new URL('../src/clis/bw-lock.json', import.meta.url), 'utf8'))
  const expected = new Set(Object.values(lock.packages).map(([spec]) => {
    const at = spec.lastIndexOf('@')
    const name = spec.slice(0, at)
    return 'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-' + spec.slice(at + 1) + '.tgz'
  }))
  const requested = []
  assert.deepEqual(await ensureCli('bw', { home, fetch: async url => {
    requested.push(url)
    return new Response(null, { status: 404 })
  } }), { ok: false, code: 'network' })
  assert.ok(requested.length > 0)
  assert.ok(requested.every(url => expected.has(url)))
})
