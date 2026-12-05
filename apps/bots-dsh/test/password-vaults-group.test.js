import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { runInThisContext } from 'node:vm'
import { patchRuntime } from '../../desktop/scripts/runtime-patches.mjs'
import { BOTS_PLUGIN, profileRequirements } from '../src/host/supervisor/profile-health.js'

const vault = '@automagik/vault-dsh'
const providerRows = [
  { slug: 'bitwarden', row: 'vault-bitwarden-dsh', title: 'Bitwarden' },
  { slug: 'bitwarden-secrets', row: 'vault-bitwarden-secrets-dsh', title: 'Bitwarden Secrets Manager' },
  { slug: 'onepassword-service', row: 'vault-onepassword-dsh', title: '1Password' },
]
const providers = providerRows.map(({ row }) => '@automagik/' + row)
const group = [vault, ...providers]
const ordinary = '@fixture/ordinary'
const host = '@deepseek-ai/dsh-plugin-manager/lib/index.js'
const client = '@deepseek-ai/dsh-client-ui-plugin-manager/lib/client.js'
const patches = resolve(import.meta.dirname, '../../desktop/runtime/patches')
const harness = process.env.DSH_HARNESS ?? resolve(import.meta.dirname, '../dev/harness')
const modules = join(harness, 'node_modules')
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const write = (path, content) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}
const json = (path, value) => write(path, JSON.stringify(value, null, 2) + '\n')
const okay = value => ({ ok: true, value })
const noop = () => {}
const snap = value => ({ getSnapshot: () => value, subscribe: () => noop })
const selector = value => select => select(value)

function copyManager(root) {
  const tree = join(root, 'node_modules')
  const patchDir = join(root, 'patches')
  const name = 'password-vaults-group.json'
  const entry = read(join(patches, 'patches.json')).find(item => item.patch === name)
  for (const file of [
    host, client, '@deepseek-ai/dsh/package.json',
    '@deepseek-ai/dsh-plugin-manager/package.json',
    '@deepseek-ai/dsh-client-ui-plugin-manager/package.json',
  ]) write(join(tree, file), readFileSync(join(modules, file)))
  // A matched RED uses the original runtime bytes from the harness.
  if (entry) {
    json(join(patchDir, 'patches.json'), [entry])
    copyFileSync(join(patches, name), join(patchDir, name))
    patchRuntime(tree, patchDir)
  }
  return { tree, patchDir, entry }
}

async function mountPage(t, root, code) {
  const { JSDOM } = createRequire(join(harness, 'package.json'))('jsdom')
  const { window } = new JSDOM('<!doctype html><main id="mount"></main>', {
    url: 'https://password-vaults.invalid/', pretendToBeVisual: true,
  })
  for (const key of ['window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node',
    'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    Object.defineProperty(globalThis, key, { value: key === 'window' ? window : window[key], configurable: true })
  }
  t.after(() => window.close())
  const web = join(modules, '@deepseek-ai/dsh-web-frontend/dist/assets')
  const index = readFileSync(join(web, 'index-ghOpC9uV.js'), 'utf8')
  const stopBeforeBoot = index.indexOf('const Ma=globalThis.dshDesktopBoot')
  assert.ok(stopBeforeBoot > 0)
  const vendor = 'vendor-BUMdD3V7'
  copyFileSync(join(web, vendor + '.js'), join(root, vendor + '.mjs'))
  const frontend = join(root, 'frontend.mjs')
  write(frontend, index.slice(0, stopBeforeBoot).replaceAll(vendor + '.js', vendor + '.mjs') + 'export{WJ as libraries};\n')
  const libs = (await import(pathToFileURL(frontend))).libraries()
  const { createElement: h } = libs.react
  const act = libs['react-dom'].flushSync
  let ui
  window.__ModuleLoader__ = { load: ({ factory }) => { ui = factory(name => libs[name]) } }
  const anchor = 'exports.NS=NS;'
  assert.equal(code.split(anchor).length, 2)
  const exposed = 'exports.Page=PluginManagerPage;exports.Controller=PluginManagerController;exports.dict={zh,en,ja,es,fr,de,ru,pt};'
  runInThisContext(code.replace(anchor, exposed + anchor))
  const element = window.document.querySelector('#mount')
  const renderer = libs['react-dom/client'].createRoot(element)
  t.after(() => renderer.unmount())
  const draw = (state, language = 'en', view = { kind: 'list' }, setEnabled) => act(() => renderer.render(h(ui.Page, {
    ensure: noop, renderSlot: () => null, resolveText: value => typeof value === 'string' ? value : value?.[language] ?? value?.en,
    t: (key, args) => (ui.dict[language][key] ?? key).replace(/\{([^}]+)\}/g, (_match, name) => args?.[name] ?? ''),
    useConfigurations: selector({}), usePluginManager: selector(state),
    useConfigLedger: selector({ items: [], bundles: new Set(), rows: new Set() }),
    useStore: selector({ view, tab: 'installed' }), actions: { setView: noop, setTab: noop }, usePluginTabs: selector([]),
    useBundleDetails: selector({}), useLocale: selector({ active: language }),
    createHeaderRef: () => noop, closeInstall: noop, loadDetail: noop, retryDetail: noop, detailImage: noop,
    ensureVersions: noop, setEnabled,
  })))
  return { ui, act, element, draw, row: name => element.querySelector(`[data-plugin-package="${name}"]`) }
}

function installFixtureRows(profile) {
  const icon = readFileSync(new URL('../../vault-dsh/icon.svg', import.meta.url))
  const writeBundle = (name, id, source, title) => {
    const folder = join(profile, 'node_modules', name)
    const iconPath = group.includes(name) ? './icon.svg' : undefined
    json(join(folder, 'package.json'), {
      name, version: '3.178.5', type: 'module', icon: iconPath,
      exports: { '.': './index.js', './locale/*.json': './locale/*.json', './package.json': './package.json' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    })
    if (iconPath) write(join(folder, iconPath), icon)
    write(join(folder, 'cordis.patch.yml'), `- insert:\n    - id: ${id}\n      name: '${name}'\n`)
    json(join(folder, 'locale/en.json'), { meta: { title } })
    write(join(folder, 'index.js'), source)
  }
  writeBundle(vault, 'vault-dsh', 'export function apply(ctx) { ctx.provide("secretSources", { providers: new Set() }) }', 'Vault')
  for (const [index, { slug, row, title }] of providerRows.entries()) {
    const source = `export function apply(ctx) {
      ctx.plugin({ name: ${JSON.stringify(slug)}, inject: ['secretSources'], apply(waiting) {
        const providers = waiting.get('secretSources').providers
        providers.add(${JSON.stringify(slug)})
        waiting.effect(() => () => providers.delete(${JSON.stringify(slug)}))
      } })
    }`
    writeBundle(providers[index], row, source, title)
  }
  writeBundle(ordinary, 'ordinary', 'export function apply() {}', 'Ordinary plugin')
  return 'data:image/svg+xml;base64,' + icon.toString('base64')
}

async function waitFor(predicate) {
  for (let remaining = 500; remaining > 0; remaining--) {
    if (predicate()) return
    await delay(10)
  }
  assert.fail('DSH did not settle the fixture action')
}

test('Password vaults uses the shipped manager patch', async t => {
  const root = mkdtempSync(join(tmpdir(), 'password-vaults-'))
  const previousHome = process.env.DSH_HOME
  const home = join(root, 'home')
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const { tree, patchDir, entry } = copyManager(root)
  const managerUrl = pathToFileURL(join(modules, host)).href
  const hook = registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context)
      return url === managerUrl ? { ...loaded, source: readFileSync(join(tree, host), 'utf8') } : loaded
    },
  })
  t.after(() => hook.deregister())
  const { initProfile } = await import('@deepseek-ai/dsh-app-boot')
  const { createLaunchEnvironmentSnapshot } = await import('@deepseek-ai/dsh-launch-environment')
  const { runProfile } = await import(pathToFileURL(join(modules, '@deepseek-ai/dsh/lib/profile-boot.js')))
  const profileName = 'password-vaults'
  const profile = join(home, 'profiles', profileName)
  const manifest = join(profile, 'package.json')
  initProfile(profile, [])
  const pkg = read(manifest)
  json(manifest, {
    ...pkg, dependencies: Object.fromEntries([...group, ordinary].map(name => [name, '3.178.5'])),
    dsh: { profile: { bundles: [] } },
  })
  const iconSrc = installFixtureRows(profile)
  write(join(profile, 'cordis.patch.yml'), `- insert:
    - id: timer
      name: '@deepseek-ai/cordis-plugin-timer'
    - id: hmr
      name: '@deepseek-ai/dsh-hmr'
      config: {root: []}
    - id: plugin-manager
      name: '@deepseek-ai/dsh-plugin-manager'
      config: {registry: 'https://registry.example.invalid/', fallbackRegistries: [], idleTimeoutMs: 3000, lockWaitMs: 3000}
`)
  const { ctx } = await runProfile({
    profile: profileName, packageManager: { command: process.execPath, args: ['-e', 'process.exit(66)'], env: {} },
    environment: createLaunchEnvironmentSnapshot([]), patchFiles: [], args: [],
  })
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  const { ui, act, element, draw, row } = await mountPage(t, root, readFileSync(join(tree, client), 'utf8'))
  const manager = ctx.get('pluginManager')
  const requirements = () => profileRequirements({ home, profile: profileName, profileDir: profile,
    command: [process.execPath, join(modules, '@deepseek-ai/dsh/lib/bin.js'), profileName], env: {} },
    Object.fromEntries([BOTS_PLUGIN, ...group].map(name => [name, '3.178.5'])))
  const enables = []
  const installs = []
  let failedRefresh = false
  const remote = {
    pluginManager: {
      listBundles: async () => failedRefresh ? { ok: false, error: { message: 'fixture refresh failure' } } : okay(await manager.listBundles()),
      listPlugins: async () => okay(await manager.listPlugins()),
      registries: async () => okay(await manager.registries()),
      setBundleEnabled: async (name, enabled) => {
        const result = await manager.setBundleEnabled(name, enabled)
        enables.push([name, enabled, result.application])
        return okay(result)
      },
      installBundle: (...args) => { installs.push(args); throw new Error('Grouped switch tried to install') },
    },
    pluginInventory: { list: async () => okay({ managementAvailable: true }) },
    pluginRegistryProbe: { fastest: async () => okay(null) },
  }
  // Like Cordis' createTraceable, every read of ctx.remote or a remote namespace returns a fresh Proxy.
  const traced = target => new Proxy(target, {
    get: (object, key) => {
      const value = Reflect.get(object, key)
      return value !== null && typeof value === 'object' ? traced(value) : value
    },
  })
  const controller = new ui.Controller({
    get remote() { return traced(remote) },
    configForms: { describe: () => snap({}) }, locale: snap({}), get: () => undefined,
  })
  const actions = controller.inject(snap({}), snap([]), value => value)
  const load = async () => {
    await controller.load()
    return controller.getSnapshot()
  }
  const invoke = async (name, state) => {
    draw(state, 'en', { kind: 'list' }, actions.setEnabled)
    const control = row(name)?.querySelector('[role="switch"]')
    assert.ok(control, `expected switch for ${name}`)
    act(() => control.click())
    await waitFor(() => !controller.getSnapshot().busy.includes(name))
  }
  const available = () => ctx.get('secretSources') !== undefined
  const turnVaultOn = async () => {
    assert.equal((await manager.setBundleEnabled(vault, true)).application, 'applied')
    await waitFor(available)
  }
  const section = () => element.querySelector('[data-plugin-group="password-vaults"]')
  const inert = (name, notice) => {
    const card = row(name)
    assert.equal(card?.querySelector('[data-vault-notice]')?.textContent, notice)
    assert.equal(card.querySelectorAll('button,a,input,[role="switch"],[tabindex]').length, 0)
  }
  const initial = await load()
  t.beforeEach(async () => {
    enables.length = 0
    installs.length = 0
    failedRefresh = false
    const selected = read(manifest).dsh.profile.bundles
    for (const name of [...providers, vault]) {
      if (selected.includes(name)) await manager.setBundleEnabled(name, false)
    }
    await waitFor(() => !available())
  })

  await t.test('the group sits below the last group, including the empty panel', () => {
    draw(initial, 'pt')
    assert.deepEqual([...element.querySelectorAll('[data-plugin-group]')].map(node => node.dataset.pluginGroup).slice(-2), ['bundles', 'password-vaults'])
    assert.match(section().textContent, /Cofres de senhas/)
    assert.deepEqual([...section().querySelectorAll('[data-plugin-package]')].map(node => node.dataset.pluginPackage), group)
    assert.equal(initial.packages.filter(item => group.includes(item.name) && item.installed && !item.enabled).length, group.length)
    draw({ ...initial, packages: initial.packages.filter(item => item.name !== ordinary) })
    assert.equal(section()?.querySelectorAll('[data-plugin-package]').length, group.length)
  })
  await t.test('the four are listed nowhere else', () => {
    draw(initial)
    for (const name of group) assert.equal(element.querySelectorAll(`[data-plugin-package="${name}"]`).length, 1)
    assert.ok(section())
    draw(initial, 'en', { kind: 'more' })
    assert.equal(section(), null)
    for (const name of group) assert.equal(row(name), null)
  })
  await t.test('count keeps all four with the existing registry-only rule', () => {
    const pkg = name => ({ ...initial.packages.find(item => item.name === name), version: '3.178.5' })
    for (const registryVault of group) {
      const controls = group.map((name, index) => ({ ...pkg(name), update: name === registryVault ? 'registry' : index % 2 ? 'file' : 'git' }))
      const registry = { ...pkg(ordinary), update: 'registry' }
      const versions = Object.fromEntries([...group, ordinary].map(name => [name, {
        phase: 'done', list: { status: 'listed', versions: [{ version: '3.178.6', compatible: true, bundle: true, tags: ['latest'] }] },
      }]))
      const nonRegistry = controls.filter(item => item.name !== registryVault)
      for (const [packages, count] of [[nonRegistry, 0], [[registry, ...nonRegistry], 1], [controls, 1], [[registry, ...controls], 2]]) {
        draw({ ...initial, packages, versions })
        if (count === 0) assert.doesNotMatch(element.textContent, /Updates available:/)
        else assert.match(element.textContent, new RegExp(`Updates available: ${count}(?![0-9])`))
      }
    }
  })
  await t.test('gated rows have nothing clickable and keep their artwork when Vault is ready', async () => {
    for (const language of ['pt', 'en', 'zh', 'ja', 'es', 'fr', 'de', 'ru']) {
      draw(initial, language)
      for (const name of providers) inert(name, language === 'pt'
        ? 'Este plug-in precisa do Vault. Ative o Vault primeiro.'
        : 'This plugin needs Vault. Turn Vault on first.')
    }
    for (const name of providers) {
      assert.equal(row(name)?.querySelector('img')?.getAttribute('src'), iconSrc, `waiting card for ${name}`)
    }
    assert.ok([...row(providers[2]).querySelectorAll('span')].some(element => element.textContent === '1Password'))
    await turnVaultOn()
    draw(await load())
    for (const name of providers) {
      assert.ok(row(name)?.querySelector('[role="switch"]'))
      assert.equal(row(name)?.querySelector('img')?.getAttribute('src'), iconSrc, `ready card for ${name}`)
    }
  })
  await t.test('stale render cannot enable', async () => {
    assert.equal((await requirements()).has(vault), false)
    await turnVaultOn()
    assert.equal((await requirements()).get(vault), 'enabled')
    const healthy = await load()
    const name = providers[1]
    const saved = read(manifest)
    const missing = structuredClone(saved)
    delete missing.dependencies[name]
    json(manifest, missing)
    const dir = join(profile, 'node_modules', name)
    const aside = join(root, 'removed-provider')
    renameSync(dir, aside)
    try {
      await invoke(name, healthy)
      assert.deepEqual(enables, [])
      draw(await load(), 'en', { kind: 'package', name })
      assert.equal(row(name), null)
      assert.equal(element.querySelector(`[data-plugin-detail="${name}"]`), null)
    } finally {
      renameSync(aside, dir)
      json(manifest, saved)
    }
    const core = (await manager.listPlugins()).find(item => item.moduleName === vault)
    await manager.setPluginEnabled(core.entryId, false)
    await waitFor(() => !available())
    try {
      assert.ok(read(manifest).dsh.profile.bundles.includes(vault))
      assert.equal((await requirements()).get(vault), 'disabled')
      const inactive = await load()
      assert.equal(inactive.packages.find(item => item.name === vault).enabled, true)
      draw(inactive)
      inert(providers[0], 'This plugin needs Vault. Turn Vault on first.')
      await invoke(providers[0], healthy)
      assert.deepEqual(enables, [])
    } finally {
      await manager.setPluginEnabled(core.entryId, true)
    }
    await waitFor(available)
    const restored = await load()
    failedRefresh = true
    try {
      await invoke(providers[0], restored)
      assert.deepEqual(enables, [])
    } finally { failedRefresh = false }
    assert.deepEqual(installs, [])
  })
  await t.test('one click turns on, nothing installs', async () => {
    await turnVaultOn()
    await invoke(providers[0], await load())
    assert.deepEqual(enables, [[providers[0], true, 'applied']])
    assert.deepEqual(installs, [])
    await waitFor(() => ctx.get('secretSources')?.providers.has('bitwarden'))
    assert.ok(read(manifest).dsh.profile.bundles.includes(providers[0]))
  })
  await t.test('every grouped switch reaches the host, on and off', async () => {
    await invoke(vault, await load())
    await waitFor(available)
    for (const name of providers) {
      await invoke(name, await load())
      await invoke(name, await load())
    }
    await invoke(vault, await load())
    assert.deepEqual(enables.map(([name, enabled]) => [name, enabled]), [
      [vault, true], ...providers.flatMap(name => [[name, true], [name, false]]), [vault, false],
    ])
    assert.deepEqual(installs, [])
  })
  await t.test('group package pages and dialogs have no Uninstall', async () => {
    await turnVaultOn()
    const state = await load()
    for (const name of group) {
      draw({ ...state, confirm: { packageName: name } }, 'en', { kind: 'package', name })
      assert.ok(element.querySelector(`[data-plugin-detail="${name}"]`))
      assert.doesNotMatch(element.textContent, /uninstall/i)
      assert.equal([...element.querySelectorAll('button')].some(node => /uninstall/i.test(node.getAttribute('aria-label') ?? '')), false)
    }
  })
  await t.test('the patch fails loudly on a DSH change', () => {
    assert.ok(entry, 'the shipped runtime must declare the password vaults patch')
    assert.deepEqual(patchRuntime(tree, patchDir).map(item => item.state), ['already patched', 'already patched'])
    write(join(tree, client), readFileSync(join(tree, client), 'utf8') + '\n// different DSH bytes\n')
    assert.throws(() => patchRuntime(tree, patchDir), /neither the .* it was made against nor its result/)
  })
})
