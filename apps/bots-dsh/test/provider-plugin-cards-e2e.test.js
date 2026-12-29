import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { initProfile } from '@deepseek-ai/dsh-app-boot'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { apply } from '../index.js'
import { STORE_FILE } from '../src/host/secret-store.js'
import { migrateRenamedRows } from '../../desktop/src/dsh.js'
import { bwsReports } from '../../vault-bitwarden-secrets-dsh/test/fixtures/bws-reports.mjs'
import { completed, fakeToken, memoryKeychain } from '../../vault-dsh/test/fixtures/bws.mjs'
import { fakeContext } from './fake-ctx.js'
import { text, visit } from './fixtures/vault-settings-render.mjs'
import { cardPage } from './helpers/card-page.js'

const vault = '@automagik/vault-dsh'
const bitwarden = '@automagik/vault-bitwarden-dsh'
const bws = '@automagik/vault-bitwarden-secrets-dsh'
const onePassword = '@automagik/vault-onepassword-dsh'
const onePasswordService = 'onepassword-service'
const names = [vault, bitwarden, bws]
const members = [
  { pkg: vault, row: 'vault-dsh', title: 'Vault' },
  { pkg: bitwarden, row: 'vault-bitwarden-dsh', title: 'Bitwarden' },
  { pkg: bws, row: 'vault-bitwarden-secrets-dsh', title: 'Bitwarden Secrets Manager' },
]
// The installed entries this build loads, each by its exact path under the profile's node_modules.
const providerEntries = { bitwarden: [bitwarden, 'src', 'provider.js'], 'bitwarden-secrets': [bws, 'src', 'provider.js'] }
const scratchEntry = [vault, 'src', 'scratch.js']
const installedUrl = (profile, parts) => pathToFileURL(join(profile, 'node_modules', ...parts)).href
const apps = resolve(import.meta.dirname, '../..')
const manifestOf = file => JSON.parse(readFileSync(file, 'utf8'))
const json = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
const harness = process.env.DSH_HARNESS ?? resolve(import.meta.dirname, '../dev/harness')
const fixtureHook = Symbol.for('automagik.test.vault-provider-io')

async function until(check, message) {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail(message)
}

async function setup(t, { live = true, loginScenario = 'code', install = names, nodeLinker = 'hoisted' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'provider-cards-'))
  const profileName = 'provider-cards'
  const home = join(root, 'dsh')
  const profile = join(home, 'profiles', profileName)
  const packageFile = join(profile, 'package.json')
  const appHome = join(root, 'app')
  const packages = join(profile, 'node_modules')
  const previous = { DSH_HOME: process.env.DSH_HOME, AUTOMAGIK_HOME: process.env.AUTOMAGIK_HOME }
  Object.assign(process.env, { DSH_HOME: home, AUTOMAGIK_HOME: appHome })
  let ctx, hook
  t.after(async () => {
    await ctx?.fiber.dispose()
    hook?.deregister()
    delete globalThis[fixtureHook]
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  const desktop = manifestOf(join(apps, 'desktop/profile/package.json'))
  initProfile(profile, [])
  if (nodeLinker === 'isolated') {
    const workspace = join(profile, 'pnpm-workspace.yaml')
    const config = readFileSync(workspace, 'utf8')
    assert.match(config, /^nodeLinker: hoisted$/m)
    writeFileSync(workspace, config.replace(/^nodeLinker: hoisted$/m, 'nodeLinker: isolated'))
  }
  const initial = manifestOf(packageFile)
  const archives = new Map()
  const vendor = join(profile, 'vendor')
  mkdirSync(vendor)
  const offline = { ...process.env, CI: '1', npm_config_offline: 'true', COREPACK_ENABLE_NETWORK: '0' }
  const pnpmEnvironment = { ...offline, npm_config_store_dir: join(root, 'pnpm-store') }
  assert.equal(existsSync(pnpmEnvironment.npm_config_store_dir), false)
  const pack = pkg => {
    if (!archives.has(pkg)) {
      const cwd = join(apps, basename(pkg))
      const archive = join(vendor, basename(pkg) + '.tgz')
      assert.equal(manifestOf(join(cwd, 'package.json')).name, pkg)
      if (pkg === onePassword) {
        // The test stage and CI prepare this folder with bun install --frozen-lockfile.
        const file = execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', vendor], {
          cwd, env: offline, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
        }).trim()
        archives.set(pkg, join(vendor, file))
        return archives.get(pkg)
      }
      execFileSync('bun', ['pm', 'pack', '--ignore-scripts', '--filename', archive, '--quiet'], {
        cwd, env: offline, timeout: 30000, stdio: 'pipe',
      })
      archives.set(pkg, archive)
    }
    return archives.get(pkg)
  }
  json(packageFile, {
    ...initial,
    dependencies: Object.fromEntries(install.filter(name => Object.hasOwn(desktop.dependencies, name))
      .map(name => [name, 'file:vendor/' + basename(pack(name))])),
    dsh: { profile: { bundles: desktop.dsh.profile.bundles.filter(name => install.includes(name)) } },
  })
  const dshBin = join(harness, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
  execFileSync(process.execPath, [dshBin, 'plugin', '--profile', profileName, 'install', '--prod', '--ignore-scripts'],
    { cwd: profile, env: pnpmEnvironment, encoding: 'utf8', timeout: 30000 })
  const lock = readFileSync(join(profile, 'pnpm-lock.yaml'), 'utf8')
  for (const [pkg, archive] of archives) {
    assert.equal(manifestOf(join(packages, pkg, 'package.json')).name, pkg)
    assert.ok(lock.includes('file:vendor/' + basename(archive)))
    const installed = realpathSync(join(packages, pkg))
    if (nodeLinker === 'hoisted') assert.equal(installed, join(packages, pkg))
    else assert.ok(installed.startsWith(join(packages, '.pnpm') + sep), installed)
  }
  const vaultManifest = join(vault, 'package.json')
  if (nodeLinker === 'hoisted') {
    assert.deepEqual(readdirSync(packages, { recursive: true }).filter(file => file.endsWith(vaultManifest)),
      install.includes(vault) ? [vaultManifest] : [])
  }
  writeFileSync(join(profile, 'cordis.patch.yml'), `- insert:
    - id: timer
      name: '@deepseek-ai/cordis-plugin-timer'
${live ? `    - id: hmr
      name: '@deepseek-ai/dsh-hmr'
      config: {root: []}
` : ''}    - id: plugin-manager
      name: '@deepseek-ai/dsh-plugin-manager'
      config: {registry: 'https://registry.fixture.invalid/', fallbackRegistries: [], idleTimeoutMs: 3000, lockWaitMs: 3000}
`)
  const requests = []
  const downloads = []
  const packageLog = join(root, 'package-operations.jsonl')
  const driver = join(root, 'offline-pnpm.cjs')
  writeFileSync(driver, [
    "const { spawnSync } = require('node:child_process')",
    "const { appendFileSync } = require('node:fs')",
    "const args = process.argv.slice(2)",
    "if (!['add', 'remove'].includes(args[0])) process.exit(77)",
    "if (args[0] === 'add' && !args[1]?.startsWith('file:')) process.exit(77)",
    "appendFileSync(" + JSON.stringify(packageLog) + ", JSON.stringify(args.slice(0, 2)) + '\\n')",
    "const child = spawnSync('pnpm', args, { stdio: 'inherit' })",
    "process.exit(child.status ?? 1)",
  ].join('\n'))
  const providerLoads = []
  const onePasswordLoads = []
  const scratchLoads = []
  const cliCalls = []
  const serverConfigs = []
  let checkInstall = async () => undefined
  let holding
  const userId = randomUUID()
  const password = randomBytes(16).toString('hex')
  const sessionToken = randomBytes(32).toString('base64')
  const items = [
    { id: randomUUID(), name: 'Copied Key', value: randomBytes(24).toString('hex') },
    { id: randomUUID(), name: 'Copied Key', value: randomBytes(24).toString('hex') },
    { id: randomUUID(), name: '!!!', value: randomBytes(24).toString('hex') },
  ]
  const bwItem = ({ id, name, value }) => ({ id, name, type: 1, login: { password: value } })
  const bwResponse = data => completed(0, JSON.stringify({ success: true, data }))
  const organizationId = randomUUID()
  const bwsProjects = ['Beta', 'Gamma', 'Alpha'].map(name => ({ id: randomUUID(), name, organizationId }))
  const projectKeys = { Alpha: ['copied-key', '!!!'], Beta: ['beta key'], Gamma: Array.from({ length: 201 }, (_, n) => 'k-' + n) }
  const bwsKeys = bwsProjects.flatMap(project => projectKeys[project.name].map(key => ({
    id: randomUUID(), organizationId, projectId: project.id, key, value: randomBytes(24).toString('hex'),
  })))
  const keychain = memoryKeychain()
  keychain.present = async id => ({ ok: true, present: keychain.entries.has(id) })
  const supplied = {
    keychain,
    async ensure(id) {
      requests.push(id)
      const failure = await checkInstall(id)
      if (failure !== undefined) return failure
      const dir = join(appHome, id)
      const receipt = join(dir, '.installed')
      mkdirSync(dir, { recursive: true })
      if (!existsSync(receipt)) {
        downloads.push(id)
        writeFileSync(receipt, 'fixture receipt\n')
        writeFileSync(join(dir, id), 'fixture CLI entry\n')
      }
      return { ok: true, launch: { file: join(dir, id), prefix: [] } }
    },
    async sweep() {},
    start(args, { password: suppliedPassword, dataDir, signal }) {
      cliCalls.push(args[0])
      assert.equal(suppliedPassword === password, true)
      assert.deepEqual(args, ['login', 'fixture@example.invalid', '--passwordenv', 'BW_PASSWORD'])
      const file = join(dataDir, 'data.json')
      const result = Promise.withResolvers()
      const kill = () => result.resolve({ failure: 'cancelled' })
      signal.addEventListener('abort', kill, { once: true })
      let listener
      let choosing = loginScenario === 'methods'
      const codePrompt = '? Two-step login code: '
      return {
        done: result.promise.finally(() => signal.removeEventListener('abort', kill)), kill,
        onStderr(receive) {
          listener = receive
          if (choosing) receive('? Two-step login method: (Use arrow keys)\n❯ Authenticator App\n  Email\n  ──────────────\n  Cancel')
          else if (loginScenario === 'device') receive('? New device verification required. Enter OTP sent to login email: ')
          else receive(codePrompt)
        },
        write(line) {
          if (choosing) {
            assert.equal(line, '2')
            choosing = false
            listener('\x1b[2K? Two-step login method: Email\n' + codePrompt)
          } else {
            assert.equal(line, '123456')
            if (loginScenario === 'wrong-code') {
              result.resolve(completed(1, JSON.stringify({ success: false, message: 'Two-step token is invalid. Try again.' })))
            } else {
              const { serverUrl = null } = existsSync(file) ? manifestOf(file) : {}
              writeFileSync(file, JSON.stringify({ userId, serverUrl }), { mode: 0o600 })
              result.resolve(bwResponse({ raw: sessionToken }))
            }
          }
          return true
        },
      }
    },
    async run(args, options) {
      cliCalls.push(args[0])
      if (options.dataDir === undefined) {
        if (args[0] === '--version') return completed(0, 'bws 2.1.0\n')
        if (args[0] === 'project') return completed(0, JSON.stringify(bwsProjects))
        if (args[0] === 'secret' && args[1] === 'list') {
          return completed(0, JSON.stringify(bwsKeys.filter(key => key.projectId === args[2])))
        }
        if (args[0] === 'secret' && args[1] === 'get') {
          const key = bwsKeys.find(key => key.id === args[2])
          if (key === undefined) return completed(1, '', bwsReports.notFound)
          const { id, organizationId, value } = key
          return completed(0, JSON.stringify({ id, organizationId, value }))
        }
        return completed(0, 'bws 2.1.0')
      }
      const file = join(options.dataDir, 'data.json')
      if (args[0] === '--version' && holding !== undefined) {
        const { folder, gate } = holding
        holding = undefined
        folder.resolve(options.dataDir)
        await gate.promise
      }
      if (args[0] === '--version') return completed(0, '2026.10.1')
      // The base checkout opens its old password-and-code form on this refusal.
      if (args[0] === 'login') return completed(1, '', 'Code is required.')
      if (args[0] === 'config') {
        serverConfigs.push(args)
        writeFileSync(file, JSON.stringify({ serverUrl: args[2] }), { mode: 0o600 })
        return completed(0, 'Saved setting `config`.')
      }
      if (args[0] === 'unlock') return completed(0, sessionToken)
      if (args[0] === 'status') return bwResponse({ template: {
        status: existsSync(file) ? options.session ? 'unlocked' : 'locked' : 'unauthenticated', userId,
        serverUrl: existsSync(file) ? manifestOf(file).serverUrl : null,
      } })
      if (args[0] === 'sync') return bwResponse({ object: 'message', title: 'Syncing complete.' })
      if (args[0] === 'list') return bwResponse({ object: 'list', data: items.map(bwItem) })
      if (args[0] === 'get') {
        const item = items.find(item => item.id === args[2])
        return item === undefined ? completed(1) : bwResponse(bwItem(item))
      }
      return completed()
    },
  }
  globalThis[fixtureHook] = supplied
  const packagesUrl = pathToFileURL(packages).href + '/'
  const vaultDir = join(packages, vault)
  const coreEntry = existsSync(vaultDir)
    ? pathToFileURL(join(realpathSync(vaultDir), 'index.js')).href
    : installedUrl(profile, [vault, 'index.js'])
  const onePasswordEntry = archives.has(onePassword)
    ? pathToFileURL(join(realpathSync(join(packages, onePassword)), 'src', 'provider.js')).href
    : undefined
  const providerUrls = Object.values(providerEntries).map(parts => installedUrl(profile, parts))
  // Before the hook: with a load hook on, Node 24.9.0 fails an import whose CommonJS file requires an ES
  // module ("module is not linked"), and lru-cache is one here, under the plugin manager, since 11.6.1.
  await import('@deepseek-ai/dsh-plugin-manager')
  hook = registerHooks({
    load(url, context, next) {
      const result = next(url, context)
      if (url === onePasswordEntry) onePasswordLoads.push(url)
      if (url.startsWith(packagesUrl) && url.split(/[?#]/, 1)[0].endsWith('/src/scratch.js')) scratchLoads.push(url)
      if (url !== coreEntry && !providerUrls.includes(url)) return result
      if (providerUrls.includes(url)) providerLoads.push(url)
      // Pass the same optional I/O parameters used by provider-plugins-e2e.
      // Loader, carriers, provider registration and Vault stay the shipped code.
      const source = Buffer.from(result.source).toString('utf8')
      const changed = source.replace('} = {}) {', "} = globalThis[Symbol.for('automagik.test.vault-provider-io')]) {")
      assert.notEqual(changed, source, 'the test must bind the declared provider I/O parameters')
      return { ...result, source: changed }
    },
  })
  const { runProfile } = await import(pathToFileURL(join(harness, 'node_modules/@deepseek-ai/dsh/lib/profile-boot.js')))
  let manager
  async function boot() {
    ;({ ctx } = await runProfile({
      profile: profileName,
      packageManager: { command: process.execPath, args: [driver], env: pnpmEnvironment },
      environment: createLaunchEnvironmentSnapshot([]), patchFiles: [], args: [],
    }))
    manager = ctx.get('pluginManager')

  }
  await boot()
  return {
    root, profile, appHome, requests, downloads, providerLoads, onePasswordLoads, scratchLoads, cliCalls, serverConfigs, password, items, bwsKeys,
    packageCalls: () => existsSync(packageLog) ? readFileSync(packageLog, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [],
    selection: () => manifestOf(packageFile).dsh.profile.bundles,
    service: () => ctx.get('secretSources'),
    rows: () => [...ctx.loader.entries()].map(entry => entry.options.id),
    entry: id => [...ctx.loader.entries()].find(entry => entry.options.id === id),
    bindVault: attach => ctx.inject(['secretSources'], attach),
    interceptCli: check => { checkInstall = check },
    holdNextBitwardenVersionProbe() {
      const hold = { folder: Promise.withResolvers(), gate: Promise.withResolvers() }
      holding = hold
      return { folder: hold.folder.promise, release: () => hold.gate.resolve() }
    },
    rawSet: (pkg, on) => manager.setBundleEnabled(pkg, on),
    bundles: () => manager.listBundles(),
    async set(pkg, on) {
      const answer = await manager.setBundleEnabled(pkg, on)
      assert.equal(answer.application, 'applied', JSON.stringify(answer))
    },
    async uninstall(pkg) {
      const result = await manager.removeBundle(pkg)
      assert.equal(result.packageResult?.exitCode, 0, JSON.stringify(result))
      assert.equal(existsSync(join(packages, pkg)), false)
      assert.equal(Object.hasOwn(manifestOf(packageFile).dependencies, pkg), false)
    },
    async typedInstall(pkg) {
      const result = await manager.installBundle('file:' + pack(pkg))
      assert.equal(result.bundle, pkg, JSON.stringify(result))
      assert.equal(result.application, 'applied', JSON.stringify(result))
    },
    async restart(between) { await ctx.fiber.dispose(); await between?.(); await boot() },
    receipt: id => statSync(join(appHome, id, '.installed')).mtimeMs,
  }
}

const provides = (h, name) => h.service()?.providers.includes(name) === true

async function storedCopy(t, h, { reuse = false } = {}) {
  const home = join(h.root, 'team')
  const bot = 'fixture-bot'
  if (!reuse) {
    mkdirSync(home)
    json(join(home, 'state.json'), { version: 1, mainBotIds: [bot], rooms: {}, exchanges: [], questions: {},
      bots: { [bot]: { id: bot, name: 'Fixture', sessionId: bot, role: 'Coordinator', createdAt: 1 } } })
  }
  const name = 'COPIED_KEY'
  const value = h.items[0].value
  const ctx = fakeContext()
  ctx.registry = new Map()
  ctx.inject = (keys, attach) => {
    if (Array.isArray(keys) && keys.length === 1 && keys[0] === 'secretSources') {
      h.bindVault(sub => attach({ secretSources: sub.get('secretSources'), effect: sub.effect.bind(sub) }))
    }
  }
  let route
  ctx.connection.fetch.register = entry => { route = entry; return () => {} }
  apply(ctx, { home, github: false, diagnosticsFile: false })
  const rt = ctx.get('omniTeam')
  await rt.load()
  await rt.loadSecrets()
  await until(() => rt.secretSourcesPresent(), 'the Bots host did not see the Loader Vault service')
  assert.equal(rt.readOnly(), undefined)
  const window = randomBytes(32).toString('hex')
  const env = { AUTOMAGIK_APP_BROWSER: '1', AUTOMAGIK_WINDOW_DIGEST: createHash('sha256').update(window).digest('hex') }
  const previous = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]))
  Object.assign(process.env, env)
  const send = process.send
  process.send = () => true
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await ctx.dispose()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (send === undefined) delete process.send
    else process.send = send
  }
  t.after(close)
  const failures = []
  const responses = []
  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/omni-ui', {
      method: 'POST', headers: { 'x-automagik-window': window }, body: JSON.stringify({ endpoint, payload }),
    }))
    const result = await response.json()
    responses.push(JSON.stringify(result.value))
    if (result.ok !== true) {
      failures.push([endpoint, result.error?.code, result.error?.reason, result.error?.message])
      throw Object.assign(new Error(result.error?.message), result.error)
    }
    return result.value
  }
  const page = cardPage({ call, async beforeRender(roster) {
    if (provides(h, 'bitwarden')) {
      assert.ok(roster.secretSources.providers.includes('bitwarden'), 'the provider is in the Settings roster')
      const status = await call('vault-status', { provider: 'bitwarden' })
      assert.notEqual(status.state, 'unavailable', status.reason ?? 'Bitwarden status is unavailable')
    }
  } })
  let bytes
  return { rt, name, value, page, call, close, failures, responses, bitwardenStatus: () => call('vault-status', { provider: 'bitwarden' }),
    remember: () => { bytes = readFileSync(join(home, STORE_FILE)) },
    intact: () => bytes?.equals(readFileSync(join(home, STORE_FILE))) ?? false }

}

for (const nodeLinker of ['hoisted', 'isolated']) test(`the packed 1Password provider installs offline and verifies its SDK with the ${nodeLinker} linker`, async t => {
  const h = await setup(t, { install: [vault, onePassword], nodeLinker })
  const providerDir = join(h.profile, 'node_modules', onePassword)
  const pin = join(apps, 'vault-onepassword-dsh/scripts/sdk-pin.mjs')
  execFileSync(process.execPath, [pin, '--check-tree', providerDir])
  const card = (await h.bundles()).find(row => row.name === onePassword)
  assert.equal(card?.installed, true)
  assert.equal(card.enabled, false)
  assert.equal(h.rows().includes('vault-onepassword-dsh'), false)
  await h.set(onePassword, true)
  assert.equal(h.service(), undefined)
  assert.deepEqual(h.onePasswordLoads, [])
  await h.set(vault, true)
  await until(() => provides(h, onePasswordService), '1Password did not register when Vault became available')
  assert.deepEqual(await h.service().status({ provider: onePasswordService }), { state: 'locked' })

  // A NUL in the entry also prevents real SDK execution if the pin check ever regresses.
  const sdk = '@1password/sdk'
  const entry = createRequire(join(providerDir, 'package.json')).resolve(sdk)
  const bytes = readFileSync(entry)
  assert.notEqual(bytes[0], 0)
  bytes[0] = 0
  writeFileSync(entry, bytes)
  const worker = new Worker(join(providerDir, 'src', 'worker.js'), {
    env: {}, execArgv: [], stdout: true, stderr: true, workerData: { sdk },
  })
  worker.stdout.resume()
  worker.stderr.setEncoding('utf8')
  let stderr = ''
  worker.stderr.on('data', chunk => { stderr += chunk })
  const drained = once(worker.stderr, 'end')
  try {
    const reply = once(worker, 'message')
    worker.postMessage({ id: 1, op: 'open', token: ['ops', 'synthetic', 'offline'].join('_') })
    assert.deepEqual((await reply)[0], { id: 1, ok: false, code: 'unavailable' })
  } finally {
    await worker.terminate()
    await drained
  }
  assert.equal(stderr.trim(), 'unavailable')
})

test('desktop and server ship the baseline vault packages installed and OFF without starting provider I/O', async t => {
  for (const path of ['desktop/profile/package.json', '../server/profile/package.json']) {
    const manifest = manifestOf(join(apps, path))
    for (const name of names) {
      assert.ok(Object.hasOwn(manifest.dependencies, name), path + ' must ship ' + name)
      assert.equal(manifest.dsh.profile.bundles.includes(name), false, path + ' must ship ' + name + ' OFF')
    }
  }
  const h = await setup(t, { live: false })
  const cards = (await h.bundles()).filter(row => names.includes(row.name))
  assert.deepEqual(new Set(cards.map(({ name }) => name)), new Set(names))
  for (const { pkg, row, title } of members) {
    const info = cards.find(item => item.name === pkg)
    assert.equal(info.installed, true)
    assert.equal(info.enabled, false)
    assert.equal(h.rows().includes(row), false)
    for (const locale of ['en', 'pt']) {
      assert.equal(manifestOf(join(h.profile, 'node_modules', pkg, 'locale', locale + '.json')).meta.title, title)
    }
  }
  assert.equal(h.service(), undefined)
  assert.deepEqual(h.requests, [])
  assert.deepEqual(h.cliCalls, [])
  assert.deepEqual(h.packageCalls(), [])
})

test('providers installed without Vault stay inert until Vault is installed', async t => {
  const h = await setup(t, { install: [bitwarden, bws] })
  await h.set(bitwarden, true)
  await h.set(bws, true)
  assert.ok(h.rows().includes('vault-bitwarden-dsh'))
  assert.ok(h.rows().includes('vault-bitwarden-secrets-dsh'))
  assert.equal(h.service(), undefined)
  assert.deepEqual(h.providerLoads, [])
  assert.deepEqual(h.requests, [])

  await h.typedInstall(vault)
  if (!h.selection().includes(vault)) await h.set(vault, true)
  await until(() => provides(h, 'bitwarden') && provides(h, 'bitwarden-secrets'), 'waiting providers did not apply when Vault was installed')
  assert.deepEqual(new Set(h.providerLoads), new Set(Object.values(providerEntries).map(parts => installedUrl(h.profile, parts))))
})

test('outside-page install stays inert, providers apply when Vault returns and copies survive manager OFF', async t => {
  const h = await setup(t)
  await h.uninstall(bitwarden)
  await h.typedInstall(bitwarden)
  assert.ok(h.selection().includes(bitwarden))
  assert.ok(h.rows().includes('vault-bitwarden-dsh'))
  assert.equal(h.service(), undefined)
  assert.deepEqual(h.requests, [])
  assert.deepEqual(h.providerLoads, [])
  await h.set(vault, true)
  await until(() => provides(h, 'bitwarden'), 'the existing typed selection should apply without another switch')
  await h.set(bws, true)
  await until(() => provides(h, 'bitwarden-secrets'), 'Secrets Manager did not apply')
  assert.deepEqual(h.downloads, ['bw', 'bws'])
  for (const parts of Object.values(providerEntries)) {
    assert.ok(h.providerLoads.includes(installedUrl(h.profile, parts)))
  }
  assert.deepEqual(h.scratchLoads, [installedUrl(h.profile, scratchEntry)])
  const copied = await storedCopy(t, h)
  const page = await copied.page()
  const personal = page.find(node => node.props.className === 'bt-sx-choice'
    && node.props.children[1]?.props.children[0] === 'Bitwarden')
  await page.openProvider(text(personal))
  await until(() => page.button('Connect') !== undefined, 'Settings did not offer Bitwarden Connect')
  page.button('Connect').props.onClick()
  await page.ready()
  assert.ok(page.input('Email'))
  assert.ok(page.input('Bitwarden master password'))
  const region = page.input('Region')
  assert.equal(page.input('Bitwarden verification code'), undefined)
  const submit = async () => {
    await page.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
    await page.ready()
  }
  page.input('Email').props.ref.current.value = 'fixture@example.invalid'
  page.input('Bitwarden master password').props.ref.current.value = h.password
  await submit()
  assert.ok(page.input('Bitwarden verification code'), JSON.stringify({ failures: copied.failures, cli: h.cliCalls }))
  assert.equal(page.input('Bitwarden master password'), undefined)
  assert.ok(region)
  assert.match(text(page.render()), /Enter the Bitwarden verification code\./)
  page.input('Bitwarden verification code').props.ref.current.value = '123456'
  await submit()
  await until(() => page.input('Search the vault') !== undefined, 'the successful connection did not open the picker')
  const keyNames = () => visit(page.render(), node => node.props['aria-label'] === 'Key name')
  for (const [index, item] of h.items.entries()) {
    if (index > 0) page.button('Select another item').props.onClick()
    await page.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
    page.fill('Vault item', item.id)
    assert.equal(keyNames().at(-1).props.value, index < 2 ? 'COPIED_KEY' : 'BITWARDEN_ITEM_1')
    await page.button('Select item').props.onClick()
  }
  assert.equal(page.button('Import selected items').props.disabled, true)
  keyNames()[1].props.onChange({ target: { value: 'RENAMED_KEY' } })
  assert.equal(page.button('Import selected items').props.disabled, false)
  await page.button('Import selected items').props.onClick()
  assert.equal(copied.rt.secretValue(copied.name) === copied.value, true)
  assert.equal(copied.rt.secretValue('RENAMED_KEY') === h.items[1].value, true)
  assert.equal(copied.rt.secretValue('BITWARDEN_ITEM_1') === h.items[2].value, true)
  copied.remember()
  const receipt = h.receipt('bw')
  await h.set(bitwarden, false)
  await until(() => !provides(h, 'bitwarden'), 'the managed provider did not retire')
  assert.equal(copied.rt.secretValue(copied.name), undefined)
  assert.ok(copied.intact())
  const remaining = await copied.page()
  assert.equal(remaining.find(node => node.props.className === 'bt-sx-choice' && node.props.children[1]?.props.children[0] === 'Bitwarden'), undefined)
  await remaining.openProvider('Bitwarden Secrets Manager')
  assert.ok(remaining.button('Connect'))
  assert.equal(provides(h, 'bitwarden-secrets'), true)
  await h.set(bitwarden, true)
  await until(() => provides(h, 'bitwarden'), 'the managed provider did not reapply')
  assert.equal(h.receipt('bw'), receipt)
  assert.deepEqual(h.downloads, ['bw', 'bws'])
  assert.equal(copied.rt.secretValue(copied.name) === copied.value, true)

  await h.set(vault, false)
  await until(() => h.service() === undefined, 'Vault service still active')
  assert.ok(h.selection().includes(bitwarden))
  assert.ok(h.selection().includes(bws))
  assert.equal(copied.rt.secretValue(copied.name), undefined)
  assert.ok(copied.intact())
  await h.set(vault, true)
  await until(() => provides(h, 'bitwarden') && provides(h, 'bitwarden-secrets'), 'waiting providers did not return')
  await until(() => copied.rt.secretValue(copied.name) === copied.value, 'the kept copy did not become usable')

  await h.set(bitwarden, false)
  await h.restart()
  await until(() => provides(h, 'bitwarden-secrets'), 'the selected provider did not restore on boot')
  assert.equal(provides(h, 'bitwarden'), false)
  assert.deepEqual(h.downloads, ['bw', 'bws'])

  await h.uninstall(bws)
  await until(() => !provides(h, 'bitwarden-secrets'), 'uninstall retained the provider registration')
  await h.typedInstall(bws)
  await until(() => provides(h, 'bitwarden-secrets'), 'reinstall did not apply with Vault live')
  await h.uninstall(vault)
  await until(() => h.service() === undefined, 'uninstall retained Vault')
  assert.ok(h.selection().includes(bws), 'dependent carrier selection survives Vault removal')
  assert.deepEqual(h.packageCalls().map(([action]) => action), ['remove', 'add', 'remove', 'add', 'remove'])
  assert.deepEqual(h.downloads, ['bw', 'bws'])
})

test('shipped Bitwarden Settings imports after email, new-device and EU login and recovers from a wrong code', async t => {
  const hints = {
    methods: 'Bitwarden sent a code to your email. Enter it here.',
    device: 'Bitwarden sent a code to your email to confirm this new device. Enter it here.',
    eu: 'Enter the Bitwarden verification code.',
    'wrong-code': 'Enter the Bitwarden verification code.',
  }
  for (const [loginScenario, hint] of Object.entries(hints)) await t.test(loginScenario, async t => {
    const h = await setup(t, { loginScenario })
    await h.set(vault, true)
    await h.set(bitwarden, true)
    await until(() => provides(h, 'bitwarden'), 'Bitwarden did not register')
    const copied = await storedCopy(t, h)
    const page = await copied.page()
    const submit = async () => {
      await page.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
      await page.ready()
    }
    await page.openProvider('Bitwarden')
    await until(() => page.button('Connect') !== undefined, 'Settings did not offer Bitwarden Connect')
    page.button('Connect').props.onClick()
    await page.ready()
    const email = 'fixture@example.invalid'
    page.input('Email').props.ref.current.value = email
    page.input('Bitwarden master password').props.ref.current.value = h.password
    if (loginScenario === 'eu') page.fill('Region', 'eu')
    await submit()
    if (loginScenario === 'methods') {
      assert.ok(text(page.render()).includes('Choose how to get the Bitwarden code.'))
      const offer = page.input('Verification method')
      assert.deepEqual(Array.from(visit(offer, node => node.type === 'option'), text), ['Authenticator app', 'Email'])
      assert.equal(page.input('Bitwarden verification code'), undefined)
      assert.ok(page.button('Continue'))
      offer.props.ref.current.value = '1'
      await submit()
    }
    assert.ok(text(page.render()).includes(hint), JSON.stringify(copied.failures))
    assert.equal(page.input('Bitwarden master password'), undefined)
    page.input('Bitwarden verification code').props.ref.current.value = '123456'
    await submit()
    if (loginScenario === 'wrong-code') {
      assert.equal(copied.failures.at(-1)?.[3], 'Bitwarden did not accept the code. Connect again to try another code.')
      assert.equal(page.input('Email').props.defaultValue, email)
      assert.equal(page.input('Bitwarden master password').props.ref.current.value, '')
      assert.equal(page.input('Bitwarden verification code'), undefined)
      assert.equal(h.service().connectionOf('bitwarden'), undefined)
      assert.equal((await copied.bitwardenStatus()).connected, false)
      assert.equal(copied.rt.secretValue(copied.name), undefined)
      return
    }
    if (loginScenario === 'eu') {
      assert.deepEqual(h.serverConfigs, [['config', 'server', 'https://vault.bitwarden.eu']])
      assert.match(h.service().connectionOf('bitwarden').identity, /^bw:https:\/\/vault\.bitwarden\.eu#/)
    }
    assert.ok(!h.cliCalls.includes('lock'), JSON.stringify(h.cliCalls))
    await until(() => page.input('Search the vault') !== undefined, 'the successful connection did not open the picker')
    await submit()
    page.fill('Vault item', h.items[0].id)
    await page.button('Select item').props.onClick()
    await page.button('Import selected items').props.onClick()
    assert.equal(copied.rt.secretValue(copied.name) === copied.value, true)
  })
})

test("shipped Secrets Manager Settings lists every project's keys, and an imported key leaves the list until its copy is removed", async t => {
  const h = await setup(t)
  await h.set(vault, true)
  await h.set(bws, true)
  await until(() => provides(h, 'bitwarden-secrets'), 'Secrets Manager did not apply')
  const copied = await storedCopy(t, h)
  let page = await copied.page()
  const entry = 'Import from Bitwarden Secrets Manager'
  const switches = () => visit(page.render(), node => node.props.role === 'switch')
  const toggle = name => switches().find(node => node.props['aria-label'] === name)
  const description = name => visit(page.find(node => node.props.role === 'group' && node.props['aria-label'] === name),
    node => node.props['aria-label'] === 'What it is for')[0]
  const rename = (from, to) => {
    page.input('Rename ' + from).props.onClick()
    page.fill('Key name', to)
    assert.equal(page.input('Key name').props.value, to.toUpperCase())
    page.input('Key name').props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: false }, preventDefault() {} })
  }
  const writeDescription = (name, purpose) => {
    description(name).props.onChange({ target: { value: purpose } })
  }
  const saved = async name => (await copied.call('state')).secrets.find(secret => secret.name === name)
  const sources = async () => (await copied.call('state')).secretSources.store.sources
  const order = () => visit(page.render(), node => node.props.role === 'heading'
    || node.props.role === 'status' && text(node) === 'No items').map(text)

  await page.openProvider('Bitwarden Secrets Manager')
  page.button('Connect').props.onClick()
  page.input('Bitwarden Secrets Manager access token').props.ref.current.value = fakeToken()
  await page.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  await until(() => switches().length === 203, 'Settings did not list the Secrets Manager keys')
  assert.deepEqual(visit(page.render(), node => node.props.role === 'heading').map(text), ['Alpha', 'Beta', 'Gamma'])
  const fallback = 'BITWARDEN_SECRETS_ITEM_1'
  assert.ok(toggle('COPIED_KEY') && toggle(fallback) && toggle('BETA_KEY'))
  assert.equal(switches().filter(node => /^K_\d+$/.test(node.props['aria-label'])).length, 200)
  assert.ok(switches().every(node => node.props['aria-checked'] === false))
  assert.match(text(page.render()), /and 1 more/)

  rename('BETA_KEY', 'renamed')
  await writeDescription('RENAMED', 'Fixture purpose')
  await toggle('RENAMED').props.onClick()
  await until(() => toggle('RENAMED') === undefined && switches().length === 202, 'the imported key did not leave the import list')
  assert.equal(copied.rt.secretValue('RENAMED'), h.bwsKeys.find(key => key.key === 'beta key').value)
  const first = await saved('RENAMED')
  assert.equal(first.purpose, 'Fixture purpose')
  assert.ok(first.importedFrom)
  assert.ok(page.find(node => node.type === 'code' && text(node) === 'RENAMED'), 'the copy is in the Secrets list')

  page = await copied.page()
  await page.openProvider('Bitwarden Secrets Manager')
  page.button(entry).props.onClick()
  await until(() => switches().length === 202, 'the listing did not hide the copied key')
  assert.deepEqual(order(), ['Alpha', 'Beta', 'No items', 'Gamma'])
  assert.equal(toggle('RENAMED'), undefined)
  assert.equal(toggle('BETA_KEY'), undefined)
  page.find(node => node.type === 'button' && node.props['aria-expanded'] !== undefined && text(node).includes('RENAMED')).props.onClick()
  page.button('Delete').props.onClick()
  await page.button('Delete').props.onClick()
  await page.openProvider('Bitwarden Secrets Manager')
  page.button(entry).props.onClick()
  await until(() => toggle('BETA_KEY')?.props['aria-checked'] === false, 'the key did not come back after its copy was removed')
  assert.equal(copied.rt.secretValue('RENAMED'), undefined)
  assert.equal(switches().length, 203)
  assert.deepEqual(order(), ['Alpha', 'Beta', 'Gamma'])

  await toggle('COPIED_KEY').props.onClick()
  await toggle(fallback).props.onClick()
  await until(() => toggle('COPIED_KEY') === undefined && toggle(fallback) === undefined, 'the imported keys did not leave the list')
  assert.equal(copied.rt.secretValue('COPIED_KEY'), h.bwsKeys.find(key => key.key === 'copied-key').value)
  assert.equal((await sources()).find(source => source.provider === 'bitwarden-secrets').count, 2)

  const state = await copied.call('state')
  const { teamTag, storeId, storeRev } = state.secretSources.store
  await copied.call('secret-set', { store: { teamTag, storeId, storeRev }, name: 'TAKEN', value: randomBytes(24).toString('hex') })
  page = await copied.page()
  await page.openProvider('Bitwarden Secrets Manager')
  page.button(entry).props.onClick()
  await until(() => toggle('BETA_KEY') !== undefined, 'Settings did not reload the key after saving a typed secret')
  copied.remember()
  rename('BETA_KEY', 'taken')
  await toggle('TAKEN').props.onClick()
  assert.match(text(page.find(node => node.props.role === 'alert')), /Choose a name that is not already saved\./)
  assert.ok(copied.intact())

  // A copy whose name begins with DSH_SECRET_ is edited and deleted under its own name, never as the typed TAKEN.
  const typed = copied.rt.secretValue('TAKEN')
  rename('TAKEN', 'dsh_secret_taken')
  await toggle('DSH_SECRET_TAKEN').props.onClick()
  await until(() => toggle('DSH_SECRET_TAKEN') === undefined, 'the prefixed copy did not leave the list')
  page.button('Hide').props.onClick()
  page.find(node => node.type === 'button' && node.props['aria-expanded'] !== undefined && text(node).includes('DSH_SECRET_TAKEN')).props.onClick()
  const open = () => page.find(node => node.props['data-open'] === '')
  const buttonInOpen = label => visit(open(), node => node.type === 'button' && text(node) === label)[0]
  visit(open(), node => node.props['aria-label'] === 'What it is for')[0].props.onChange({ target: { value: 'Prefixed purpose' } })
  await buttonInOpen('Save').props.onClick()
  assert.equal((await saved('DSH_SECRET_TAKEN')).purpose, 'Prefixed purpose')
  assert.equal((await saved('TAKEN')).purpose, '')
  buttonInOpen('Delete').props.onClick()
  await buttonInOpen('Delete').props.onClick()
  assert.equal(copied.rt.secretValue('DSH_SECRET_TAKEN'), undefined)
  assert.equal(copied.rt.secretValue('TAKEN'), typed)
  assert.equal(copied.responses.some(response => h.bwsKeys.some(key => response?.includes(key.value))), false)
})

test('a Bitwarden command keeps its scratch folder across a real Vault sweep', async t => {
  const h = await setup(t)
  await h.set(vault, true)
  await h.set(bitwarden, true)
  await until(() => provides(h, 'bitwarden'), 'Bitwarden did not register')
  const held = h.holdNextBitwardenVersionProbe()
  const status = h.service().status({ provider: 'bitwarden' })
  const scratchUrl = installedUrl(h.profile, scratchEntry)
  let folder
  let record
  try {
    folder = await Promise.race([held.folder, status.then(() => assert.fail('Bitwarden did not stage the version probe'))])
    assert.ok(statSync(folder).isDirectory())
    const owner = readFileSync(join(folder, '.automagik-owner'), 'utf8')
    record = join(h.appHome, 'vault', 'bw-scratch', owner)
    assert.deepEqual(manifestOf(record), { folder, pid: process.pid, sequence: '--version' })
    const { sweepBitwardenScratch } = await import(scratchUrl)
    await sweepBitwardenScratch()
    assert.equal(existsSync(folder), true)
    assert.equal(existsSync(record), true)
  } finally {
    held.release()
    await Promise.allSettled([status])
  }
  assert.equal(existsSync(folder), false)
  assert.equal(existsSync(record), false)
  await assert.rejects(status, { message: 'The vault did not answer.' })
  assert.deepEqual(h.scratchLoads, [scratchUrl])
})

test('an upgraded profile keeps a component switched off under the renamed row', async t => {
  const h = await setup(t)
  await h.set(vault, true)
  await h.set(bws, true)
  await until(() => provides(h, 'bitwarden-secrets'), 'Secrets Manager did not apply')
  const copied = await storedCopy(t, h)
  const page = await copied.page()
  await page.openProvider('Bitwarden Secrets Manager')
  page.button('Connect').props.onClick()
  page.input('Bitwarden Secrets Manager access token').props.ref.current.value = fakeToken()
  await page.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  await until(() => visit(page.render(), node => node.props.role === 'switch').length === 203, 'Settings did not list the Secrets Manager keys')
  assert.match(h.service().connectionOf('bitwarden-secrets')?.identity, /^bws:/)
  await copied.close()

  const patchFile = join(h.profile, 'cordis.patch.yml')
  const override = '- { id: vault-bitwarden-secrets, disabled: true }\n'
  await h.restart(() => appendFileSync(patchFile, override))
  await until(() => provides(h, 'bitwarden-secrets'), 'the old override did not leave Secrets Manager enabled')
  assert.notEqual(h.entry('vault-bitwarden-secrets-dsh').options.disabled, true)
  const enabledMark = h.cliCalls.length
  const enabled = await storedCopy(t, h, { reuse: true })
  await until(() => h.cliCalls.slice(enabledMark).includes('project'), 'the saved Secrets Manager connection did not activate')
  await enabled.close()

  const asked = h.requests.length
  await h.restart(() => assert.deepEqual(migrateRenamedRows({ target: h.profile, dshHome: join(h.root, 'dsh') }), [patchFile]))
  assert.ok(h.service() !== undefined)
  assert.equal(h.entry('vault-bitwarden-secrets-dsh').options.disabled, true)
  assert.equal(provides(h, 'bitwarden-secrets'), false)
  assert.equal(h.requests.length, asked)
  const disabledMark = h.cliCalls.length
  const disabled = await storedCopy(t, h, { reuse: true })
  await disabled.call('state')
  assert.equal(h.cliCalls.slice(disabledMark).includes('project'), false)
})

test('a held or failed managed CLI install does not publish the provider', async t => {
  const h = await setup(t)
  await h.set(vault, true)
  let markStarted, finish
  const started = new Promise(resolve => { markStarted = resolve })
  const blocked = new Promise(resolve => { finish = resolve })
  h.interceptCli(async id => {
    assert.equal(id, 'bw')
    markStarted()
    return blocked
  })
  const pending = h.rawSet(bitwarden, true)
  await Promise.race([started, pending.then(() => assert.fail('provider setup did not reach the CLI boundary'))])
  try {
    assert.equal(provides(h, 'bitwarden'), false)
    assert.deepEqual(h.downloads, [])
  } finally {
    finish({ ok: false, code: 'checksum' })
  }
  await pending
  assert.equal(provides(h, 'bitwarden'), false)
  assert.deepEqual(h.downloads, [])
  await h.set(bitwarden, false)
  h.interceptCli(async () => undefined)
  await h.set(bitwarden, true)
  await until(() => provides(h, 'bitwarden'), 'the successful control did not publish its provider')
  assert.deepEqual(h.downloads, ['bw'])
})
