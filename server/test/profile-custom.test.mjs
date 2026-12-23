import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, cpSync, existsSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { healthReport } from '../healthcheck.mjs'
import { checkProfile, ProfileUnloadable } from '../profile-check.mjs'
import { installOffline } from '../profile-follow.mjs'
import { anchorLocalPlugins, readLock } from '../profile-lock.mjs'
import { reportLines, rollbackCodes } from '../profile-report.mjs'
import { FOLLOW_STATUS, packageHash } from '../profile-state.mjs'
import { PLUGINS } from '../plugin-payload.mjs'
import { addPlugin, CUSTOM_ROWS, customServer, HOSTED, installAnchor, installs, json, loadAppBoot, LOCAL, live, OLD_DSH,
  OWNER_PRESET, RELEASE, skip, start, upgraded, write } from './fixtures/custom-profile.mjs'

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
  // What is left of 0.2.2 in them is its `applyPatch: false`: kept, so named.
  assert.deepEqual(report.keptRows, ['preset-standard', 'preset-ptc', 'preset-cordis'])
})

test("an owner's preset that names a tool this DSH lacks refuses the update and says which one", { skip }, async t => {
  const f = await customServer(t, { patch: live + OWNER_PRESET }), before = bytes(f.target)
  for (const attempt of ['first', 'second']) {
    const refused = await start(f)
    assert.equal(refused.result, 'update-rolled-back', `${attempt} start`)
    assert.deepEqual(bytes(f.target), before)
    const { result, rollback } = status(f)
    assert.equal(result, 'update-rolled-back')
    assert.equal(rollback.code, 'preset-tool-missing')
    assert.deepEqual(rollback.items, ['preset-team: @deepseek-ai/dsh-tool-office'])
    assert.ok(rollback.reason.length > 20 && rollback.step.length > 20)
    assert.deepEqual(leftovers(f), [])
    // The refused profile is still the old one, so this DSH loads none of the Automagik plugins that are on.
    const on = json(join(f.target, 'package.json')).dsh.profile.bundles.filter(name => PLUGINS.includes(name))
    assert.ok(on.includes('@automagik/bots-dsh'))
    assert.equal(status(f).whole, false)
    assert.deepEqual(on.filter(name => !status(f).skippedPlugins.some(plugin => plugin.name === name)), [])
  }
  const report = await health(f)
  assert.equal(report.healthy, false)
  assert.equal(report.reason, 'update-rolled-back')
  assert.equal(report.update.rollback.code, 'preset-tool-missing')

  // The updater cannot bring the old DSH back. The previous image can, on the volume as the refusal left it.
  assert.equal((await start(f, f.old, { check: whole })).result, 'matching-image')
  assert.equal((await health(f, f.old)).healthy, true)

  write(join(f.target, 'cordis.patch.yml'), live + OWNER_PRESET.replaceAll('tool-office', 'tool-document'))
  assert.equal((await start(f)).result, 'updated')
  assert.equal(status(f).rollback, undefined)
})

test('a server an older image already updated with a broken preset says so on its next start', { skip }, async t => {
  const f = await customServer(t, { patch: live + OWNER_PRESET })
  assert.equal((await start(f, f.next, { check: null })).result, 'updated')
  assert.equal(Object.hasOwn(status(f), 'whole'), false)
  assert.equal((await start(f)).result, 'matching-image')
  assert.equal(status(f).whole, false)
  assert.deepEqual(status(f).brokenPresets, [{ preset: 'preset-team', tools: ['@deepseek-ai/dsh-tool-office'] }])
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
    packages: { 'b@file:/v/b.tgz': { resolution: { tarball: 'file:/v/b.tgz' } }, 'e@file:/v/dsh/e': { resolution: { directory: '/v/dsh/e', type: 'directory' } } },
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
    failing(`GET https://user:${secret}@registry.example.invalid/x?token=${secret}\n ERR_PNPM_NO_OFFLINE_TARBALL  A package is missing\n`),
    'ERR_PNPM_NO_OFFLINE_TARBALL'],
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

test('a failed install leaves its redacted output beside the backup, for the owner only', async t => {
  const f = await customServer(t)
  await start(f, f.next, { check: whole, install: failing(`fetch https://user:${secret}@registry.example.invalid/\nlast words\n`)(t, f) })
  const [stamp] = readdirSync(join(f.dshHome, 'backups'))
  const log = join(f.dshHome, 'backups', stamp, 'install.log')
  assert.match(readFileSync(log, 'utf8'), /last words/)
  assert.ok(!readFileSync(log, 'utf8').includes(secret))
  assert.equal(statSync(log).mode & 0o777, 0o600)
})

test('a long install log is cut at a line, so half a token never outlives its redaction', async t => {
  const f = await customServer(t)
  const tail = `${'x'.repeat(99)}\n`.repeat(655) // The cut falls inside the token on the line before.
  await start(f, f.next, { check: whole, install: failing(`fetch https://user:${secret}@registry.example.invalid/\n${tail}`)(t, f) })
  const [stamp] = readdirSync(join(f.dshHome, 'backups'))
  const log = readFileSync(join(f.dshHome, 'backups', stamp, 'install.log'), 'utf8')
  assert.match(log, /^x{99}\n/)
  assert.doesNotMatch(log, /registry\.example/)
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
  write(join(f.dshHome, '.image-update-note'), "not a folder, so not the updater's")
  assert.equal((await start(f, f.next, { check: whole })).result, 'updated')
  assert.deepEqual(leftovers(f), ['.image-update-note'])
  assert.deepEqual(addedVersions(f), added)
})

test('a start stopped inside the swap puts the old profile back, says so, and the next one updates', async t => {
  const f = await customServer(t), before = bytes(f.target)
  renameSync(f.target, `${f.target}.image-previous`)
  assert.equal((await start(f, f.next, { check: whole })).result, 'update-rolled-back')
  assert.deepEqual(bytes(f.target), before)
  assert.equal(status(f).rollback.code, 'interrupted')
  assert.equal((await start(f, f.next, { check: whole })).result, 'updated')
  assert.equal(status(f).rollback, undefined)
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
  const [rollback, off, gone, preset, kept] = reportLines({
    whole: false, dsh: '0.3.0-rc.2', keptRows: ['web', 'preset-ptc'],
    skippedPlugins: [releaseOff, { name: '@example/gone-dsh', version: null, reason: 'not-installed' }],
    brokenPresets: [{ preset: 'preset-team', tools: ['@example/tool'] }],
    rollback: { code: 'install-failed', reason: 'It failed.', step: 'Try again.', items: ['@example/a'], detail: 'ERR_PNPM_X' },
  })
  assert.equal(rollback, 'update not applied (install-failed): It failed. Try again. [@example/a; ERR_PNPM_X]')
  assert.equal(off, `plugin off: ${RELEASE} 1.2.3 needs DSH ${OLD_DSH}; this image has 0.3.0-rc.2`)
  assert.equal(gone, 'plugin off: @example/gone-dsh is not installed')
  assert.equal(preset, 'Bot preset cannot start: preset-team needs @example/tool, which this image does not have')
  assert.equal(kept, 'kept as this profile has them, not as the image ships them: web, preset-ptc')
  assert.deepEqual(reportLines({ whole: false, dsh: null, skippedPlugins: [], brokenPresets: [] }), ['this DSH cannot read the profile, so the server cannot start'])
  assert.deepEqual(reportLines({ whole: null }), ['could not check which plugins and Bot presets this DSH will load'])
})

test('every rollback code is in the README, and none tells the owner to accept a version risk', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  for (const code of rollbackCodes) assert.ok(readme.includes(`\`${code}\``), code)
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
