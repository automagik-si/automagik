import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { BOTS_PLUGIN, profileRequirements } from '../src/host/supervisor/profile-health.js'
import { installedPlugins, PLUGINS } from '../src/host/supervisor/release.js'

const repo = resolve(import.meta.dirname, '../../..')
const dsh = join(process.env.DSH_HARNESS ?? resolve(import.meta.dirname, '../dev/harness'), 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const acp = '@automagik/acp-dsh'
const welcome = '@automagik/welcome-dsh'
const vault = '@automagik/vault-dsh'
const bitwarden = '@automagik/vault-bitwarden-dsh'
const defaults = { [BOTS_PLUGIN]: 'enabled', [welcome]: 'enabled', [acp]: 'enabled' }

function fixture(t, template, profile) {
  const home = fs.mkdtempSync(join(tmpdir(), 'supervisor-profile-composition-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const profileDir = join(home, 'profiles', profile)
  const scope = join(profileDir, 'node_modules/@automagik')
  fs.mkdirSync(scope, { recursive: true })
  const manifest = JSON.parse(fs.readFileSync(join(repo, template, 'package.json')))
  for (const name of PLUGINS.filter(name => Object.hasOwn(manifest.dependencies, name))) {
    const [, pkg] = name.split('/')
    fs.symlinkSync(join(repo, 'apps', pkg), join(scope, pkg))
  }
  const patch = join(profileDir, 'cordis.patch.yml')
  fs.copyFileSync(join(repo, template, 'cordis.patch.yml'), patch)
  const manifestPath = join(profileDir, 'package.json')
  const save = () => fs.writeFileSync(manifestPath, JSON.stringify(manifest))
  save()
  const expect = Object.fromEntries(installedPlugins(profileDir))
  const requirements = async (args = [profile]) => Object.fromEntries(await profileRequirements({
    home, profile, profileDir, command: [process.execPath, dsh, ...args], env: {},
  }, expect))
  return { home, scope, profileDir, manifest, manifestPath, save, patch, requirements }
}

test('the shipped server and desktop profiles compose to the three default managed roots', async t => {
  for (const [template, profile] of [['server/profile', 'automagik-web'], ['apps/desktop/profile', 'omni']]) {
    const f = fixture(t, template, profile)
    const original = fs.readFileSync(f.manifestPath, 'utf8')
    assert.deepEqual(await f.requirements(), defaults)
    assert.equal(fs.readFileSync(f.manifestPath, 'utf8'), original)
  }
})

test('profile composition respects bundle removal, patch insertion, loaded groups and launcher overlay order', async t => {
  const f = fixture(t, 'server/profile', 'automagik-web')
  const bundles = f.manifest.dsh.profile.bundles
  bundles.push(vault)
  f.save()
  fs.appendFileSync(f.patch, '\n- id: omni-ai\n  disabled: true\n- id: vault-dsh\n  disabled: true\n')
  assert.deepEqual(await f.requirements(), { ...defaults, [welcome]: 'disabled', [vault]: 'disabled' })

  bundles.pop()
  f.save()
  const homePatch = join(f.home, 'cordis.patch.yml')
  fs.writeFileSync(homePatch, `- id: vault-dsh\n  disabled: false\n- insert:
    - id: vault-subpath
      name: '${vault}/subpath'
    - id: gated
      group: true
      disabled: !!js 'throw new Error("supervisor must not evaluate")'
      config:
        - id: provider
          name: '${bitwarden}'
`)
  assert.deepEqual(await f.requirements(), { ...defaults, [welcome]: 'disabled', [bitwarden]: 'conditional' })
  const first = join(f.home, 'first.yml')
  const second = join(f.home, 'second.yml')
  fs.writeFileSync(first, `- id: omni-ai\n  disabled: false\n- insert:\n    - id: vault-root\n      name: '${vault}'\n`)
  fs.writeFileSync(second, '- id: provider\n  disabled: true\n')
  for (const args of [
    ['automagik-web', '--patch', first, `--patch=${second}`, 'web', '--patch', '/absent'],
    ['--profile=automagik-web', `--patch=${first}`, '--patch', second, '--', '--patch', '/absent'],
  ]) assert.deepEqual(await f.requirements(args), { ...defaults, [bitwarden]: 'disabled', [vault]: 'enabled' })

  delete f.manifest.dsh.profile.bundles
  f.save()
  assert.deepEqual(await f.requirements(), { [BOTS_PLUGIN]: 'enabled', [bitwarden]: 'conditional' })
  f.manifest.dsh.profile.bundles = 'bad'
  f.save()
  await assert.rejects(f.requirements(), /Invalid DSH profile manifest/)
  f.manifest.dsh.profile.bundles = [BOTS_PLUGIN, vault]
  f.save()
  fs.unlinkSync(join(f.scope, 'vault-dsh'))
  await assert.rejects(f.requirements(), /Skipped managed bundle/)
})

test('composition leaves live module fallback projections intact', async t => {
  const f = fixture(t, 'server/profile', 'automagik-web')
  const fallback = join(f.profileDir, '.dsh-module-fallback/node_modules')
  fs.mkdirSync(join(fallback, 'fixture-plugin'), { recursive: true })
  const projection = join(f.profileDir, 'node_modules/fixture-plugin')
  const directory = join(fallback, 'fixture-plugin')
  fs.symlinkSync(directory, projection)
  assert.deepEqual(await f.requirements(), defaults)
  assert.equal(fs.readlinkSync(projection), directory)
  assert.ok(fs.existsSync(directory))
})
