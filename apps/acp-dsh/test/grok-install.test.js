import assert from 'node:assert/strict'
import {
  existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { AGENTS } from '../src/host/agents.js'
import { CLI_CHECK_EVERY_MS, CliStore } from '../src/host/clis.js'
import {
  checkGrokVersion, fetchGrokManifest, GROK_FEED, grokPlatform, installGrok,
} from '../src/host/grok-source.js'
import { cliBytes, GROK, grokWorld } from './fixtures/grok-world.js'

const spec = AGENTS[GROK]
const linux = { platform: 'linux', arch: 'x64', musl: false }
const version = '9.9.9'
const signer = 'C=US, ST=Texas, L=Bastrop, O=X Corp., CN=X Corp.'
const unixOnly = { skip: process.platform === 'win32' && 'the fake CLI uses a POSIX shebang' }
const scratch = t => {
  const dir = mkdtempSync(join(tmpdir(), 'grok-install-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const binaryName = (key, release = version) =>
  `grok-${release}-${key}${key.startsWith('windows-') ? '.exe' : ''}`
const manifest = (key, release = version) => ({
  version: release,
  url: `${GROK_FEED}/${binaryName(key, release)}.gz`,
})

function corruptGzip(bytes) {
  const gzip = gzipSync(bytes)
  // The first byte of the CRC is eight bytes from the end of the gzip member.
  gzip[gzip.length - 8] ^= 1
  return gzip
}

test('Grok feed keys cover supported platforms and reject unsupported hosts', () => {
  for (const [platform, os] of [['linux', 'linux'], ['darwin', 'macos'], ['win32', 'windows']]) {
    for (const [arch, suffix] of [['x64', 'x86_64'], ['arm64', 'aarch64']]) {
      assert.equal(grokPlatform({ platform, arch, musl: false }), `${os}-${suffix}`)
    }
  }
  for (const input of [
    { ...linux, musl: true }, { ...linux, arch: 'ia32' }, { ...linux, platform: 'freebsd' },
  ]) {
    assert.throws(() => grokPlatform(input), /Grok Build does not support/)
  }
})

test('manifest reads only the stable pointer with redirects disabled', async () => {
  for (const key of ['linux-x86_64', 'linux-aarch64', 'macos-x86_64', 'macos-aarch64',
    'windows-x86_64', 'windows-aarch64']) {
    const calls = []
    const fetch = async (url, options) => {
      assert.equal(options.redirect, 'error')
      calls.push(url)
      return new Response(`${version}\n`)
    }
    assert.deepEqual(await fetchGrokManifest(key, { fetch }), manifest(key))
    assert.deepEqual(calls, ['https://x.ai/cli/stable'])
  }
})

test('manifest refuses invalid pointers and redirects', async () => {
  const key = 'linux-x86_64'
  for (const pointer of ['1'.repeat(65), '9.9.9\n\n', '09.9.9']) {
    await assert.rejects(fetchGrokManifest(key, { fetch: async () => new Response(pointer) }),
      /too large|version was unreadable/)
  }
  const redirected = new Response(version)
  Object.defineProperty(redirected, 'redirected', { value: true })
  await assert.rejects(fetchGrokManifest(key, { fetch: async () => redirected }),
    /could not provide stable/)
})

test('decoded cap and corrupt gzip failures leave the staging folder empty', async t => {
  const dir = scratch(t)
  const bytes = Buffer.from('decoded fake binary')
  const expected = manifest('linux-x86_64')
  const fetch = async (url, { redirect }) => {
    assert.equal(url, expected.url)
    assert.equal(redirect, 'error')
    return new Response(gzipSync(bytes))
  }
  await assert.rejects(installGrok(dir, spec, expected, { fetch, maxDecoded: bytes.length - 1 }),
    /decoded download was too large/)
  assert.deepEqual(readdirSync(dir), [])
  await assert.rejects(installGrok(dir, spec, expected, {
    fetch: async () => new Response(corruptGzip(bytes)),
  }), { code: 'Z_DATA_ERROR' })
  assert.deepEqual(readdirSync(dir), [])
})

test('Unix layout uses a single executable', unixOnly, async t => {
  const dir = scratch(t)
  const bytes = cliBytes(dir, version)
  await installGrok(dir, spec, manifest('linux-x86_64'),
    { platform: 'linux', fetch: async () => new Response(gzipSync(bytes)) })
  const bin = join(dir, 'bin', 'grok')
  assert.deepEqual(readdirSync(join(dir, 'bin')), ['grok'])
  assert.equal(lstatSync(bin).isFile(), true)
  assert.equal(lstatSync(bin).mode & 0o777, 0o755)
  assert.deepEqual(readFileSync(bin), bytes)
})

const signature = { Status: 'Valid', Subject: signer, TimeStamper: true }
for (const [label, result] of [
  ['projected string status', signature],
  ['numeric status', { ...signature, Status: 0 }],
  ['wrong subject', { ...signature, Subject: 'CN=Other' }],
  ['no timestamp', { ...signature, TimeStamper: false }],
  ['missing timestamp', { Status: 'Valid', Subject: signer }],
  ['invalid JSON', 'not JSON'],
  ['nonzero exit', Object.assign(new Error('process exited'), { code: 1 })],
  ['timeout', Object.assign(new Error('timeout'), { killed: true })],
]) {
  test(`Windows signature: ${label}`, async t => {
    const dir = scratch(t)
    const bytes = Buffer.from('fake PE bytes')
    const expected = manifest('windows-x86_64')
    const calls = []
    const run = (command, args, { env, timeout }, done) => {
      calls.push({ command, args, env, timeout })
      if (command !== 'powershell.exe') return done(null, `grok ${version}\n`)
      assert.deepEqual(readFileSync(env.AUTOMAGIK_SIGNED_PATH), bytes)
      const output = typeof result === 'string' ? result : JSON.stringify(result)
      done(result instanceof Error ? result : null, output)
    }
    const install = async () => {
      await installGrok(dir, spec, expected, {
        platform: 'win32', fetch: async () => new Response(gzipSync(bytes)), run,
      })
      const bin = join(dir, 'bin', 'grok.exe')
      assert.deepEqual(readdirSync(join(dir, 'bin')), ['grok.exe'])
      assert.deepEqual(readFileSync(bin), bytes)
      await checkGrokVersion(bin, version, { scratch: dir, run })
      return bin
    }
    if (result === signature) {
      const bin = await install()
      assert.deepEqual(calls.map(call => call.command), ['powershell.exe', bin])
      assert.deepEqual(calls[1].args, ['--no-auto-update', '--version'])
      assert.equal(calls[1].env.HOME, dir)
      assert.equal(calls[1].env.GROK_HOME, join(dir, '.grok'))
    } else {
      await assert.rejects(install(), /Grok Build's Windows signature did not check out/)
      assert.deepEqual(calls.map(call => call.command), ['powershell.exe'])
      assert.deepEqual(readdirSync(dir), [])
    }
    const [{ args, env, timeout }] = calls
    assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command'])
    assert.match(args[3], /Get-AuthenticodeSignature -LiteralPath \$env:AUTOMAGIK_SIGNED_PATH/)
    assert.match(args[3], /Status = \[string\]\$s\.Status/)
    assert.match(args[3], /Subject = \[string\]\$s\.SignerCertificate\.Subject/)
    assert.match(args[3], /TimeStamper = \[bool\]\$s\.TimeStamperCertificate/)
    assert.equal(env.AUTOMAGIK_SIGNED_PATH, join(dir, 'bin', 'grok.exe'))
    assert.equal(args[3].includes(env.AUTOMAGIK_SIGNED_PATH), false)
    assert.equal(timeout, 15_000)
  })
}

test('managed-only discovery and app triggers require the first click', unixOnly, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const w = grokWorld(t)
  await assert.rejects(w.service.installCli(GROK), { code: 'acp-install/off' })
  assert.equal(w.cliStore.find(spec, join(w.dir, 'path-bin', 'grok')), undefined)
  await assert.rejects(w.cliStore.ensure(spec, join(w.dir, 'path-bin', 'grok'), { force: true }),
    /Grok Build installs only when the person clicks Install/)
  for (const on of [false, true]) {
    w.config.grok = on
    w.ctx.emit('loader/volatile-update')
    w.ctx.emit('plugin-manager/changed', { reason: 'install' })
    t.mock.timers.tick(CLI_CHECK_EVERY_MS + 5000)
    await w.service.retry(GROK)
    await w.service.refresh()
    await w.settle()
    assert.deepEqual(w.feed.calls, [])
    assert.deepEqual(w.trace(), [])
    assert.equal((await w.row()).cli.state, 'missing')
  }
  t.mock.timers.reset()
  await w.service.installCli(GROK)
  await w.settle()
  const row = await w.row()
  assert.equal(row.cli.state, 'ready')
  assert.equal(row.cli.managed, true)
  assert.equal(row.cli.updates, 'app')
  assert.equal(w.feed.calls.filter(name => name === 'stable').length, 1)
  assert.equal(w.trace().some(event => event.version === '1.0.0'), false)
  const [folder] = readdirSync(join(w.home, 'grok')).filter(name => /^\d/.test(name))
  assert.deepEqual(readdirSync(join(w.home, 'grok', folder)), ['bin'])
  await w.cliStore.ensure(spec, undefined, { click: true })
  await assert.rejects(w.cliStore.update('grok', spec), /acp-install\/manual/)
})

function storeWorld(t) {
  const dir = scratch(t)
  const calls = []
  const feed = { release: version, binaryVersion: undefined, download: undefined, corrupt: false }
  const key = grokPlatform(linux)
  const store = new CliStore({
    home: dir, platform: linux, versionEnv: () => ({}),
    sources: { grok: {
      platform: grokPlatform,
      manifest: async () => {
        calls.push(['manifest', feed.release])
        return manifest(key, feed.release)
      },
      install: async (stage, row, release, options) => {
        calls.push(['download', release.version])
        await feed.download?.(options.signal)
        const bytes = cliBytes(dir, feed.binaryVersion ?? release.version)
        const gzip = feed.corrupt ? corruptGzip(bytes) : gzipSync(bytes)
        return installGrok(stage, row, release, {
          ...options, fetch: async () => new Response(gzip),
        })
      },
      version: checkGrokVersion,
    } },
  })
  t.after(() => store.dispose())
  const folders = () => existsSync(join(dir, 'grok'))
    ? readdirSync(join(dir, 'grok')).filter(name => name !== 'logs').sort() : []
  return { calls, feed, folders, store }
}

test('a wrong version, corrupt gzip or quit publishes nothing', unixOnly, async t => {
  const { feed, folders, store } = storeWorld(t)
  feed.binaryVersion = '1.0.0'
  await assert.rejects(store.ensure(spec, undefined, { click: true }), /version check/)
  assert.deepEqual(folders(), [])
  feed.binaryVersion = undefined
  feed.corrupt = true
  await assert.rejects(store.ensure(spec, undefined, { click: true }), /incorrect data check/)
  assert.deepEqual(folders(), [])
  feed.corrupt = false
  const entered = Promise.withResolvers()
  feed.download = signal => new Promise((resolve, reject) => {
    const abort = () => reject(new Error('install stopped: DSH is quitting'))
    signal.addEventListener('abort', abort, { once: true })
    entered.resolve()
  })
  const job = store.ensure(spec, undefined, { click: true })
  await entered.promise
  store.dispose()
  await assert.rejects(job, /quitting/)
  assert.deepEqual(folders(), [])
})

test('Grok updates check eligibility, coalesce and only publish newer versions', unixOnly, async t => {
  const { calls, feed, folders, store } = storeWorld(t)
  const check = options => store.ensure(spec, undefined, options)
  await assert.rejects(check({ force: true }), /acp-install\/manual/)
  assert.deepEqual(calls, [])
  const original = await check({ click: true })
  calls.length = 0
  assert.deepEqual(await check({ force: true, allowed: () => false }), original)
  assert.deepEqual(calls, [])
  for (const release of ['9.9.8', '9.9.9']) {
    feed.release = release
    assert.deepEqual(await check({ force: true }), original)
  }
  assert.deepEqual(calls, [['manifest', '9.9.8'], ['manifest', '9.9.9']])
  assert.deepEqual(await check(), original)
  assert.equal(calls.length, 2)

  feed.release = '9.9.10'
  const entered = Promise.withResolvers()
  const releaseDownload = Promise.withResolvers()
  feed.download = () => { entered.resolve(); return releaseDownload.promise }
  const one = check({ force: true })
  await entered.promise
  const two = check({ force: true })
  assert.equal(check({ force: true }), two)
  releaseDownload.resolve()
  const [next, rechecked] = await Promise.all([one, two])
  assert.deepEqual(next, rechecked)
  assert.equal(next.version, '9.9.10')
  assert.deepEqual(calls.slice(2), [
    ['manifest', '9.9.10'], ['download', '9.9.10'], ['manifest', '9.9.10'],
  ])
  assert.equal(folders().length, 2)
  assert.equal(existsSync(original.path), true)

  feed.release = '9.9.11'
  let on = true
  feed.download = async () => { on = false }
  assert.deepEqual(await check({ force: true, allowed: () => on }), next)
  assert.equal(folders().length, 2)
  feed.download = async () => { throw new Error('offline fake download') }
  await assert.rejects(check({ force: true }), /offline fake download/)
  assert.match(store.lastError('grok'), /offline fake download/)
  assert.deepEqual(store.find(spec), next)
  assert.equal(folders().length, 2)
})

test('automatic checks never update Antigravity', async t => {
  const agy = AGENTS['acp-antigravity']
  const dir = scratch(t)
  const store = new CliStore({
    home: dir, platform: linux,
    manifest: async () => assert.fail('Antigravity must not read the feed'),
  })
  t.after(() => store.dispose())
  const bin = { path: join(dir, 'agy'), version, managed: true }
  t.mock.method(store, 'binOf', () => bin)
  await assert.rejects(store.ensure(agy, undefined, { force: true }),
    /installs only when.*clicks Install/)
  assert.deepEqual(await store.ensure(agy, undefined, { click: true }), bin)
})
