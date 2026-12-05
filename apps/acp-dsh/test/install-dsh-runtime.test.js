// Exercise the real bundled pnpm against two adapter dependency trees without a public registry.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { AdapterStore, platformPackages } from '../src/host/install.js'

const VERSION = '1.2.3'
const ENTRY = 'dist/index.js'
const CLAUDE = '@agentclientprotocol/claude-agent-acp'
const CODEX = '@agentclientprotocol/codex-acp'
const SDK = '@anthropic-ai/claude-agent-sdk'
const LAUNCHER = '@openai/codex'
const suffix = `${process.platform}-${process.arch}`

function localPnpm11() {
  const corepack = process.env.COREPACK_HOME ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'node', 'corepack')
  const cache = join(corepack, 'v1', 'pnpm')
  let versions
  try { versions = readdirSync(cache) } catch { versions = [] }
  const cached = ['11.24.0', ...versions.filter(name => /^11\.\d+\.\d+$/.test(name))]
    .map(version => join(cache, version, 'bin', 'pnpm.mjs'))
  return [process.env.ACP_TEST_PNPM11, ...cached].find(file => file && existsSync(file))
}

function tarball(files) {
  const records = []
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text)
    const header = Buffer.alloc(512)
    header.write(`package/${name}`, 0, 100)
    header.write('0000644\0', 100)
    header.write('0000000\0', 108)
    header.write('0000000\0', 116)
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124)
    header.write('00000000000\0', 136)
    header.fill(0x20, 148, 156)
    header.write('0', 156)
    header.write('ustar\0', 257)
    header.write('00', 263)
    const sum = header.reduce((total, byte) => total + byte, 0)
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
    records.push(header, body, Buffer.alloc((512 - body.length % 512) % 512))
  }
  return gzipSync(Buffer.concat([...records, Buffer.alloc(1024)]))
}

async function mockRegistry(t) {
  const packuments = new Map()
  const tarballs = new Map()
  const requests = []
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url)
    requests.push(path)
    if (tarballs.has(path)) return res.end(tarballs.get(path))
    if (packuments.has(path)) {
      res.setHeader('Content-Type', 'application/json')
      return res.end(JSON.stringify(packuments.get(path)))
    }
    res.writeHead(404).end()
  })
  t.after(() => {
    server.closeAllConnections()
    return new Promise(done => server.close(done))
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const registry = `http://127.0.0.1:${server.address().port}`
  const publish = (name, { version = VERSION, source = 'module.exports = "launcher ready"\n', adapter = false, ...fields } = {}) => {
    const scope = adapter ? '/scoped' : '/default'
    const metaPath = `${scope}/${name}`
    const tarPath = `${metaPath}/-/${name.split('/').at(-1)}-${version}.tgz`
    const scripts = Object.fromEntries(['preinstall', 'install', 'postinstall'].map(hook => [hook, 'node lifecycle.cjs']))
    const manifest = { name, version, scripts, ...fields }
    const bytes = tarball({
      'package.json': JSON.stringify(manifest),
      [adapter ? ENTRY : 'index.js']: source,
      'lifecycle.cjs': 'require("node:fs").appendFileSync(process.env.ACP_TEST_LIFECYCLE, "ran\\n")\n',
    })
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
    const meta = packuments.get(metaPath) ?? { name, 'dist-tags': { latest: VERSION }, versions: {} }
    meta.versions[version] = { ...manifest, dist: { tarball: registry + tarPath, integrity } }
    packuments.set(metaPath, meta)
    tarballs.set(tarPath, bytes)
    return { metaPath, tarPath }
  }
  const platform = { os: [process.platform], cpu: [process.arch] }
  const claudePlatform = `${SDK}-${suffix}`
  const codexAlias = `${LAUNCHER}-${suffix}`
  const codexVersion = `${VERSION}-${suffix}`
  const optionalPackages = [publish(claudePlatform, platform), publish(LAUNCHER, { ...platform, version: codexVersion })]
  const families = [
    { adapter: CLAUDE, required: SDK, optionalDependencies: { [claudePlatform]: VERSION } },
    { adapter: CODEX, required: LAUNCHER, optionalDependencies: { [codexAlias]: `npm:${LAUNCHER}@${codexVersion}` } },
  ].map(({ adapter, required, optionalDependencies }) => ({
    adapter,
    connector: publish(adapter, { adapter: true, dependencies: { [required]: VERSION }, source: `console.log(require('${required}'))\n` }),
    launcher: publish(required, { optionalDependencies }),
  }))
  return { registry, requests, packuments, optionalPackages, families }
}

const cachedPnpm = localPnpm11()
test('DSH pnpm 11 looks up, installs and repairs both adapter dependency shapes without optional tarballs or scripts', {
  skip: cachedPnpm ? false : 'no cached pnpm 11 pnpm.mjs (set ACP_TEST_PNPM11 to a local copy)',
  timeout: 90_000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp DSH pnpm 11-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(globalThis, 'fetch', url => assert.fail(`Unexpected fallback registry request for ${url}`))
  const { registry, requests, packuments, optionalPackages, families } = await mockRegistry(t)
  const runtime = join(root, 'DSH runtime')
  const node = join(runtime, 'dependencies', 'node', 'bin', process.platform === 'win32' ? 'node.exe' : 'node')
  const pnpm = join(runtime, 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')
  mkdirSync(dirname(node), { recursive: true })
  mkdirSync(dirname(pnpm), { recursive: true })
  if (process.platform === 'win32') {
    try { linkSync(process.execPath, node) } catch { copyFileSync(process.execPath, node) }
  } else {
    symlinkSync(process.execPath, node)
  }
  const guard = join(root, 'loopback-only.mjs')
  const outside = join(root, 'outside-network')
  writeFileSync(guard, `
    import { Socket } from 'node:net'
    import { appendFileSync } from 'node:fs'
    const connect = Socket.prototype.connect
    Socket.prototype.connect = function (...args) {
      const { host } = Array.isArray(args[0]) ? args[0][0] : args[0]
      if (host !== '127.0.0.1') {
        appendFileSync(${JSON.stringify(outside)}, String(host) + '\\n')
        throw new Error('Unexpected network request for ' + host)
      }
      return connect.apply(this, args)
    }
  `)
  const home = join(root, 'home')
  const lifecycle = join(root, 'lifecycle-ran')
  const storeDir = join(root, 'empty pnpm store')
  const cacheDir = join(root, 'pnpm cache')
  mkdirSync(home)
  writeFileSync(join(home, '.npmrc'), `registry=${registry}/default/\n@agentclientprotocol:registry=${registry}/scoped/\n`)
  const env = {
    SystemRoot: process.env.SystemRoot, PATH: '', HOME: home, USERPROFILE: home,
    XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
    APPDATA: home, LOCALAPPDATA: home, DSH_PRIMARY_RUNTIME: runtime,
    NODE_OPTIONS: `--import=${pathToFileURL(guard).href}`, ACP_TEST_LIFECYCLE: lifecycle,
    PNPM_CONFIG_MINIMUM_RELEASE_AGE: '0', PNPM_CONFIG_FETCH_RETRIES: '0',
  }
  const cachedEntry = pathToFileURL(resolve(cachedPnpm)).href
  // Forward to the actual local pnpm with an isolated store and install metadata cache.
  writeFileSync(pnpm, `
    if (process.argv[2] !== '--version') {
      process.argv.push(${JSON.stringify(`--config.store-dir=${storeDir}`)})
      if (process.argv[2] === 'install') process.argv.push(${JSON.stringify(`--config.cache-dir=${cacheDir}`)})
    }
    await import(${JSON.stringify(cachedEntry)})
  `)
  const version = execFileSync(node, [pnpm, '--version'], { cwd: root, env, encoding: 'utf8' }).trim()
  assert.match(version, /^11\./)
  t.diagnostic(`Using cached pnpm ${version}`)
  writeFileSync(join(runtime, 'runtime.json'), JSON.stringify({
    desktopVersion: '0.2.2-rc.5', platform: process.platform, arch: process.arch,
    python: '3.12.0', node: process.versions.node, pnpm: version,
  }))

  for (const { adapter, connector, launcher } of families) {
    const logs = []
    const adapters = join(root, 'adapters')
    const store = new AdapterStore({ home: adapters, env, log: line => logs.push(line) })
    const folder = adapter.slice(1).replace('/', '__')
    const lockfile = join(adapters, '.locks', folder, VERSION, 'pnpm-lock.yaml')
    requests.length = 0
    assert.equal(await store.lookupLatest(adapter), VERSION)
    assert.deepEqual(requests, [connector.metaPath], 'lookup reads the configured scoped tag without resolving its dependencies')

    requests.length = 0
    const first = await store.update(adapter, ENTRY)
    function assertLaunch(installed, dir) {
      assert.equal(installed.version, VERSION)
      assert.ok(existsSync(installed.path))
      assert.deepEqual(platformPackages(dir), [])
      assert.equal(execFileSync(node, [installed.path], { cwd: dir, env, encoding: 'utf8' }).trim(), 'launcher ready')
      assert.equal(existsSync(lifecycle), false, 'no lifecycle script ran')
      assert.equal(existsSync(outside), false, 'pnpm used only the loopback registry')
      for (const optional of optionalPackages) assert.ok(!requests.includes(optional.tarPath), `no request for ${optional.tarPath}`)
    }
    assertLaunch(first, join(adapters, folder, VERSION))
    assert.ok(requests.includes(connector.tarPath))
    assert.ok(requests.includes(launcher.tarPath))
    const saved = readFileSync(lockfile, 'utf8')
    assert.doesNotMatch(saved, new RegExp(suffix))

    // A cold store forces the repair to exercise the saved tarball URLs. With no packuments
    // available, a fresh resolution could not succeed even if the installer retried.
    rmSync(storeDir, { recursive: true })
    rmSync(cacheDir, { recursive: true, force: true })
    const metadata = [...packuments]
    packuments.clear()
    requests.length = 0
    try {
      const repaired = await store.repair(adapter, ENTRY)
      assert.notEqual(repaired.path, first.path)
      assertLaunch(repaired, join(dirname(repaired.path), '..', '..', '..', '..'))
      assert.deepEqual(requests.sort(), [connector.tarPath, launcher.tarPath].sort())
      assert.equal(readFileSync(lockfile, 'utf8'), saved)
      assert.ok(!logs.some(line => line.includes('resolving afresh')))
    } finally {
      for (const [path, value] of metadata) packuments.set(path, value)
    }
  }
})
