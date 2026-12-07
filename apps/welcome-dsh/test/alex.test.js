// The Alex Bot type (@automagik/alex-harness-dsh) and Alex's own instance: AUTOMAGIK_PRELOAD=alex
// opens onboarding on Alex, and AUTOMAGIK_HOST=alex is the instance Alex ships whole, with
// Omni and Genie inside it.
import { test } from 'node:test'
import PluginMarket from '@deepseek-ai/dsh-plugin-market'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { install } from '../src/host/endpoint.js'
import { ALEX_KIND, ALEX_PLUGIN, ALEX_PLUGINS, OMNI_PLUGINS, installTargetOf } from '../src/host/bot-types.js'
import { ALEX_BOT, OMNI_BOT } from '../src/host/companion.js'
import { hostOf } from '../src/host/host.js'
import { PRELOADS, preloadOf } from '../src/host/preload.js'
import { fakeContext } from './fake-ctx.js'
import { KEYS, filesOf, release } from './lane-fixture.js'

const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const OWN_LINK = 'link:/home/someone/automagik/apps/welcome-dsh'
const ALEX = { AUTOMAGIK_PRELOAD: 'alex', AUTOMAGIK_HOST: 'alex' }
const folder = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'omni-ai-alex-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// DSH's plugin manager over allowed release tarballs or linked apps; no npm package is published.
function fakeManager({ bundles = [{ name: PKG.name, availability: 'profile', enabled: true, source: OWN_LINK, version: PKG.version }], registry = new Set() } = {}) {
  const calls = []
  return {
    calls,
    bundles,
    async listBundles() { return structuredClone(bundles) },
    async installBundle(spec, options) {
      calls.push(['install', spec, options])
      const linked = /^link:.*\/apps\/([\w-]+)$/.exec(spec)?.[1]
      const released = /\/automagik-([\w-]+)-[0-9][^/]*\.tgz$/.exec(spec)?.[1]
      // A release tarball welcome checked against the release's lane and kept.
      const checked = /\/@automagik\+([\w-]+)-[0-9][^/]*-[0-9a-f]{64}\.tgz$/.exec(spec)?.[1]
      const name = linked ? `@automagik/${linked}` : registry.has(spec) && released ? `@automagik/${released}` : checked ? `@automagik/${checked}` : undefined
      if (name === undefined) return { application: 'failed', error: { code: 'not-found', diagnostic: `${spec} is not in the registry` } }
      bundles.push({ name, availability: 'profile', enabled: true, version: PKG.version })
      return { application: 'restart-required', changed: true }
    },
    async setBundleEnabled(name, enabled) {
      calls.push(['enable', name, enabled])
      bundles.find(row => row.name === name).enabled = enabled
      return { application: 'applied', changed: true }
    },
  }
}

function host({ manager, team, env = {}, entries = { 'omni-ai': {} }, checkGit, genieSkills = () => false, genieCli, release } = {}) {
  const fake = fakeContext({ entries, services: { ...(manager ? { pluginManager: manager } : {}), ...(team ? { omniTeam: team } : {}) } })
  const { handle } = install(fake.ctx, { env, ...(checkGit ? { checkGit } : {}), genieSkills, ...(genieCli ? { genieCli } : {}), ...(release ? { release } : {}) })
  return { ...fake, handle }
}
const value = async (fake, endpoint, payload) => {
  const reply = await fake.handle(endpoint, payload)
  assert.equal(reply.ok, true, JSON.stringify(reply.error))
  return reply.value
}
const settleAlex = async (fake) => {
  for (let i = 0; i < 50; i++) {
    const status = await value(fake, 'alex-plugin')
    if (status.install?.phase !== 'installing') return status
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  throw new Error('the Alex install never ended')
}

test('alex is a preload, and Alex\'s instance (host kind or preload alex) a host kind; nothing else is', () => {
  assert.ok(PRELOADS.includes('alex'))
  assert.equal(preloadOf({ AUTOMAGIK_PRELOAD: ' Alex ' }), 'alex')
  assert.equal(hostOf({ AUTOMAGIK_HOST: 'alex' }), 'alex')
  assert.equal(hostOf({ AUTOMAGIK_PRELOAD: 'alex' }), 'alex')
  assert.equal(hostOf({ AUTOMAGIK_HOST: 'desktop' }), null)
  assert.equal(hostOf({ AUTOMAGIK_PRELOAD: 'genie' }), null)
  assert.equal(hostOf({}), null)
})

test('the Bot team and the welcome tell Alex\'s instance by the one rule of its case table', async () => {
  const { inAlexInstance } = await import('../../bots-dsh/src/host/constants.js')
  const table = JSON.parse(readFileSync(new URL('../../bots-dsh/test/fixtures/alex-host-rule.json', import.meta.url), 'utf8'))
  assert.ok(table.cases.some(row => row.alex) && table.cases.some(row => !row.alex))
  for (const { name, env, alex } of table.cases) {
    assert.deepEqual([inAlexInstance(env), hostOf(env) === 'alex'], [alex, alex], name)
  }
})

test('the Alex Bot sits beside the Omni Bot: Alex, of kind alex', () => {
  assert.equal(OMNI_BOT.kind, 'omni')
  assert.deepEqual({ name: ALEX_BOT.name, kind: ALEX_BOT.kind }, { name: 'Alex', kind: 'alex' })
  assert.equal(ALEX_KIND, 'alex')
})

test('in Alex\'s instance, the companion step is done (Alex leads) and Omni is not chosen', async () => {
  // Named by its host kind, its preload, or both.
  for (const env of [{ AUTOMAGIK_PRELOAD: 'alex' }, { AUTOMAGIK_HOST: 'alex' }, ALEX]) {
    const state = await value(host({ env }), 'state')
    assert.deepEqual([state.preload, state.host, state.companionDone, state.companionName, state.teamOmni], ['alex', 'alex', true, 'Alex', false], JSON.stringify(env))
  }
  // Elsewhere the companion step stays the person's.
  const plain = await value(host({ env: {} }), 'state')
  assert.equal(plain.companionDone, false)
  assert.equal(plain.teamOmni, true)
})

test('the Alex type is one unified bundle (@automagik/alex-harness-dsh) with no multi-plugin sprawl', () => {
  assert.deepEqual(ALEX_PLUGINS, [])
  assert.equal(ALEX_PLUGIN.name, '@automagik/alex-harness-dsh')
  assert.deepEqual(installTargetOf(ALEX_PLUGIN, OWN_LINK), { spec: 'link:/home/someone/automagik/apps/alex-harness-dsh', options: {} })
})

test('release and absent welcome sources resolve the Bot team to a release tarball', () => {
  const version = '3.35.2'
  const ownRelease = `https://github.com/automagik-si/automagik/releases/download/v${version}/automagik-welcome-dsh-${version}.tgz`
  for (const source of [ownRelease, undefined]) {
    assert.deepEqual(installTargetOf(OMNI_PLUGINS[0], source, version), {
      spec: `https://github.com/automagik-si/automagik/releases/download/v${version}/automagik-bots-dsh-${version}.tgz`,
      options: {},
    })
  }
})

test('outside Alex\'s own instance nothing of Alex\'s installs: no alex-harness plugin, no git', async (t) => {
  // Even where every spec it could build would resolve, the install is refused before any of it runs.
  const bundles = [{ name: PKG.name, availability: 'profile', enabled: true, source: `https://github.com/automagik-si/automagik/releases/download/v${PKG.version}/automagik-welcome-dsh-${PKG.version}.tgz`, version: PKG.version }]
  const everything = [OMNI_PLUGINS[0], ...ALEX_PLUGINS, ALEX_PLUGIN]
  const manager = fakeManager({ bundles, registry: new Set(everything.map(plugin => `https://github.com/automagik-si/automagik/releases/download/v${PKG.version}/automagik-${plugin.dir}-${PKG.version}.tgz`)) })
  let gitChecks = 0
  const team = { state: { bots: {} }, async load() {} }
  const home = folder(t)
  const net = release(filesOf())
  for (const env of [{ AUTOMAGIK_HOME: home }, { AUTOMAGIK_HOME: home, AUTOMAGIK_PRELOAD: 'omni' }, { AUTOMAGIK_HOME: home, AUTOMAGIK_HOST: 'desktop' }]) {
    const fake = host({ manager, team, env, release: { fetch: net.fetch, keys: KEYS }, checkGit: async () => { gitChecks += 1; return null } })
    const reply = await fake.handle('alex-plugin-install')
    assert.equal(reply.ok, false, JSON.stringify(env))
    assert.equal(reply.error.code, 'omni-ai/refused')
    const status = await value(fake, 'alex-plugin')
    assert.equal(status.install, null)
    assert.equal(status.canInstall, false, JSON.stringify(env))
  }
  assert.deepEqual(manager.calls, [])
  assert.equal(gitChecks, 0)
})

test('in Alex\'s own instance everything is preinstalled: choosing Alex installs nothing and checks no git', async () => {
  const preinstalled = [OMNI_PLUGINS[0], ...ALEX_PLUGINS, ALEX_PLUGIN].map(plugin => ({ name: plugin.name, availability: 'profile', enabled: true, version: PKG.version }))
  const manager = fakeManager({ bundles: [{ name: PKG.name, availability: 'profile', enabled: true, source: OWN_LINK, version: PKG.version }, ...preinstalled] })
  let gitChecks = 0
  const team = { state: { bots: { a: { id: 'a', name: 'Alex', kind: 'alex' } } }, async load() {} }
  const fake = host({ manager, team, env: ALEX, checkGit: async () => { gitChecks += 1; return null } })
  const status = await value(fake, 'alex-plugin')
  assert.equal(status.ready, true)
  assert.equal(status.canInstall, true)
  assert.ok(status.plugins.every(row => row.installed === true))
  await value(fake, 'alex-plugin-install')
  assert.equal((await settleAlex(fake)).install.phase, 'done')
  assert.deepEqual(manager.calls, [])
  assert.equal(gitChecks, 0)
})

test('in Alex\'s instance a missing bundled plugin installs nothing: no npm, no git, a fixed error', async () => {
  const settle = async (fake, endpoint, phaseOf) => {
    for (let i = 0; i < 50; i++) {
      const status = await value(fake, endpoint)
      if (phaseOf(status) !== 'installing') return status
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    throw new Error(`${endpoint} never ended`)
  }
  const own = { name: PKG.name, availability: 'profile', enabled: true, source: OWN_LINK, version: PKG.version }
  const row = (plugin, enabled = true) => ({ name: plugin.name, availability: 'profile', enabled, version: PKG.version })
  const cases = [
    // Genie's plugin missing from the pack.
    ['genie-plugin', [row(OMNI_PLUGINS[0])], status => status.install?.phase],
    // Alex plugin missing; the Bot team switched off.
    ['alex-plugin', [row(OMNI_PLUGINS[0], false)], status => status.install?.phase],
    // Omni's canvases missing.
    ['omni-plugins', OMNI_PLUGINS.slice(0, 2).map(plugin => row(plugin)), status => status.install?.phase],
  ]
  for (const [endpoint, rows, phaseOf] of cases) {
    // Every spec resolves: an install would succeed, so only the guard stops it.
    const manager = fakeManager({ bundles: [own, ...rows], registry: new Set([...OMNI_PLUGINS, ...ALEX_PLUGINS, ALEX_PLUGIN].map(plugin => `https://github.com/automagik-si/automagik/releases/download/v${PKG.version}/automagik-${plugin.dir}-${PKG.version}.tgz`)) })
    let gitChecks = 0
    const fake = host({ manager, team: { state: { bots: {} }, async load() {} }, env: ALEX, checkGit: async () => { gitChecks += 1; return null } })
    await value(fake, `${endpoint}-install`)
    const status = await settle(fake, endpoint, phaseOf)
    assert.equal(status.install.phase, 'failed', endpoint)
    assert.match(status.install.error, /Alex brings this plugin, and it is missing from this instance\./, endpoint)
    assert.deepEqual(manager.calls.filter(([kind]) => kind === 'install'), [], endpoint)
    assert.equal(gitChecks, 0, endpoint)
  }
  // A bundled plugin that is only switched off is switched back on, and nothing installs.
  const off = fakeManager({ bundles: [own, row(OMNI_PLUGINS[0], false), ...ALEX_PLUGINS.map(plugin => row(plugin)), row(ALEX_PLUGIN)] })
  const fake = host({ manager: off, team: { state: { bots: {} }, async load() {} }, env: ALEX })
  await value(fake, 'alex-plugin-install')
  assert.equal((await settleAlex(fake)).install.phase, 'done')
  assert.deepEqual(off.calls, [['enable', OMNI_PLUGINS[0].name, true]])
})

test('under AUTOMAGIK_HOST=alex, Genie\'s card never carries the curl line: its CLI is the bundled one', async (t) => {
  const bin = join(folder(t), 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'genie'), '#!/bin/sh\n')
  chmodSync(join(bin, 'genie'), 0o755)
  const bundled = await value(host({ manager: fakeManager(), env: { ...ALEX, PATH: `/nowhere:${bin}` } }), 'genie-plugin')
  assert.equal(bundled.cli, join(bin, 'genie'))
  assert.equal(bundled.cliBundled, true)
  const none = await value(host({ manager: fakeManager(), env: { ...ALEX, PATH: '/nowhere' } }), 'genie-plugin')
  assert.equal(none.cli, null)
  for (const reply of [bundled, none]) {
    assert.doesNotMatch(String(reply.cli), /curl/)
    assert.doesNotMatch(String(reply.cli), /\| *bash/)
  }
  // Elsewhere the card keeps the line that installs it.
  assert.match((await value(host({ manager: fakeManager(), env: {} }), 'genie-plugin')).cli, /^curl /)
})

const genieOn = (t, script) => {
  const bin = join(folder(t), 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'genie'), `#!/bin/sh\n${script}\n`)
  chmodSync(join(bin, 'genie'), 0o755)
  return bin
}

test('under AUTOMAGIK_HOST=alex, a genie that fails --version is not installed: the card never shows its path', async (t) => {
  const standIn = genieOn(t, 'echo "genie: this app does not include Genie" >&2\nexit 127')
  const refused = await value(host({ manager: fakeManager(), env: { ...ALEX, PATH: standIn } }), 'genie-plugin')
  assert.equal(refused.cli, null)
  assert.equal(refused.cliBundled, true)
  const working = genieOn(t, '[ "$1" = --version ] || exit 2\necho "genie 1.0.0"')
  assert.equal((await value(host({ manager: fakeManager(), env: { ...ALEX, PATH: working } }), 'genie-plugin')).cli, join(working, 'genie'))
  assert.equal((await value(host({ manager: fakeManager(), env: { ...ALEX, PATH: '/nowhere' } }), 'genie-plugin')).cli, null)
})

test('under AUTOMAGIK_HOST=alex, a genie that never answers --version is not installed, and the card does not wait for it', async (t) => {
  const silent = genieOn(t, 'while :; do sleep 1; done')
  const t0 = performance.now()
  const hung = await value(host({ manager: fakeManager(), env: { ...ALEX, PATH: silent } }), 'genie-plugin')
  assert.equal(hung.cli, null)
  assert.ok(performance.now() - t0 < 4000, `the card answered after ${Math.round(performance.now() - t0)} ms`)
})

test('in Alex\'s instance, Claude signs in through Claude Code like anywhere, with nothing else to install', async () => {
  const agent = { id: 'acp-claude', key: 'claude', name: 'Claude Code', on: false, cli: { found: true, state: 'ready' }, connector: { state: 'off' }, signedIn: false, model: { listed: false }, restartNeeded: false }
  const fake = fakeContext({ entries: { 'omni-ai': {}, 'llm-pi-ai': { providers: {} } }, services: { acpAgents: { status: async () => ({ agents: [agent] }) } } })
  const { handle } = install(fake.ctx, { env: ALEX })
  const claude = (await handle('ais')).value.rows.find(row => row.id === 'claude')
  assert.deepEqual([claude.kind, claude.signIn, claude.cli.id, 'install' in claude, 'needs' in claude], ['signin', true, 'acp-claude', false, false])
})

test('the overlay\'s empty plugin-market.indexes shows as no market source on the Plugins page', () => {
  const sourcesFor = indexes => PluginMarket.prototype.listIndexes.call({ sources: PluginMarket.prototype.sources, config: PluginMarket.Config({ indexes }), cache: new Map(), errors: new Map() })
  assert.deepEqual(sourcesFor([]), [])
  const automagik = 'https://raw.githubusercontent.com/automagik-si/dsh-marketplace/main/index.json'
  assert.deepEqual(sourcesFor([automagik]).map(source => source.url), [automagik])
})

test('the Bot team bundle declares its DSH patch so installBundle can install it', () => {
  const team = JSON.parse(readFileSync(new URL(`../../${OMNI_PLUGINS[0].dir}/package.json`, import.meta.url), 'utf8'))
  assert.equal(typeof team.dsh?.bundle?.patch, 'string', `${OMNI_PLUGINS[0].name} must be installable by DSH installBundle`)
})
