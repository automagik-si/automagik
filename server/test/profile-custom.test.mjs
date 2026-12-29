import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs, { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync,
  utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { delimiter, dirname, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { healthReport } from '../healthcheck.mjs'
import { checkProfile, ProfileUnloadable } from '../profile-check.mjs'
import { installOffline } from '../profile-follow.mjs'
import { anchorLocalPlugins, localPlugins, readLock } from '../profile-lock.mjs'
import { reportLines, rollbackCodes } from '../profile-report.mjs'
import { FOLLOW_STATUS, packageHash } from '../profile-state.mjs'
import { packPlugin, PLUGINS } from '../plugin-payload.mjs'
import { addPlugin, CUSTOM_ROWS, customServer, HOSTED, installAnchor, installs, json, linkPlugin, loadAppBoot, LOCAL, live, OLD_DSH,
  OWNER_PRESET, pluginFolder, presetRegistry, RELEASE, skip, start, upgraded, write } from './fixtures/custom-profile.mjs'

const files = ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml', 'automagik-server-profile']
const bytes = profile => files.map(name => readFileSync(join(profile, name), 'utf8'))
const patchOf = f => readFileSync(join(f.target, 'cordis.patch.yml'), 'utf8')
const status = f => json(join(f.dshHome, FOLLOW_STATUS))
const health = (f, img = f.next, env = {}) => healthReport({ root: img.root, dshHome: f.dshHome, env, probe: async () => 401 })
const leftovers = f => readdirSync(f.dshHome).filter(name => name.startsWith('.image-update-'))
const whole = async () => ({ dsh: '0.3.0-rc.2', skippedPlugins: [], brokenPresets: [] })
const added = [[LOCAL, '1.0.0'], [RELEASE, '1.2.3'], [HOSTED, '2.0.0']]
const addedVersions = f => added.map(([name]) => [name, json(join(f.target, 'node_modules', name, 'package.json')).version])
const releaseOff = { name: RELEASE, version: '1.2.3', reason: 'dsh-version', requires: OLD_DSH }

// Fault 1.
test('a profile with the 0.2.2 presets moves to the image\'s and can start, with the owner\'s blocks as they were', { skip }, async t => {
  const f = await customServer(t)
  const { result, report } = await start(f)
  assert.equal(result, 'updated')
  assert.deepEqual(report.brokenPresets, [])
  assert.doesNotMatch(patchOf(f), /dsh-tool-(office|executor-ptc)/)
  assert.match(patchOf(f), /dsh-tool-document[^]*dsh-tool-registry-ptc/)
  assert.ok(patchOf(f).includes(CUSTOM_ROWS))
  // What is left of 0.2.2 in them is the `applyPatch: false` its images shipped: no choice of the owner's.
  assert.match(patchOf(f), /read-scope-files'\n +config:\n(?: +#.*\n)? +applyPatch: false/)
  assert.deepEqual(report.keptRows, [])
})

test('an owner who set the same key, or anything else in a 0.2.2 preset, is still reported', { skip }, async t => {
  const [head, ...rest] = live.split(/(?=^- id: preset-)/m)
  const edit = (id, from, to) => {
    const at = rest.findIndex(row => row.startsWith(`- id: ${id}\n`))
    assert.ok(rest[at].includes(from), id)
    rest[at] = rest[at].replace(from, to)
  }
  edit('preset-standard', 'applyPatch: false', 'applyPatch: true')
  edit('preset-ptc', 'applyPatch: false', 'applyPatch: false\n          maxBytes: 7')
  const f = await customServer(t, { patch: [head, ...rest].join('') })
  assert.equal((await start(f)).result, 'updated')
  assert.match(patchOf(f), /applyPatch: true/)
  assert.deepEqual(status(f).keptRows, ['preset-standard', 'preset-ptc'])
})

const office = '@deepseek-ai/dsh-tool-office'
const ownPreset = (id, plugins) => `- insert:\n    - id: preset-${id}\n      name: '@deepseek-ai/dsh-agent-preset'\n      config:\n        id: ${id}\n        plugins: ${plugins}\n`
const leftover = ownPreset('old', "[ { id: tool-gone, name: '@example/never-installed' } ]")
for (const [name, rows, brokenPresets] of [
  ['a leftover preset that names a package never installed', leftover, [['preset-old', ['@example/never-installed']]]],
  ["an owner's copy of a preset that names a tool this DSH dropped", OWNER_PRESET, [['preset-team', [office]]]],
  ['a preset that takes its broken tools from another by a YAML alias',
    OWNER_PRESET.replace('plugins:', 'plugins: &tools') + ownPreset('second', '*tools'), [['preset-team', [office]], ['preset-second', [office]]]],
]) test(`${name} does not hold the update back, and is reported`, { skip }, async t => {
  const f = await customServer(t, { patch: live + rows, releaseDsh: '>=0.2.2-rc.2' })
  for (const expected of ['updated', 'matching-image']) {
    assert.equal((await start(f)).result, expected)
    const now = status(f)
    assert.equal(now.whole, false)
    assert.deepEqual(now.brokenPresets.map(({ preset, tools }) => [preset, tools]), brokenPresets)
    for (const { step } of now.brokenPresets) assert.match(step, /cordis\.patch\.yml.*restart/)
    // Every plugin is on, and so is every other preset: the four of the image's are among them.
    assert.deepEqual(now.skippedPlugins, [])
    assert.equal(now.defaultPresetBroken, false)
    assert.equal(now.rollback, undefined)
    // Nothing of the owner's is rewritten or switched off for them.
    assert.ok(patchOf(f).endsWith(CUSTOM_ROWS + rows), patchOf(f).slice(-900))
    const report = await health(f)
    assert.equal(report.healthy, true)
    assert.equal(report.update.result, expected)
    assert.deepEqual(report.update.brokenPresets, now.brokenPresets)
  }
  assert.deepEqual(leftovers(f), [])
  write(join(f.target, 'cordis.patch.yml'), upgraded)
  await start(f)
  assert.deepEqual([status(f).whole, status(f).brokenPresets], [true, []], 'and the correction shows on the next start')
})

test("DSH's own registry refuses only the preset whose tool is missing", { skip }, async t => {
  const f = await customServer(t), presets = await presetRegistry(join(f.dir, 'registry'))
  assert.deepEqual(await presets.list(), [
    { id: 'broken', broken: 'tool (@example/never-installed): never started' }, { id: 'whole' }])
  assert.equal((await presets.retain('whole')).mount.presetId, 'whole')
  await assert.rejects(presets.retain('broken'), { code: 'agent-preset/invalid' })
  await assert.rejects(presets.retain('gone'), { code: 'agent-preset/not-found' })
})

for (const [name, config, broken] of [
  ['set in the profile', 'default: team', true],
  ['picked in the settings', 'default: standard\n    selectedDefault: team', true],
  ['picked in the settings, over a broken one', 'default: team\n    selectedDefault: standard', false],
  ['that an expression decides', 'default: !!js process.env.PRESET', null],
]) test(`the default preset, which the main Bot uses unless its chat has another, is told apart: ${name}`, { skip }, async t => {
  const f = await customServer(t, { patch: `${live}${OWNER_PRESET}- id: agent-preset-registry\n  config:\n    ${config}\n` })
  const { result, report } = await start(f)
  assert.equal(result, 'updated')
  assert.equal(status(f).defaultPresetBroken, broken)
  assert.equal((await health(f)).update.defaultPresetBroken, broken)
  assert.equal(reportLines(report).filter(line => /main Bot/.test(line)).length, broken ? 1 : 0)
})

test('a server an older image already updated with a broken preset says so on its next start', { skip }, async t => {
  const f = await customServer(t, { patch: live + OWNER_PRESET })
  assert.equal((await start(f, f.next, { check: null })).result, 'updated')
  assert.equal(Object.hasOwn(status(f), 'whole'), false)
  assert.equal((await start(f)).result, 'matching-image')
  assert.equal(status(f).whole, false)
  assert.deepEqual(status(f).brokenPresets.map(({ preset, tools }) => [preset, tools]), [['preset-team', [office]]])
})

for (const [name, patch, broken, brokenPresets] of [
  ['names no preset of this profile', '- id: agent-preset-registry\n  config:\n    default: gone\n', true, [['gone', []]]],
  ['is switched off', '- id: preset-standard\n  disabled: true\n', true, [['preset-standard', []]]],
  ['may be switched off by a condition', "- id: preset-standard\n  disabled: !!js process.env.NO_STANDARD === '1'\n", null, []],
  ['may have an id only DSH can work out', "- id: agent-preset-registry\n  config:\n    default: gone\n- id: preset-standard\n  config:\n    id: !!js process.env.PRESET\n", null, []],
  ['is not chosen at all', '- id: agent-preset-registry\n  config:\n    default: null\n', true, [[null, []]]],
  ['is one the owner wrote and it is on', `${OWNER_PRESET.replace('dsh-tool-office', 'dsh-tool-document')}- id: agent-preset-registry\n  config:\n    default: team\n`, false, []],
]) test(`a default preset that ${name}: chats that name none ${broken ? 'fail, so the profile is not whole' : 'are not said to fail'}`, { skip }, async t => {
  const f = await customServer(t, { patch: live + patch, releaseDsh: '>=0.2.2-rc.2' })
  const { result, report } = await start(f)
  assert.equal(result, 'updated')
  assert.equal(status(f).defaultPresetBroken, broken)
  assert.equal(status(f).whole, !broken)
  assert.deepEqual(status(f).brokenPresets.map(({ preset, tools }) => [preset, tools]), brokenPresets)
  for (const { step } of status(f).brokenPresets) assert.match(step, /default.*restart/)
  assert.deepEqual((await health(f)).update.brokenPresets, status(f).brokenPresets)
  assert.equal(reportLines(report).filter(line => /is missing or switched off/.test(line)).length, broken ? 1 : 0)
  assert.doesNotMatch(reportLines(report).join('\n'), /null|undefined/)
})

test("an owner's preset that borrows a stock preset's tools by a YAML alias keeps the same tools", { skip }, async t => {
  const at = live.indexOf('- id: preset-standard\n'), stock = live.slice(at).replace('    plugins:', '    plugins: &stock')
  const f = await customServer(t, { patch: live.slice(0, at) + stock + ownPreset('mine', '*stock') })
  const tools = () => {
    const rows = parse(patchOf(f), { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: text => ({ js: text }) }], logLevel: 'error' })
    return rows.flatMap(row => row.insert ?? []).find(({ id }) => id === 'preset-mine').config.plugins
  }
  const before = tools()
  assert.ok(before.some(({ id }) => id === 'tool-office'))
  assert.equal((await start(f)).result, 'updated')
  assert.deepEqual(tools(), before)
  assert.deepEqual(status(f).brokenPresets.map(({ preset, tools }) => [preset, tools]), [['preset-mine', [office]]])
})

// Fault 2.
test('an update names the added plugin this DSH skips, on this start and the next', { skip }, async t => {
  const f = await customServer(t)
  for (const expected of ['updated', 'matching-image']) {
    assert.equal((await start(f)).result, expected)
    const { result, dsh, whole, skippedPlugins, brokenPresets, rollback } = status(f)
    assert.deepEqual({ result, dsh, whole, skippedPlugins, brokenPresets, rollback }, {
      result: expected, dsh: '0.3.0-rc.2', whole: false, skippedPlugins: [releaseOff], brokenPresets: [], rollback: undefined,
    })
    const report = await health(f)
    assert.equal(report.healthy, true, 'a plugin of the owner that is off does not fail the server')
    assert.equal(report.update.whole, false)
    assert.deepEqual(report.update.skippedPlugins, [releaseOff])
  }
  assert.deepEqual(addedVersions(f), added, 'no added plugin moves to a version its owner did not choose')
  assert.equal(existsSync(join(f.target, 'compatibility.json')), false, 'no version risk is accepted for the owner')
  assert.ok(patchOf(f).includes(CUSTOM_ROWS))
})

test('an update with every plugin loading reports whole', { skip }, async t => {
  const f = await customServer(t, { releaseDsh: '>=0.2.2-rc.2' })
  assert.equal((await start(f)).result, 'updated')
  assert.equal(status(f).whole, true)
  assert.deepEqual(status(f).skippedPlugins, [])
  assert.equal((await health(f)).update.whole, true)
})

test('an image row the owner changed is kept and reported; their own rows are not', { skip }, async t => {
  const patch = upgraded.replace('- id: web-fetch-http\n  disabled: false', '- id: web-fetch-http\n  disabled: true # mine') +
    '- id: multiuser-dsh\n  disabled: true\n'
  const f = await customServer(t, { patch })
  assert.equal((await start(f)).result, 'updated')
  assert.ok(patchOf(f).includes('disabled: true # mine'))
  assert.deepEqual(status(f).keptRows, ['web-fetch-http', 'multiuser-dsh'])
  assert.deepEqual((await health(f)).update.keptRows, ['web-fetch-http', 'multiuser-dsh'])
})

test('a check that cannot run leaves the update alone and does not claim it is whole', async t => {
  const f = await customServer(t)
  const result = await start(f, f.next, { check: async () => { throw new Error('no composition') } })
  assert.equal(result.result, 'updated')
  assert.equal(status(f).whole, null)
  assert.equal(Object.hasOwn(status(f), 'skippedPlugins'), false)
})

test('a profile the new DSH cannot read at all is refused', async t => {
  const f = await customServer(t), before = bytes(f.target)
  const { result } = await start(f, f.next, { check: async () => { throw new ProfileUnloadable('private detail') } })
  assert.equal(result, 'update-rolled-back')
  assert.deepEqual(bytes(f.target), before)
  assert.equal(status(f).rollback.code, 'profile-unloadable')
  assert.equal(status(f).whole, false)
  assert.doesNotMatch(JSON.stringify(status(f)), /private detail/)
  const report = await health(f)
  assert.deepEqual([report.healthy, report.reason, report.update.rollback.code], [false, 'update-rolled-back', 'profile-unloadable'])
  // The updater cannot bring the old DSH back. The previous image can, on the volume as the refusal left it.
  assert.equal((await start(f, f.old, { check: whole })).result, 'matching-image')
  assert.equal((await health(f, f.old)).healthy, true)
})

test('after a refusal across DSH versions, the status names every Automagik plugin that is off', { skip }, async t => {
  const f = await customServer(t)
  assert.equal((await start(f, f.next, { install: failing('no\n')(t, f) })).result, 'update-rolled-back')
  const on = json(join(f.target, 'package.json')).dsh.profile.bundles.filter(name => PLUGINS.includes(name))
  assert.ok(on.includes('@automagik/bots-dsh'))
  assert.equal(status(f).whole, false)
  assert.deepEqual(on.filter(name => !status(f).skippedPlugins.some(plugin => plugin.name === name)), [])
})

// Fault 3. DSH locks a local plugin by a path relative to the profile; the staged copy is a folder deeper.
test('an added plugin in a folder of its own survives the update, and its link holds after the swap', async t => {
  const f = await customServer(t)
  for (const [img, expected] of [[f.next, 'updated'], [f.next, 'matching-image']]) {
    assert.equal((await start(f, img, { check: whole })).result, expected)
    assert.equal(realpathSync(join(f.target, 'node_modules', LOCAL)), realpathSync(f.local))
  }
  const { specifier, version } = readLock(f.target).importers['.'].dependencies[LOCAL]
  assert.equal(specifier, json(join(f.target, 'package.json')).dependencies[LOCAL])
  assert.equal(version, `link:${f.local}`)
})

test('an added plugin from a local archive survives the update; without its archive, the reason names it', async t => {
  const f = await customServer(t), archive = join(f.dir, 'data', 'workspace', 'archive.tgz')
  const name = '@example/archive-dsh', spec = 'file:../../../workspace/archive.tgz', before = readLock(f.target)
  addPlugin(f.target, name, { version: '1.0.0', spec, dsh: '*' })
  assert.equal((await start(f, f.next, { check: whole })).result, 'update-rolled-back')
  assert.equal(status(f).rollback.code, 'added-plugin-source-missing')
  assert.deepEqual(status(f).rollback.items, [name])
  write(archive, 'archive')
  assert.equal((await start(f, f.next, { check: whole })).result, 'updated')
  const lock = readLock(f.target)
  assert.equal(lock.importers['.'].dependencies[name].version, `file:${archive}`)
  assert.deepEqual(lock.packages[`${name}@file:${archive}`].resolution, { tarball: `file:${archive}`, integrity: 'sha512-EXTRA' })
  assert.deepEqual(lock.packages[`${RELEASE}@https://releases.example.invalid/release-dsh-1.2.3.tgz`],
    before.packages[`${RELEASE}@https://releases.example.invalid/release-dsh-1.2.3.tgz`])
})

// As pnpm 10.34.6 locked these folders and archives.
test('a path with parentheses is a path: in a folder, an archive and a peer', async t => {
  const f = await customServer(t), workspace = join(f.dir, 'data', 'workspace'), folder = join(workspace, '(mine)', 'Plugins (old)', 'local-dsh')
  const name = '@example/archive-dsh', archive = join(workspace, 'archive (2).tgz')
  pluginFolder(folder, LOCAL, '1.0.0', '*')
  linkPlugin(f.target, LOCAL, folder)
  addPlugin(f.target, name, { version: '1.0.0', spec: 'file:../../../workspace/archive (2).tgz', dsh: '*' })
  write(archive, 'archive')
  assert.equal((await start(f, f.next, { check: whole })).result, 'updated', JSON.stringify(status(f).rollback))
  assert.equal(realpathSync(join(f.target, 'node_modules', LOCAL)), realpathSync(folder))
  const { dependencies } = readLock(f.target).importers['.']
  assert.deepEqual([dependencies[LOCAL].version, dependencies[name].version], [`link:${folder}`, `file:${archive}`])

  const locked = anchorLocalPlugins({ importers: { '.': { dependencies: {
    a: { specifier: 'file:/w/a', version: 'file:../../../w/a (1).tgz(b@file:../../../w/(b) 3.tgz(c@..+..+w+c))' },
    b: { specifier: 'file:/w/b', version: 'file:../../../w/(b) 3.tgz' },
    c: { specifier: 'link:/w/c', version: 'link:../../../w/c (old)' },
    d: { specifier: 'file:/w/d', version: 'file:../../../w/d (1)(@x/c@1.0.0)' },
    e: { specifier: 'file:/w/e', version: 'file:../../../w/e.tgz(0123456789abcdef0123456789abcdef)' },
    f: { specifier: 'file:/w/f', version: 'file:../../../w/f (rc@2).tgz' }, g: { specifier: 'file:/w/g', version: 'file:../../../w/g (rc@2).tgz(b@1.0.0)(@x/c@2.0.0(d@1.0.0))' },
  } } } }, '/v/dsh/profiles')
  assert.deepEqual(localPlugins(locked), [
    { name: 'a', kind: 'file', path: '/w/a (1).tgz' }, { name: 'b', kind: 'file', path: '/w/(b) 3.tgz' },
    { name: 'c', kind: 'link', path: '/w/c (old)' }, { name: 'd', kind: 'file', path: '/w/d (1)' }, { name: 'e', kind: 'file', path: '/w/e.tgz' },
    { name: 'f', kind: 'file', path: '/w/f (rc@2).tgz' }, { name: 'g', kind: 'file', path: '/w/g (rc@2).tgz' },
  ])
  assert.equal(locked.importers['.'].dependencies.a.version, 'file:/w/a (1).tgz(b@file:/w/(b) 3.tgz(c@..+..+w+c))')
})

test('a plugin copied from a folder survives the update, and its lock leads to the folder from both places', async t => {
  const f = await customServer(t), name = '@example/copied-dsh', folder = join(f.dir, 'data', 'workspace', 'copied (1)', 'plugin')
  const spec = `file:${relative(f.target, folder)}`
  pluginFolder(folder, name, '1.0.0', '*')
  addPlugin(f.target, name, { version: '1.0.0', spec, dsh: '*', resolution: { directory: relative(f.target, folder), type: 'directory' } })
  let staged
  const install = args => {
    staged = join(args.profile, readLock(args.profile).packages[`${name}@file:${folder}`].resolution.directory)
    installs(f.next)(args)
  }
  for (const [img, expected] of [[f.next, 'updated'], [f.next, 'matching-image']]) {
    assert.equal((await start(f, img, { install, check: whole })).result, expected, JSON.stringify(status(f).rollback))
    assert.equal(staged, folder)
    assert.equal(join(f.target, readLock(f.target).packages[`${name}@file:${folder}`].resolution.directory), folder)
    assert.equal(json(join(f.target, 'node_modules', name, 'package.json')).version, '1.0.0')
  }
})

const repo = fileURLToPath(new URL('../..', import.meta.url))
const pnpm = join(repo, 'apps/desktop/runtime/node_modules/.bin'), dshBin = join(installAnchor, '../lib/bin.js')
test('real DSH and pnpm update a profile with a folder, a copied folder and an archive, offline',
  { skip: skip || (!existsSync(join(pnpm, 'pnpm')) && 'the workspace pnpm is absent') }, async t => {
    const path = process.env.PATH
    process.env.PATH = `${pnpm}${delimiter}${path}`
    t.after(() => { process.env.PATH = path })
    const f = await customServer(t, { remote: false }), workspace = join(f.dir, 'data', 'workspace')
    const copied = join(workspace, 'copied (1)', 'plugin'), archive = join(workspace, 'beta (rc@2).tgz')
    pluginFolder(copied, '@example/copied-dsh', '1.0.0', '*')
    addPlugin(f.target, '@example/copied-dsh', { version: '1.0.0', spec: `file:${relative(f.target, copied)}`, dsh: '*',
      resolution: { directory: relative(f.target, copied), type: 'directory' } })
    pluginFolder(join(f.dir, 'packed'), '@example/archive-dsh', '1.0.0', '*')
    writeFileSync(archive, packPlugin(join(f.dir, 'packed')))
    const tarball = `file:${relative(f.target, archive)}`
    addPlugin(f.target, '@example/archive-dsh', { version: '1.0.0', spec: tarball, dsh: '*',
      resolution: { tarball, integrity: `sha512-${createHash('sha512').update(readFileSync(archive)).digest('base64')}` } })
    const install = args => installOffline({ ...args, dshBin })
    assert.equal((await start(f, f.next, { install })).result, 'updated', JSON.stringify(status(f).rollback))
    for (const name of [LOCAL, '@example/copied-dsh', '@example/archive-dsh']) {
      assert.equal(json(join(f.target, 'node_modules', name, 'package.json')).version, '1.0.0', name)
    }
    // DSH can still install in the profile where it now is.
    installOffline({ dshBin, profile: f.target, dshHome: f.dshHome })
    assert.equal((await start(f, f.next, { install })).result, 'matching-image')
    assert.equal(json(join(f.target, 'node_modules/@example/copied-dsh/package.json')).version, '1.0.0')
  })

test('local paths in a lock are anchored wherever pnpm writes them, and nothing else is', () => {
  const lock = anchorLocalPlugins({
    importers: { '.': { dependencies: {
      a: { specifier: 'link:../a', version: 'link:../a' }, b: { specifier: 'file:/b', version: 'file:../../b b.tgz(a@1.0.0)' },
      c: { specifier: '^1', version: '1.0.0(b@file:../../b.tgz)' }, d: { specifier: 'file:vendor/d.tgz', version: 'file:vendor/d.tgz' },
    } } },
    packages: { 'b@file:../../b.tgz': { resolution: { tarball: 'file:../../b.tgz' } }, 'e@file:../e': { resolution: { directory: '../e', type: 'directory' } } },
    snapshots: { 'c@1.0.0(b@file:../../b.tgz)': { dependencies: { b: 'file:../../b.tgz' } } },
  }, '/v/dsh/profiles')
  assert.deepEqual(lock, {
    importers: { '.': { dependencies: {
      a: { specifier: 'link:../a', version: 'link:/v/dsh/a' }, b: { specifier: 'file:/b', version: 'file:/v/b b.tgz(a@1.0.0)' },
      c: { specifier: '^1', version: '1.0.0(b@file:/v/b.tgz)' }, d: { specifier: 'file:vendor/d.tgz', version: 'file:vendor/d.tgz' },
    } } },
    packages: { 'b@file:/v/b.tgz': { resolution: { tarball: 'file:/v/b.tgz' } }, 'e@file:/v/dsh/e': { resolution: { directory: '../e', type: 'directory' } } },
    snapshots: { 'c@1.0.0(b@file:/v/b.tgz)': { dependencies: { b: 'file:/v/b.tgz' } } },
  })
})

const secret = 'npm_abcdefghijklmnopqrstuvwxyz0123456789'
const failing = (text, code = 1) => (_, f) => ({ profile, dshHome }) => {
  const dshBin = join(f.dir, 'fake-dsh.mjs')
  write(dshBin, `process.stderr.write(${JSON.stringify(text)}); process.exitCode = ${code}`)
  installOffline({ dshBin, profile, dshHome })
}
for (const [name, code, setup, detail, items] of [
  ['an install with no cached package', 'plugin-not-cached',
    failing(`GET https://user:${secret}@registry.example.invalid/x?token=${secret}\n ERR_PNPM_NO_OFFLINE_TARBALL  A package is missing from the store. `
      + 'It may be downloaded from https://codeload.github.com/example/hosted-dsh/tar.gz/abc123.\n'),
    'ERR_PNPM_NO_OFFLINE_TARBALL', [`${HOSTED}@2.0.0`]],
  ['an install DSH refuses for a plugin', 'plugin-refused',
    failing(`dsh: to accept the risk, run: dsh plugin --profile automagik-web allow-version ${RELEASE}@1.2.3 --dsh-version 0.3.0-rc.2 --accept-risk\n`),
    undefined, [`${RELEASE}@1.2.3`]],
  ['an install that fails some other way', 'install-failed', failing(`Authorization: Bearer ${secret}\n`)],
  ['an install that stops at a full disk', 'disk-full', failing('ENOSPC: no space left on device, write\n'), 'ENOSPC'],
  ['an install that leaves the old plugins', 'install-incomplete', () => () => {}, undefined, ['@automagik/bots-dsh']],
  ['an added plugin that comes back changed', 'added-plugin-changed', (_, f) => args => {
    installs(f.next)(args)
    write(join(args.profile, 'node_modules', HOSTED, 'package.json'), JSON.stringify({ name: HOSTED, version: '9.9.9' }))
  }, undefined, [HOSTED]],
  ['an added plugin that is not installed', 'added-plugin-missing', (_, f) => {
    rmSync(join(f.target, 'node_modules', LOCAL), { recursive: true })
    return () => assert.fail('reached the installer')
  }, undefined, [LOCAL]],
  ['a patch that is not YAML', 'patch-unmergeable', (_, f) => {
    write(join(f.target, 'cordis.patch.yml'), `- id: [ ${secret}\n`)
    return () => assert.fail('reached the installer')
  }],
  ['an edit during the update', 'profile-changed', (_, f) => args => {
    installs(f.next)(args)
    writeFileSync(join(f.target, 'cordis.patch.yml'), upgraded + '# late\n')
  }],
]) test(`${name} rolls back with the reason ${code}`, async t => {
  const f = await customServer(t)
  const install = setup(t, f)
  const { result } = await start(f, f.next, { install, check: whole })
  assert.equal(result, 'update-rolled-back')
  const { rollback } = status(f)
  assert.equal(rollback.code, code)
  assert.ok(rollback.reason && rollback.step)
  assert.equal(rollback.detail, detail)
  if (items) assert.ok(items.every(item => rollback.items.includes(item)), JSON.stringify(rollback))
  else assert.equal(rollback.items, undefined)
  const { update } = await health(f)
  assert.deepEqual(update.rollback, rollback)
  for (const text of [JSON.stringify(status(f)), JSON.stringify(update)]) {
    assert.ok(!text.includes(secret) && !text.includes(f.dir) && !text.includes('accept-risk'), text)
  }
  assert.deepEqual(leftovers(f), [])
})

const INSTALL_LOG = 'automagik-server-install.log'
const savedLog = f => readFileSync(join(f.dshHome, INSTALL_LOG), 'utf8')
test('a failed install leaves its redacted output beside the status, for the owner only', async t => {
  const f = await customServer(t)
  await start(f, f.next, { check: whole, install: failing(`fetch https://user:${secret}@registry.example.invalid/\nlast words\n`)(t, f) })
  assert.match(savedLog(f), /last words/)
  assert.ok(!savedLog(f).includes(secret))
  assert.equal(statSync(join(f.dshHome, INSTALL_LOG)).mode & 0o777, 0o600)
})

test('the saved log is a new file: a link that takes its place during the install is not written through', async t => {
  const f = await customServer(t), other = join(f.dir, 'other'), fail = failing('last words\n')(t, f)
  write(other, 'not ours')
  await start(f, f.next, { check: whole, install: args => {
    symlinkSync(other, join(f.dshHome, INSTALL_LOG))
    fail(args)
  } })
  assert.equal(readFileSync(other, 'utf8'), 'not ours')
  assert.equal(status(f).rollback.code, 'install-failed')
})

test('the saved install output holds no URL, no credential and nothing after a path', async t => {
  const f = await customServer(t), hidden = 'a1b2c3d4'.repeat(8)
  const lines = [
    [`GET https://bucket.example.invalid/p.tgz?X-Amz-Credential=${hidden}%2Fus-east-1&X-Amz-Signature=${hidden} - 403`, 'GET https://<redacted> - 403'],
    [`GET https://registry.example.invalid/${hidden}/@example/tool/-/tool-1.0.0.tgz: 404`, 'GET https://<redacted> 404'],
    ['connect postgres://hidden:hid/den@db.example.invalid/x failed', 'connect postgres://<redacted> failed'],
    ['cookie: session=hidden; theme=hidden too', 'cookie: <redacted>'], ['"Set-Cookie": "id=hidden"', '"Set-Cookie: <redacted>'],
    ['npm_config_registry_auth: hidden words', 'npm_config_registry_auth: <redacted>'],
    ['a session=hidden and pass="hidden words" b', 'a session=<redacted> and pass=<redacted> b'], ["pass='hidden words", 'pass=<redacted>'],
    ['X-Api-Key: hidden', 'X-Api-Key: <redacted>'], ['npm_config_key: hidden', 'npm_config_key: <redacted>'],
    [`found ${hidden} here`, 'found <redacted> here'],
    ["ENOENT: no such file or directory, open '/data/workspace/Hidden Client (old)/plugin/package.json'", "ENOENT: no such file or directory, open '<path>"],
    ['ENOENT: no such file or directory, open /data/workspace/Hidden Client (old)/plugin/package.json', 'ENOENT: no such file or directory, open <path>'],
    [`ERR_PNPM_LINKED_PKG_DIR_NOT_FOUND link:${f.local}: not found`, 'ERR_PNPM_LINKED_PKG_DIR_NOT_FOUND <path>'],
    ['    at open (file:///srv/hidden/x.mjs:1:2)', '    at open (<path>'], ['linked ~/hidden/x', 'linked <path>'], ['linked ~hidden/x', 'linked <path>'],
    ['open //data/hidden client/x', 'open <path>'], ['clone git+file:///data/hidden client/x', 'clone git+<path>'], ['from ../../hidden client/x', 'from <path>'],
    ['open /data/hidden client/x\r', 'open <path>'], ['token\x1b[39m: hidden', 'token: <redacted>'],
    ['rename ./hidden client/x', 'rename <path>'], ['node_modules/.pnpm/x@file+data+workspace+hidden/node_modules/x', 'node_modules/.pnpm/x@<path>'],
    [`${LOCAL}@1.0.0 needs dsh >=0.2.2-rc.2 <0.3.0-0; a/b.js failed 3 / 4`, `${LOCAL}@1.0.0 needs dsh >=0.2.2-rc.2 <0.3.0-0; a/b.js failed 3 / 4`],
  ]
  await start(f, f.next, { check: whole, install: failing(`${lines.map(([line]) => line).join('\n')}\n`)(t, f) })
  const saved = savedLog(f).split('\n')
  for (const [index, [, expected]] of lines.entries()) assert.equal(saved[index], expected)
  assert.ok(!savedLog(f).includes(hidden) && !savedLog(f).includes(f.dir) && !/hidden/i.test(savedLog(f)), savedLog(f))
})

for (const [name, line] of [['short paths', '/a\n'], ['short values', 'a=b '.repeat(20) + '\n'], ['letters of two bytes', 'é'.repeat(99) + '\n']]) {
  test(`the saved log stays under 64 KiB after it is redacted: many ${name}`, async t => {
    const f = await customServer(t)
    await start(f, f.next, { check: whole, install: failing(line.repeat(40_000))(t, f) })
    const { size } = statSync(join(f.dshHome, INSTALL_LOG))
    assert.ok(size > 60 * 1024 && size <= 64 * 1024, `${size}`)
  })
}

test('a long install log is cut at a line, so half a token never outlives its redaction', async t => {
  const f = await customServer(t)
  const tail = `${'x'.repeat(99)}\n`.repeat(655) // The cut falls inside the token on the line before.
  await start(f, f.next, { check: whole, install: failing(`fetch https://user:${secret}@registry.example.invalid/\n${tail}`)(t, f) })
  assert.match(savedLog(f), /^x{99}\n/)
  assert.doesNotMatch(savedLog(f), /registry\.example/)
})

const backups = f => existsSync(join(f.dshHome, 'backups')) ? readdirSync(join(f.dshHome, 'backups')) : []
test('failed updates leave no backup and one bounded log, however many and whatever the cause', async t => {
  const f = await customServer(t), before = bytes(f.target), flood = failing(`${'word '.repeat(19)}\n`.repeat(4_000))(t, f)
  const swapBlocked = `${f.target}.image-previous`
  const causes = {
    'install-failed': { install: flood, check: whole },
    'profile-unloadable': { check: async () => { throw new ProfileUnloadable() } },
    'install-incomplete': { install: () => {}, check: whole },
    'disk-full': { install: () => { throw Object.assign(new Error('write'), { code: 'ENOSPC' }) }, check: whole },
    'profile-changed': { check: whole, install: args => {
      installs(f.next)(args)
      utimesSync(join(f.target, 'cordis.patch.yml'), new Date(), new Date())
    } },
    // The last step before the live profile moves: its place aside is taken.
    'update-failed': { check: whole, install: args => {
      installs(f.next)(args)
      write(join(swapBlocked, 'taken'), '')
    } },
  }
  for (let round = 0; round < 3; round++) for (const [code, options] of Object.entries(causes)) {
    assert.equal((await start(f, f.next, options)).result, 'update-rolled-back', code)
    rmSync(swapBlocked, { recursive: true, force: true })
    assert.equal(status(f).rollback.code, code)
    assert.deepEqual(bytes(f.target), before)
    assert.deepEqual([backups(f), leftovers(f)], [[], []], code)
    if (code === 'install-failed') assert.ok(savedLog(f).length > 1_000 && savedLog(f).length <= 64 * 1024)
  }
  assert.equal((await start(f, f.next, { check: whole })).result, 'updated')
  assert.equal(backups(f).length, 1)
  assert.equal(existsSync(join(f.dshHome, INSTALL_LOG)), false, 'the log is of an attempt that no longer matters')
})

/** Run one start with a file operation replaced, as a disk that refuses it would. */
async function startWith(t, f, method, replacement, options) {
  const real = fs[method]
  t.mock.method(fs, method, (...args) => replacement(real, ...args))
  syncBuiltinESMExports()
  try { return await start(f, f.next, { check: whole, install: installs(f.next), ...options }) }
  finally { fs[method].mock.restore(); syncBuiltinESMExports() }
}

test('a disk the copies filled still gets the reason: they go before the status is written', async t => {
  const f = await customServer(t), before = bytes(f.target)
  const full = () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }) }
  const copies = () => [f.dshHome, join(f.dshHome, 'backups')].some(dir => existsSync(dir) && readdirSync(dir).some(name => name.startsWith('.image-update-')))
  const { result } = await startWith(t, f, 'writeFileSync', (real, path, ...rest) =>
    String(path).startsWith(join(f.dshHome, FOLLOW_STATUS)) && copies() ? full() : real(path, ...rest), { install: full })
  assert.equal(result, 'update-rolled-back')
  assert.equal(status(f).rollback.code, 'disk-full')
  const report = await health(f)
  assert.deepEqual([report.healthy, report.reason, report.update.rollback.code], [false, 'update-rolled-back', 'disk-full'])
  assert.deepEqual([bytes(f.target), backups(f), leftovers(f)], [before, [], []])
})

test('a new profile that cannot take its place leaves the old one in it, in the same start', async t => {
  const f = await customServer(t), before = bytes(f.target)
  let refused = 0
  const { result } = await startWith(t, f, 'renameSync', (real, from, to) => {
    if (to === f.target && String(from).includes('.image-update-')) {
      refused++
      throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' })
    }
    return real(from, to)
  })
  assert.equal(refused, 1)
  assert.equal(result, 'update-rolled-back')
  assert.deepEqual([status(f).rollback.code, status(f).rollback.detail], ['update-failed', 'EIO'])
  assert.deepEqual([bytes(f.target), backups(f), leftovers(f), existsSync(`${f.target}.image-previous`)], [before, [], [], false])
})

/** Profiles a start or an owner would find that a delete left half done. */
const halves = f => [`${f.target}.image-previous`, ...backups(f).filter(name => !name.startsWith('.image-update-')).map(name => join(f.dshHome, 'backups', name, 'automagik-web'))]
  .filter(path => existsSync(path) && !existsSync(join(path, 'package.json')))
for (const [name, prepare] of [
  ['after the swap', () => {}],
  ['while the next start finishes a swap', async f => {
    const old = join(f.dir, 'old-profile')
    cpSync(f.target, old, { recursive: true, verbatimSymlinks: true })
    await start(f, f.next, { check: whole })
    renameSync(old, `${f.target}.image-previous`)
  }],
  ['when the swap fails', async (f, install) => install(args => write(join(`${f.target}.image-previous`, 'taken'), ''))],
]) test(`a kill inside a delete ${name} never leaves half a profile where a start or its owner looks`, async t => {
  const f = await customServer(t)
  let extra = () => {}
  await prepare(f, change => { extra = change })
  // What a kill in the middle of a recursive delete leaves: package.json is gone, the rest is there.
  const real = fs.rmSync
  t.mock.method(fs, 'rmSync', (path, options) => {
    if (![f.dshHome, join(f.dshHome, 'backups'), dirname(f.target)].includes(dirname(path)) || !options?.recursive) return real(path, options)
    for (const at of ['', 'automagik-web', 'profiles/automagik-web']) real(join(path, at, 'package.json'), { force: true })
    throw new Error('killed')
  })
  syncBuiltinESMExports()
  try {
    await start(f, f.next, { check: whole, install: args => { installs(f.next)(args); extra(args) } })
      .catch(error => assert.equal(error.message, 'killed'))
  } finally { fs.rmSync.mock.restore(); syncBuiltinESMExports() }
  if (extra.length) rmSync(`${f.target}.image-previous`, { recursive: true, force: true })
  assert.deepEqual(halves(f), [])
  assert.match((await start(f, f.next, { check: whole })).result, /^(?:matching-image|updated)$/)
  assert.deepEqual([leftovers(f), existsSync(`${f.target}.image-previous`), halves(f)], [[], false, []])
  assert.equal((await start(f, f.old, { check: whole })).result, 'newer-than-image')
})

for (const [name, damage] of [
  ['its package.json', previous => rmSync(join(previous, 'package.json'))], ['its marker', previous => rmSync(join(previous, 'automagik-server-profile'))],
  ['everything but its modules', previous => { for (const file of readdirSync(previous)) if (file !== 'node_modules') rmSync(join(previous, file), { recursive: true }) }],
  ['every file', previous => { rmSync(previous, { recursive: true }); mkdirSync(previous) }],
]) test(`a server that an older image left with half an old profile starts again: gone is ${name}`, async t => {
  const f = await customServer(t), previous = `${f.target}.image-previous`, old = join(f.dir, 'old-profile')
  cpSync(f.target, old, { recursive: true, verbatimSymlinks: true })
  await start(f, f.next, { check: whole })
  const live = bytes(f.target)
  for (const [img, expected] of [[f.next, 'matching-image'], [f.old, 'newer-than-image']]) {
    cpSync(old, previous, { recursive: true, verbatimSymlinks: true })
    damage(previous)
    assert.equal((await start(f, img, { check: whole })).result, expected)
    assert.deepEqual([existsSync(previous), leftovers(f)], [false, []])
    assert.deepEqual(bytes(f.target), live)
  }
})

test('half an old profile is no reason to trust a live one that is missing or incomplete', async t => {
  const f = await customServer(t), previous = `${f.target}.image-previous`, old = join(f.dir, 'old-profile')
  cpSync(f.target, old, { recursive: true, verbatimSymlinks: true })
  await start(f, f.next, { check: whole })
  cpSync(old, previous, { recursive: true, verbatimSymlinks: true })
  rmSync(join(previous, 'package.json'))
  write(join(f.target, 'node_modules', PLUGINS[0], 'package.json'), JSON.stringify({ name: PLUGINS[0], version: '3.193.2' }))
  await assert.rejects(start(f, f.next, { check: whole }), /Incomplete image profile swap/)
  renameSync(f.target, join(f.dir, 'aside'))
  await assert.rejects(start(f, f.next, { check: whole }), /Unsupported previous image profile/)
  assert.ok(existsSync(previous), 'nothing is deleted while it may be needed')
})

for (const [name, block] of [
  ['is a file', path => write(path, 'mine')],
  ['cannot be read', path => { mkdirSync(path); chmodSync(path, 0) }],
]) test(`a backups folder that ${name} stops no start: only an update, with the reason`, { skip: process.getuid?.() === 0 && 'root reads everything' }, async t => {
  const f = await customServer(t), path = join(f.dshHome, 'backups'), before = bytes(f.target)
  block(path)
  try {
    assert.equal((await start(f, f.old, { check: whole })).result, 'matching-image')
    assert.equal((await start(f, f.next, { check: whole })).result, 'update-rolled-back')
  } finally { chmodSync(path, 0o700) }
  assert.equal(status(f).rollback.code, 'copy-failed')
  assert.match(status(f).rollback.step, /backups/)
  assert.deepEqual([bytes(f.target), leftovers(f)], [before, []])
})

const killed = `
import { writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
const [follow, options, entered] = process.argv.slice(1).map(JSON.parse)
const { followImage } = await import(follow)
await followImage({ ...options, install: async () => { writeFileSync(entered, ''); await delay(60_000) } })
`
test('a start killed during the install changes nothing, and the next start finishes and clears its copy', async t => {
  const f = await customServer(t), before = bytes(f.target)
  const entered = join(f.dir, 'entered')
  const child = spawn(process.execPath, ['--input-type=module', '-e', killed,
    ...[new URL('../profile-follow.mjs', import.meta.url).href, { dshHome: f.dshHome, ...f.next }, entered].map(v => JSON.stringify(v))],
  { stdio: 'ignore' })
  const closed = new Promise(resolve => child.once('close', resolve))
  t.after(() => child.kill('SIGKILL'))
  const deadline = Date.now() + 20_000
  while (!existsSync(entered)) {
    assert.ok(Date.now() < deadline, 'the install did not start')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  child.kill('SIGKILL')
  await closed
  assert.deepEqual(bytes(f.target), before)
  assert.equal(leftovers(f).length, 1, 'the kill left the staged copy')
  assert.deepEqual(backups(f).filter(name => !name.startsWith('.image-update-')), [], 'and no backup that looks like one')
  write(join(f.dshHome, '.image-update-note'), "not a folder, so not the updater's")
  assert.equal((await start(f, f.next, { check: whole })).result, 'updated')
  assert.deepEqual(leftovers(f), ['.image-update-note'])
  assert.equal(backups(f).length, 1, "only the finished update's")
  assert.deepEqual(addedVersions(f), added)
})

test('a start stopped inside the swap puts the old profile back, and the next one updates it', async t => {
  const f = await customServer(t)
  renameSync(f.target, `${f.target}.image-previous`)
  assert.equal((await start(f, f.next, { check: whole })).result, 'updated')
  assert.equal(existsSync(`${f.target}.image-previous`), false)
  assert.deepEqual(addedVersions(f), added)
  assert.equal((await start(f, f.next, { check: whole })).result, 'matching-image')
})

test('a start stopped inside the swap is whole again on the previous image', async t => {
  const f = await customServer(t), before = bytes(f.target)
  renameSync(f.target, `${f.target}.image-previous`)
  assert.equal((await start(f, f.old, { check: whole })).result, 'matching-image')
  assert.deepEqual(bytes(f.target), before)
  assert.equal((await health(f, f.old)).healthy, true)
})

test('going back keeps the newer profile and says so; the backup returns the old one', async t => {
  const f = await customServer(t), before = bytes(f.target)
  assert.equal((await start(f, f.next, { check: whole })).result, 'updated')
  const after = bytes(f.target)
  assert.equal((await start(f, f.old, { check: whole })).result, 'newer-than-image')
  assert.deepEqual(bytes(f.target), after)
  assert.equal((await health(f, f.old)).healthy, false)

  const [stamp] = readdirSync(join(f.dshHome, 'backups'))
  rmSync(f.target, { recursive: true })
  cpSync(join(f.dshHome, 'backups', stamp, 'automagik-web'), f.target, { recursive: true, verbatimSymlinks: true })
  assert.deepEqual(bytes(f.target), before)
  assert.equal((await start(f, f.old, { check: whole })).result, 'matching-image')
  assert.equal(status(f).whole, true)
  assert.equal((await health(f, f.old)).healthy, true)
})

test('health tells a refused update from a failed repair: only the first leaves a profile the old image takes', async t => {
  const f = await customServer(t), workspace = join(f.target, 'pnpm-workspace.yaml')
  const versions = async () => {
    const { healthy, reason, image, plugins, update } = await health(f)
    assert.deepEqual([healthy, reason, update.result], [false, 'update-rolled-back', 'update-rolled-back'])
    return [image.version, ...new Set(Object.values(plugins))]
  }
  await start(f, f.next, { check: whole, install: failing('no\n')(t, f) })
  assert.deepEqual(await versions(), ['3.207.2', '3.193.2'])
  assert.equal((await start(f, f.old, { check: whole })).result, 'matching-image')

  assert.equal((await start(f, f.next, { check: whole })).result, 'updated')
  rmSync(workspace, { force: true })
  mkdirSync(workspace)
  assert.equal((await start(f, f.next, { check: whole })).result, 'update-rolled-back')
  assert.deepEqual(await versions(), ['3.207.2', '3.207.2'])
  assert.equal((await start(f, f.old, { check: whole })).result, 'newer-than-image')
})

test('health repeats only a current, well-formed update report', async t => {
  const f = await customServer(t)
  await start(f, f.next, { check: async () => ({ ...await whole(), skippedPlugins: [releaseOff] }) })
  assert.deepEqual((await health(f)).update.skippedPlugins, [releaseOff])
  assert.equal(Object.hasOwn(await health(f, f.next, { AUTOMAGIK_GATE_ENABLED: '1' }), 'update'), false, 'the gate cannot read the DSH home')

  const good = status(f), path = join(f.dshHome, FOLLOW_STATUS)
  write(path, JSON.stringify({ ...good, dsh: `v ${secret}`, extra: secret, keptRows: [secret.repeat(9), 'web'],
    skippedPlugins: [{ ...releaseOff, note: secret }, { name: `../${secret}` }, null],
    rollback: { code: 'install-failed', reason: secret, step: secret, detail: secret, items: [f.dir] } }))
  const { update } = await health(f)
  assert.deepEqual(update.skippedPlugins, [releaseOff])
  assert.deepEqual(update.keptRows, ['web'])
  assert.ok(!JSON.stringify(update).includes(secret) && !JSON.stringify(update).includes(f.dir), JSON.stringify(update))

  write(path, JSON.stringify(good))
  addPlugin(f.target, '@example/later', { version: '1.0.0', spec: 'https://example.invalid/later.tgz', dsh: '*' })
  assert.notEqual(packageHash(f.target), good.packageSha256)
  assert.equal(Object.hasOwn(await health(f), 'update'), false, 'the report was made before this plugin')
})

test('the startup log says in words what the status file holds', () => {
  assert.deepEqual(reportLines({ whole: true, dsh: '0.3.0-rc.2', skippedPlugins: [], brokenPresets: [], keptRows: [] }), [])
  assert.deepEqual(reportLines(undefined), [])
  const [rollback, off, gone, main, preset, kept] = reportLines({
    whole: false, dsh: '0.3.0-rc.2', keptRows: ['web', 'preset-ptc'], defaultPresetBroken: true,
    skippedPlugins: [releaseOff, { name: '@example/gone-dsh', version: null, reason: 'not-installed' }],
    brokenPresets: [{ preset: 'preset-team', tools: ['@example/tool'], step: 'Replace it.' }],
    rollback: { code: 'install-failed', reason: 'It failed.', step: 'Try again.', items: ['@example/a'], detail: 'ERR_PNPM_X' },
  })
  assert.equal(rollback, 'update not applied (install-failed): It failed. Try again. [@example/a; ERR_PNPM_X]')
  assert.equal(off, `plugin off: ${RELEASE} 1.2.3 needs DSH ${OLD_DSH}; this image has 0.3.0-rc.2`)
  assert.equal(gone, 'plugin off: @example/gone-dsh is not installed')
  assert.equal(main, 'the default Bot preset cannot start: every chat made without naming another preset fails, normally the main Bot\'s too')
  assert.equal(preset, 'Bot preset cannot start: preset-team needs @example/tool, which is not installed. Replace it.')
  assert.equal(kept, 'kept as this profile has them, not as the image ships them: web, preset-ptc')
  assert.deepEqual(reportLines({ whole: false, dsh: null, skippedPlugins: [], brokenPresets: [] }), ['this DSH cannot read the profile, so the server cannot start'])
  const unnamed = { brokenPresets: [{ preset: null, tools: ['@example/tool'], step: 'Replace it.' }], defaultPresetBroken: false }
  assert.deepEqual(reportLines(unnamed), ['Bot preset cannot start: one without a plain id needs @example/tool, which is not installed. Replace it.'])
  assert.match(reportLines({ brokenPresets: [{ preset: null, tools: [], step: 'Choose one.' }] })[0], /: the default one is missing or switched off/)
  assert.deepEqual(reportLines({ whole: null }), ['could not check which plugins and Bot presets this DSH will load'])
})

test('every rollback code is in the README, and none tells the owner to accept a version risk', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  for (const code of rollbackCodes) assert.ok(readme.includes(`\`${code}\``), code)
  for (const gone of ['preset-tool-missing', 'interrupted']) assert.ok(!rollbackCodes.includes(gone) && !readme.includes(`\`${gone}\``), gone)
  assert.doesNotMatch(readFileSync(new URL('../profile-report.mjs', import.meta.url), 'utf8'), /accept-risk|allow-version/)
})

test('the check follows DSH: a granted version loads, a switched-off row is not missed, a custom row is', { skip }, async t => {
  const f = await customServer(t)
  const appBoot = await loadAppBoot()
  const get = () => checkProfile({ appBoot, installAnchor, profile: f.target, dshHome: f.dshHome, cwd: f.dir, env: {} })
  assert.ok((await get()).skippedPlugins.some(({ name }) => name === RELEASE))
  write(join(f.target, 'compatibility.json'), JSON.stringify({ [`${RELEASE}@1.2.3`]: ['0.3.0-rc.2'] }))
  assert.ok(!(await get()).skippedPlugins.some(({ name }) => name === RELEASE))

  const row = (id, name, rest = '') => `- insert:\n    - id: ${id}\n      name: '${name}'\n${rest}`
  write(join(f.target, 'cordis.patch.yml'), upgraded +
    row('gone', '@example/gone-dsh') + row('off', '@example/off-dsh', '      disabled: true\n') +
    row('mac', '@example/mac-dsh', "      disabled: !!js process.platform !== 'win32'\n") +
    OWNER_PRESET.replace("name: '@deepseek-ai/dsh-tool-office'", "$&\n            disabled: true"))
  const { skippedPlugins, brokenPresets } = await get()
  assert.deepEqual(skippedPlugins.filter(({ name }) => name.startsWith('@example/')),
    [{ name: '@example/gone-dsh', version: null, reason: 'not-installed' }])
  assert.deepEqual(brokenPresets, [])

  write(join(f.target, 'node_modules', LOCAL, 'package.json'), JSON.stringify({ name: LOCAL, version: '1.0.0', engines: { dsh: OLD_DSH } }))
  assert.ok((await get()).skippedPlugins.some(({ name }) => name === LOCAL), 'a plugin only a custom row loads')
  write(join(f.target, 'compatibility.json'), JSON.stringify({ [`${LOCAL}@1.0.0`]: ['0.3.0-rc.2'] }))
  assert.ok(!(await get()).skippedPlugins.some(({ name }) => name === LOCAL), 'and the version its owner accepted for it')

  write(join(f.target, 'cordis.patch.yml'), '- insert: 7\n  id: [\n')
  await assert.rejects(get(), ProfileUnloadable)
})

test('a fault of the check itself is not a fault of the profile', async t => {
  const f = await customServer(t)
  for (const error of [new TypeError('appBoot.renamed is not a function'), Object.assign(new Error('EIO'), { code: 'EIO', syscall: 'read' })]) {
    const appBoot = { loadProfile() { throw error } }
    await assert.rejects(checkProfile({ appBoot, installAnchor, profile: f.target, dshHome: f.dshHome, cwd: f.dir, env: {} }),
      thrown => thrown === error)
  }
})

test('the check leaves the profile it reads untouched', { skip }, async t => {
  const f = await customServer(t), before = bytes(f.target)
  chmodSync(f.target, 0o755)
  const listing = readdirSync(f.target).sort()
  await checkProfile({ appBoot: await loadAppBoot(), installAnchor, profile: f.target, dshHome: f.dshHome, cwd: f.dir, env: {} })
  assert.deepEqual(bytes(f.target), before)
  assert.deepEqual(readdirSync(f.target).sort(), listing)
})
