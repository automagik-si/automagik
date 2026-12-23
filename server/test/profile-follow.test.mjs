import assert from 'node:assert/strict'
import fs, { chmodSync, closeSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { loadImageSupervisor, prepareImageLaunch, prepareImageVolume } from '../entrypoint.mjs'
import { followImage, installOffline } from '../profile-follow.mjs'
import { GATE_VIEW, PROFILE, profileDirOf } from '../lib.mjs'
import { compareRelease, EXTERNAL_PLUGINS, FOLLOW_STATUS, installedPlugins, markSeed,
  OPTIONAL_BUNDLE_PLUGINS, ownership, packageHash, profileState, readJson, SEED_MARKER } from '../profile-state.mjs'
import { materializePlugins, packPlugin, PLUGINS } from '../plugin-payload.mjs'
import { buildOfflineStore } from '../offline-store.mjs'
import { healthReport } from '../healthcheck.mjs'
import { readProfileState, writeProfileState } from '../gate-view.mjs'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { VOLUME_LOCK, withVolumeLock } from '../volume-lock.mjs'
import { parse, stringify } from 'yaml'
import { installSignedProfile } from './fixtures/signed-profile.mjs'

const original = JSON.parse(readFileSync(new URL('../profile/package.json', import.meta.url), 'utf8'))
const provider = '@automagik/vault-onepassword-dsh'
const write = (path, content) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, content) }
function image(root, release, names = PLUGINS, externalPlugins = {}) {
  const source = join(root, 'profile'), build = { automagik: release, revision: 'a'.repeat(40), plugins: Object.fromEntries(names.map(name => [name, release])) }
  const pkg = structuredClone(original)
  const lock = { lockfileVersion: '9.0', importers: { '.': { dependencies: {} } }, packages: {}, snapshots: {} }
  if (Object.keys(externalPlugins).length) build.externalPlugins = externalPlugins
  for (const [name, version] of Object.entries({ ...build.plugins, ...externalPlugins })) {
    const file = `automagik-${name.split('/')[1]}-${version}.tgz`
    pkg.dependencies[name] = `file:vendor/${file}`
    if (OPTIONAL_BUNDLE_PLUGINS.includes(name) || Object.hasOwn(externalPlugins, name)) {
      pkg.dsh.profile.bundles.push(name)
    }
    const dir = join(source, 'node_modules', ...name.split('/'))
    write(join(dir, 'package.json'), JSON.stringify({ name, version }))
    write(join(dir, 'main.js'), `export default ${JSON.stringify(version)}\n`)
    lock.importers['.'].dependencies[name] = { specifier: `file:vendor/${file}`, version: `file:vendor/${file}` }
    lock.packages[`${name}@file:vendor/${file}`] = { resolution: { integrity: 'sha512-AAAA', tarball: `file:vendor/${file}` }, version }
    lock.snapshots[`${name}@file:vendor/${file}`] = {}
  }
  write(join(source, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
  write(join(source, 'pnpm-lock.yaml'), stringify(lock))
  write(join(source, 'cordis.patch.yml'), '[]\n')
  write(join(source, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
  write(join(root, 'versions.json'), JSON.stringify(build))
  const store = join(root, 'offline-store'); mkdirSync(store, { recursive: true })
  return { source, build, store }
}
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'automagik-follow-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dshHome = join(dir, 'data', 'dsh'), old = image(join(dir, 'old'), '3.90.1'), next = image(join(dir, 'image'), '3.93.0')
  mkdirSync(dshHome, { recursive: true })
  return { dir, dshHome, old, next, target: profileDirOf(dshHome) }
}
const successful = source => ({ profile }) => cpSync(join(source, 'node_modules'), join(profile, 'node_modules'), { recursive: true })
const prepare = async (f, img = f.old, install = successful(img.source)) => followImage({ dshHome: f.dshHome, ...img, install })

test('first boot with a capable image creates the absent gate view and seeds before selecting supervision', async t => {
  const f = fixture(t), gateView = join(f.dir, 'data', GATE_VIEW)
  const bot = join(f.old.source, 'node_modules/@automagik/bots-dsh')
  const supervisor = join(bot, 'src/host/supervisor')
  write(join(supervisor, 'main.js'), 'export const IMAGE_HOST = 1; export function runSupervisor() {}')
  write(join(bot, 'package.json'), JSON.stringify({ version: f.old.build.automagik, type: 'module' }))
  cpSync(new URL('../../apps/bots-dsh/src/host/supervisor/store.js', import.meta.url), join(supervisor, 'store.js'))
  const host = await loadImageSupervisor(f.old.source, assert.fail)
  assert.ok(host)
  assert.equal(existsSync(f.target), false)
  assert.equal(existsSync(gateView), false)
  const release = await prepareImageVolume({ dshHome: f.dshHome, gateView, privateDirs: { DSH_HOME: f.dshHome } })
  t.after(release)
  assert.equal(statSync(gateView).mode & 0o777, 0o700)
  const seeded = await prepare(f)
  assert.equal(seeded.result, 'seeded')
  assert.equal(seeded.reason, 'matching-image')
  assert.deepEqual(prepareImageLaunch(host, seeded, f.dshHome, assert.fail), { host, code: 0 })
})

// Each child imports the real implementation. File barriers hold the first mutation
// open so the second process attempts the same volume while its peer is still active.
const childProgram = `
import fs from 'node:fs/promises';
import { existsSync, writeFileSync, appendFileSync, cpSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
const c = JSON.parse(process.argv[1]);
const wait = async () => { while (!existsSync(c.release)) await delay(10); };
if (c.holdSeed) {
  const cp = fs.cp;
  fs.cp = async (source, target, options) => {
    if (String(target).includes('.installing')) {
      writeFileSync(c.entered, String(target));
      await wait();
    }
    return cp(source, target, options);
  };
  syncBuiltinESMExports();
}
writeFileSync(c.called, 'called');
let result;
if (c.directSeed) {
  const { seedProfile } = await import(c.lib);
  result = await seedProfile(c.options);
} else {
  const { followImage } = await import(c.follow);
  result = await followImage({ ...c.options, install: async ({ profile }) => {
    appendFileSync(c.installs, 'install\\n');
    writeFileSync(c.entered, 'installing');
    await wait();
    cpSync(c.options.source + '/node_modules', profile + '/node_modules', { recursive: true });
  }});
}
console.log(JSON.stringify(result));
`
function startFollower(t, f, img, name, extra = {}) {
  const c = { follow: new URL('../profile-follow.mjs', import.meta.url).href, lib: new URL('../lib.mjs', import.meta.url).href,
    options: { dshHome: f.dshHome, ...img, release: img.build.automagik }, called: join(f.dir, `${name}-called`),
    entered: join(f.dir, `${name}-entered`), release: join(f.dir, 'release'), installs: join(f.dir, 'installs'), ...extra }
  const output = join(f.dir, `${name}-stdout`), errors = join(f.dir, `${name}-stderr`)
  const stdout = openSync(output, 'w'), stderr = openSync(errors, 'w')
  let child
  try {
    child = spawn(process.execPath, ['--input-type=module', '-e', childProgram, JSON.stringify(c)], { stdio: ['ignore', stdout, stderr] })
  } finally {
    closeSync(stdout); closeSync(stderr)
  }
  const done = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal,
    stdout: readFileSync(output, 'utf8'), stderr: readFileSync(errors, 'utf8') })))
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await done })
  return { ...c, child, done, result: async () => { const out = await done; assert.equal(out.code, 0, out.stderr); return JSON.parse(out.stdout) } }
}
async function waitFile(file) {
  const deadline = Date.now() + 5000
  while (!existsSync(file)) { assert.ok(Date.now() < deadline, `child did not reach ${file}`); await delay(10) }
}
const lockProbe = f => spawnSync('/usr/bin/flock', ['--nonblock', join(f.dshHome, VOLUME_LOCK), process.execPath, '-e', '']).status

// VOLUME_NO_LOCK: a second follower must wait and re-read the first follower's completed seed/update.
for (const fresh of [true, false]) test(`two processes serialize ${fresh ? 'fresh seeding' : 'an existing-volume upgrade'} and reuse the winner`, { timeout: 15000 }, async t => {
  const f = fixture(t)
  if (!fresh) await prepare(f)
  const first = startFollower(t, f, f.next, 'first', { holdSeed: fresh })
  await waitFile(first.entered)
  assert.equal(lockProbe(f), 1, 'the parent retains the kernel lease after its flock helper exits')
  const second = startFollower(t, f, f.next, 'second')
  await waitFile(second.called)
  await delay(100)
  assert.equal(second.child.exitCode, null, 'the competing follower waits for the entire mutation')
  writeFileSync(first.release, '')
  const a = await first.result(), b = await second.result()
  assert.equal(a.result, fresh ? 'seeded' : 'updated'); assert.equal(b.result, 'matching-image')
  assert.equal(a.seeded, fresh); assert.equal(b.seeded, false)
  assert.equal(packageHash(f.target), JSON.parse(readFileSync(join(f.target, SEED_MARKER))).packageSha256)
  assert.ok(Object.values(installedPlugins(f.target)).every(v => v === f.next.build.automagik))
  assert.equal(lockProbe(f), 0)
  if (!fresh) {
    assert.equal(readFileSync(first.installs, 'utf8'), 'install\n', 'only one offline install runs')
    assert.equal(readdirSync(join(f.dshHome, 'backups')).length, 1)
  }
})

// SEED_SHARED_STAGE: independent seed callers may never delete each other's temporary copy.
test('two independent seed processes use distinct stages and preserve a completed competing seed', { timeout: 15000 }, async t => {
  const f = fixture(t)
  const a = startFollower(t, f, f.next, 'a', { directSeed: true, holdSeed: true })
  await waitFile(a.entered)
  const b = startFollower(t, f, f.next, 'b', { directSeed: true, holdSeed: true })
  await waitFile(b.entered)
  assert.notEqual(readFileSync(a.entered, 'utf8'), readFileSync(b.entered, 'utf8'))
  writeFileSync(a.release, '')
  const results = await Promise.all([a.result(), b.result()])
  assert.equal(results.filter(r => r.seeded).length, 1)
  assert.equal(ownership(f.target, f.next.source).managed, true)
  assert.ok(Object.values(installedPlugins(f.target)).every(v => v === f.next.build.automagik))
  assert.deepEqual(readdirSync(join(f.dshHome, 'profiles')), ['automagik-web'])
})

test('a killed follower releases its kernel lease so another process can seed the volume', { timeout: 15000 }, async t => {
  const f = fixture(t), first = startFollower(t, f, f.next, 'killed', { holdSeed: true })
  await waitFile(first.entered); assert.equal(lockProbe(f), 1)
  first.child.kill('SIGKILL'); assert.equal((await first.done).signal, 'SIGKILL')
  assert.equal(lockProbe(f), 0)
  const next = startFollower(t, f, f.next, 'survivor')
  assert.equal((await next.result()).result, 'seeded')
  assert.equal(ownership(f.target, f.next.source).managed, true)
})

test('a failed mutation releases the lease without replacing its private lock inode', async t => {
  const f = fixture(t), file = join(f.dshHome, VOLUME_LOCK)
  let inode
  await assert.rejects(withVolumeLock(f.dshHome, () => {
    const info = statSync(file); inode = info.ino
    assert.equal(info.mode & 0o777, 0o600); assert.equal(lockProbe(f), 1)
    throw new Error('failed mutation')
  }), /failed mutation/)
  assert.equal(lockProbe(f), 0)
  await withVolumeLock(f.dshHome, () => assert.equal(statSync(file).ino, inode))
})

// FOLLOW_NO_BACKUP: starting installation without preserving the old package/lock loses recovery.
test('fresh seed records its package hash; a newer image installs in staging after a full backup', async t => {
  const f = fixture(t)
  assert.equal((await prepare(f)).seeded, true)
  const marker = JSON.parse(readFileSync(join(f.target, SEED_MARKER), 'utf8'))
  assert.equal(marker.packageSha256, packageHash(f.target)); assert.equal(marker.release, '3.90.1')
  write(join(f.target, 'cordis.patch.yml'), 'owner settings\n')
  write(join(f.target, 'vendor', 'owner-plugin.tgz'), 'owner archive\n')
  let backupPresent = false, calls = 0
  const beforePackage = readFileSync(join(f.target, 'package.json'), 'utf8'), beforeLock = readFileSync(join(f.target, 'pnpm-lock.yaml'), 'utf8')
  const upgraded = await prepare(f, f.next, async args => {
    calls++; assert.notEqual(args.profile, f.target)
    const backups = join(f.dshHome, 'backups'), stamps = readdirSync(backups)
    // Complete already, under a name that a failed or stopped attempt's cleanup knows.
    assert.equal(stamps.length, 1); assert.match(stamps[0], /^\.image-update-/)
    const backup = join(backups, stamps[0], 'automagik-web')
    backupPresent = existsSync(join(backup, 'package.json')) && existsSync(join(backup, 'pnpm-lock.yaml'))
    assert.equal(readFileSync(join(backup, 'package.json'), 'utf8'), beforePackage)
    assert.equal(readFileSync(join(backup, 'pnpm-lock.yaml'), 'utf8'), beforeLock)
    assert.equal(installedPlugins(backup)[PLUGINS[0]], '3.90.1')
    assert.equal(installedPlugins(f.target)[PLUGINS[0]], '3.90.1', 'live profile stays old during installation')
    successful(f.next.source)(args)
  })
  assert.ok(backupPresent); assert.equal(calls, 1); assert.equal(upgraded.result, 'updated')
  assert.match(readdirSync(join(f.dshHome, 'backups')).join(), /^\d{4}-\d\d-\d\dT[^,]+$/)
  assert.equal(upgraded.followsImage, true)
  assert.ok(Object.values(installedPlugins(f.target)).every(v => v === '3.93.0'))
  assert.equal(readFileSync(join(f.target, 'cordis.patch.yml'), 'utf8'), 'owner settings\n')
  assert.equal(JSON.parse(readFileSync(join(f.target, SEED_MARKER), 'utf8')).packageSha256, packageHash(f.target))
  assertInstallInputs(f.target)
  // VENDOR_ACCUMULATES: every update would leave the previous release's archives (~10 MB).
  const archives = PLUGINS.map(name => `automagik-${name.split('/')[1]}-3.93.0.tgz`)
  assert.deepEqual(readdirSync(join(f.target, 'vendor')).sort(), [...archives, 'owner-plugin.tgz'].sort())
  const backupVendor = join(f.dshHome, 'backups', readdirSync(join(f.dshHome, 'backups'))[0], 'automagik-web', 'vendor')
  assert.ok(readdirSync(backupVendor).includes('automagik-bots-dsh-3.90.1.tgz'), 'the backup keeps the old archives')
})

function assertInstallInputs(profile, names = PLUGINS) {
  const manifest = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))
  const lock = parse(readFileSync(join(profile, 'pnpm-lock.yaml'), 'utf8'))
  for (const name of names) {
    const bytes = readFileSync(join(profile, manifest.dependencies[name].slice(5)))
    assert.ok(gunzipSync(bytes).includes(Buffer.from('package/package.json')))
    assert.deepEqual(lock.packages[`${name}@${manifest.dependencies[name]}`].resolution, {
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`, tarball: manifest.dependencies[name],
    })
  }
}

for (const release of ['3.180.2', '3.181.0']) test(`follow upgrades a bundled external with core image ${release} while retaining workspace plugins`, async t => {
  const f = fixture(t)
  const [genie, canvas, channels] = EXTERNAL_PLUGINS
  const [locale] = OPTIONAL_BUNDLE_PLUGINS
  const names = [...PLUGINS, locale].sort()
  const old = image(join(f.dir, 'bundle-old'), '3.180.2', names, { [genie]: '1.2.0' })
  const next = image(join(f.dir, 'bundle-next'), release, names, {
    [genie]: '1.3.0', [canvas]: '2.261110.1', [channels]: '2.261110.1',
  })
  assert.equal((await prepare(f, old)).result, 'seeded')
  assertInstallInputs(f.target, [...names, genie])
  const before = readJson(join(f.target, 'package.json'))
  const ownerPlugin = addPlugin(f.target, canvas)
  const ownerManifest = readFileSync(join(f.target, 'node_modules', canvas, 'package.json'))
  const result = await prepare(f, next, args => {
    assert.notEqual(args.profile, f.target)
    const backups = join(f.dshHome, 'backups')
    const [stamp] = readdirSync(backups)
    assert.equal(installedPlugins(join(backups, stamp, PROFILE), [genie])[genie], '1.2.0')
    assert.equal(installedPlugins(f.target, [genie])[genie], '1.2.0')
    assertInstallInputs(args.profile, [...names, genie])
    const manifest = readJson(join(args.profile, 'package.json'))
    assert.equal(manifest.dependencies[canvas], ownerPlugin.spec)
    assert.equal(Object.hasOwn(manifest.dependencies, channels), false)
    successful(next.source)(args)
    write(join(args.profile, 'node_modules', canvas, 'package.json'), ownerManifest)
    rmSync(join(args.profile, 'node_modules', channels), { recursive: true })
  })
  assert.equal(result.result, 'updated')
  assert.equal(result.followsImage, true)
  assert.deepEqual(result.plugins, next.build.plugins)
  assert.equal(installedPlugins(f.target, [genie])[genie], '1.3.0')
  assert.deepEqual(readFileSync(join(f.target, 'node_modules', canvas, 'package.json')), ownerManifest)
  const after = readJson(join(f.target, 'package.json'))
  assert.equal(after.dependencies[canvas], ownerPlugin.spec)
  assert.equal(after.dsh.profile.bundles.filter(name => name === canvas).length, 1)
  assert.equal(after.dsh.profile.bundles.filter(name => name === locale).length, 1)
  assert.equal(after.dsh.profile.bundles.includes(channels), false)
  for (const name of release === old.build.automagik ? [genie] : [genie, locale]) {
    assert.notEqual(after.dependencies[name], before.dependencies[name])
    assert.equal(existsSync(join(f.target, before.dependencies[name].slice(5))), false)
  }
  const restart = await prepare(f, next, () => assert.fail('matching image reinstalled'))
  assert.equal(restart.result, 'matching-image')
  assert.equal(readJson(join(f.target, 'package.json')).dependencies[canvas], ownerPlugin.spec)
})

test('a matching image leaves an owner-pinned external and its lock entry intact', async t => {
  const f = fixture(t), [genie] = EXTERNAL_PLUGINS
  await prepare(f)
  const { spec } = addPlugin(f.target, genie)
  const next = image(join(f.dir, 'bundle-next'), f.old.build.automagik, PLUGINS, { [genie]: '1.3.0' })
  const before = profileBytes(f.target)
  assert.equal((await prepare(f, next, () => assert.fail('owner external reached installer'))).result, 'matching-image')
  assert.deepEqual(profileBytes(f.target), before)
  assert.equal(readJson(join(f.target, 'package.json')).dependencies[genie], spec)
})

test('matching and newer core images preserve a newer bundled external and its install inputs', async t => {
  const f = fixture(t), [genie] = EXTERNAL_PLUGINS
  const old = image(join(f.dir, 'bundle-old'), f.old.build.automagik, PLUGINS, { [genie]: '1.4.0' })
  await prepare(f, old)
  const { dependencies } = readJson(join(f.target, 'package.json'))
  const archive = dependencies[genie].slice(5)
  const bytes = readFileSync(join(f.target, archive))
  const same = image(join(f.dir, 'bundle-same'), old.build.automagik, PLUGINS, { [genie]: '1.3.0' })
  const next = image(join(f.dir, 'bundle-next'), f.next.build.automagik, PLUGINS, { [genie]: '1.3.0' })
  assert.equal((await prepare(f, same, () => assert.fail('older external reached installer'))).result, 'matching-image')
  const result = await prepare(f, next, args => {
    assert.equal(readJson(join(args.profile, 'package.json')).dependencies[genie], dependencies[genie])
    assertInstallInputs(args.profile, [...PLUGINS, genie])
    successful(next.source)(args)
    cpSync(join(f.target, 'node_modules', genie), join(args.profile, 'node_modules', genie), { recursive: true })
  })
  assert.equal(result.result, 'updated')
  assert.deepEqual(result.plugins, next.build.plugins)
  assert.equal(installedPlugins(f.target, [genie])[genie], '1.4.0')
  assert.deepEqual(readFileSync(join(f.target, archive)), bytes)
  assertInstallInputs(f.target, [...PLUGINS, genie])
})

test('matching-image repair preserves external install inputs when the installed version is newer than its pin', async t => {
  const f = fixture(t), [genie] = EXTERNAL_PLUGINS
  const img = image(join(f.dir, 'bundle'), f.old.build.automagik, PLUGINS, { [genie]: '1.3.0' })
  await prepare(f, img)
  const { dependencies } = readJson(join(f.target, 'package.json'))
  const archive = join(f.target, dependencies[genie].slice(5))
  const bytes = readFileSync(archive)
  write(join(f.target, 'node_modules', genie, 'package.json'), JSON.stringify({ name: genie, version: '1.4.0' }))
  write(join(img.source, 'node_modules', genie, 'main.js'), 'export default "rebuilt image"\n')
  assert.equal((await prepare(f, img, () => assert.fail('older external reached installer'))).result, 'matching-image')
  assert.equal(installedPlugins(f.target, [genie])[genie], '1.4.0')
  assert.ok(readFileSync(archive).equals(bytes), 'matching-image repair rewrote the external archive')

  const lockPath = join(f.target, 'pnpm-lock.yaml')
  const brokenLock = 'packages: [\n'
  write(lockPath, brokenLock)
  assert.equal((await prepare(f, img)).result, 'update-rolled-back')
  assert.equal(readFileSync(lockPath, 'utf8'), brokenLock)
  assert.ok(readFileSync(archive).equals(bytes), 'image-lock fallback rewrote the external archive')
})

test('a provider image materializes its bundled archive on first seed and keeps it through a staged upgrade', async t => {
  const f = fixture(t), names = [...PLUGINS, provider].sort()
  const images = [image(join(f.dir, 'provider-old'), '3.180.2', names), image(join(f.dir, 'provider-next'), '3.181.0', names)]
  for (const { source, build } of images) {
    const folder = join(source, 'node_modules', provider)
    write(join(folder, 'package.json'), JSON.stringify({
      name: provider, version: build.automagik, bundleDependencies: ['@x/a'],
    }))
    write(join(folder, 'node_modules/@x/a/package.json'), '{"name":"@x/a","version":"1.0.0"}')
    write(join(folder, 'node_modules/@x/a/index.js'), 'module.exports = 42\n')
  }
  const seeded = await prepare(f, images[0], () => assert.fail('first seed reached the installer'))
  assert.equal(seeded.seeded, true)
  assert.deepEqual(seeded.plugins, images[0].build.plugins)
  assertInstallInputs(f.target, names)
  const upgraded = await prepare(f, images[1], args => {
    assert.notEqual(args.profile, f.target)
    assertInstallInputs(args.profile, names)
    successful(images[1].source)(args)
  })
  assert.equal(upgraded.result, 'updated')
  assert.equal(upgraded.followsImage, true)
  assert.deepEqual(upgraded.plugins, images[1].build.plugins)
  const spec = readJson(join(f.target, 'package.json')).dependencies[provider]
  const archive = gunzipSync(readFileSync(join(f.target, spec.slice(5))))
  assert.ok(archive.includes(Buffer.from('package/node_modules/@x/a/index.js')))
  assert.equal((await prepare(f, images[1], () => assert.fail('matching image reinstalled'))).followsImage, true)
  const older = await prepare(f, f.next, () => assert.fail('older image reinstalled'))
  assert.equal(older.reason, 'newer-than-image')
  assert.deepEqual(Object.keys(older.plugins), PLUGINS)
})

test('an upgrade to a provider image takes over its direct dependency while preserving workspace additions', async t => {
  const f = fixture(t), img = image(join(f.dir, 'provider'), '3.180.2', [...PLUGINS, provider])
  await prepare(f)
  addPlugin(f.target, provider)
  const extra = addPlugin(f.target)
  const result = await prepare(f, img, args => {
    successful(img.source)(args)
    write(join(args.profile, 'node_modules', extra.name, 'package.json'), JSON.stringify({ name: extra.name, version: '1.2.3' }))
  })
  assert.equal(result.result, 'updated')
  assert.equal(result.followsImage, true)
  assert.equal(result.plugins[provider], img.build.automagik)
  const manifest = readJson(join(f.target, 'package.json'))
  assert.equal(manifest.dependencies[extra.name], extra.spec)
  assert.equal(manifest.dependencies[provider], readJson(join(img.source, 'package.json')).dependencies[provider])
})

test('an install missing the image provider rolls back before cutover', async t => {
  const f = fixture(t), img = image(join(f.dir, 'provider'), '3.180.2', [...PLUGINS, provider])
  await prepare(f)
  const result = await prepare(f, img, args => {
    successful(img.source)(args)
    rmSync(join(args.profile, 'node_modules', provider), { recursive: true })
  })
  assert.equal(result.result, 'update-rolled-back')
  assert.equal(result.plugins[provider], null)
  assert.equal(readJson(join(f.target, SEED_MARKER)).release, f.old.build.automagik)
  assert.equal(Object.hasOwn(readJson(join(f.target, 'package.json')).dependencies, provider), false)
})

test('fresh and legacy matching seeds retain valid inputs for subsequent plugin installs', async t => {
  const f = fixture(t)
  await prepare(f)
  assertInstallInputs(f.target)
  assert.equal(existsSync(join(f.old.source, 'vendor')), false, 'the scanned image stays archive-free')
  rmSync(join(f.target, 'vendor'), { recursive: true })
  cpSync(join(f.old.source, 'pnpm-lock.yaml'), join(f.target, 'pnpm-lock.yaml'))
  assert.equal((await prepare(f)).result, 'matching-image')
  assertInstallInputs(f.target)
  // Simulate interruption after archive writes, before the lock receives their integrity.
  cpSync(join(f.old.source, 'pnpm-lock.yaml'), join(f.target, 'pnpm-lock.yaml'))
  assert.equal((await prepare(f)).result, 'matching-image')
  assertInstallInputs(f.target)
})

test('a missing or legacy marker is adopted only for the complete canonical image seed shape', async t => {
  for (const legacy of [undefined, 'unknown\n']) {
    const f = fixture(t)
    cpSync(f.old.source, f.target, { recursive: true })
    if (legacy) write(join(f.target, SEED_MARKER), legacy)
    assert.equal((await prepare(f, f.next)).result, 'updated')
    assert.equal(ownership(f.target, f.next.source).managed, true)
  }
  const f = fixture(t)
  cpSync(f.old.source, f.target, { recursive: true })
  const pkg = JSON.parse(readFileSync(join(f.target, 'package.json'), 'utf8')); pkg.extra = 'owner setting'
  const raw = `${JSON.stringify(pkg, null, 2)}\n`; write(join(f.target, 'package.json'), raw)
  let called = false
  const result = await prepare(f, f.next, () => { called = true })
  assert.equal(result.ownerManaged, true); assert.equal(called, false)
  assert.equal(readFileSync(join(f.target, 'package.json'), 'utf8'), raw)
  assert.equal(existsSync(join(f.target, SEED_MARKER)), false)
})

// FOLLOW_IGNORE_OWNER: ignoring a changed package hash silently replaces the owner's manifest.
test('an owner-edited package remains byte-for-byte unchanged and is reported as owner-managed', async t => {
  const f = fixture(t); await prepare(f)
  const pkg = JSON.parse(readFileSync(join(f.target, 'package.json'), 'utf8')); pkg.description = 'owner-managed profile'
  const raw = `${JSON.stringify(pkg, null, 2)}\n`; write(join(f.target, 'package.json'), raw)
  let called = false
  const result = await prepare(f, f.next, () => { called = true })
  assert.equal(result.ownerManaged, true); assert.equal(result.reason, 'owner-managed'); assert.equal(called, false)
  assert.equal(readFileSync(join(f.target, 'package.json'), 'utf8'), raw)
  assert.equal(installedPlugins(f.target)[PLUGINS[0]], '3.90.1')
})

function addPlugin(profile, name = '@example/channels', dependencySuffix = '') {
  const path = join(profile, 'package.json'), pkg = JSON.parse(readFileSync(path, 'utf8'))
  const spec = `https://example.invalid/${name.split('/')[1]}-1.2.3.tgz`
  const peer = `(@automagik/bots-dsh@${pkg.dependencies['@automagik/bots-dsh']})`
  pkg.dependencies[name] = spec; pkg.dsh.profile.bundles.push(name)
  write(path, `${JSON.stringify(pkg, null, 2)}\n`)
  write(join(profile, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.2.3' }))
  const lockPath = join(profile, 'pnpm-lock.yaml'), lock = parse(readFileSync(lockPath, 'utf8'))
  lock.importers['.'].dependencies[name] = { specifier: spec, version: `${spec}${peer}` }
  lock.packages[`${name}@${spec}`] = { resolution: { integrity: 'sha512-EXTRA', tarball: spec }, version: '1.2.3' }
  lock.snapshots[`${name}@${spec}${peer}`] = {
    optionalDependencies: { '@automagik/bots-dsh': pkg.dependencies['@automagik/bots-dsh'] + dependencySuffix },
  }
  write(lockPath, stringify(lock, { lineWidth: 0 }))
  return { name, spec }
}

function signedFixture(f, version = '3.94.0') {
  const installed = installSignedProfile(f.target, version)
  const lockPath = join(f.target, 'pnpm-lock.yaml')
  let bytes = readFileSync(lockPath, 'utf8')
  for (const [name, spec] of Object.entries(installed.current.base)) {
    bytes = bytes.replaceAll(spec, installed.current.entries[name])
  }
  write(lockPath, bytes)
  return { ...installed, added: addPlugin(f.target) }
}

function profileBytes(profile) {
  return readdirSync(profile, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).sort()
    .map(file => [file.slice(profile.length), readFileSync(file)])
}

for (const hashOnly of [false, true]) {
  test(`a completed signed update keeps every profile file ahead of the image (${hashOnly ? 'hash-only' : 'structured'} marker)`, async t => {
    const f = fixture(t); await prepare(f)
    signedFixture(f)
    if (hashOnly) {
      const file = join(f.target, SEED_MARKER), marker = JSON.parse(readFileSync(file, 'utf8'))
      delete marker.imagePackage
      write(file, JSON.stringify(marker))
    }
    const before = profileBytes(f.target)
    for (const img of [f.old, f.next]) {
      const result = await prepare(f, img, () => assert.fail('signed-ahead profile must be left in place'))
      assert.equal(result.result, 'signed-update-ahead')
      assert.equal(result.reason, 'signed-update-ahead')
      assert.equal(result.ownerManaged, false)
      assert.equal(result.followsImage, false)
    }
    const older = image(join(f.dir, 'older'), '3.90.0')
    const result = await prepare(f, older, () => assert.fail('an image below the seed release must not install'))
    assert.equal(result.reason, 'newer-than-image')
    assert.deepEqual(profileBytes(f.target), before)
  })
}

for (const version of ['3.94.0', '3.95.0']) {
  test(`an image at ${version} replaces the signed base pins and moves peer references with them`, async t => {
    const f = fixture(t); await prepare(f)
    const { added: { name, spec }, current, path } = signedFixture(f)
    const suffix = '(peer@1.2.3)'
    const peerPlugin = addPlugin(f.target, '@example/peer-channels', suffix)
    const before = readFileSync(path)
    const img = image(join(f.dir, 'catch-up'), version)
    const result = await prepare(f, img, ({ profile }) => {
      const lock = parse(readFileSync(join(profile, 'pnpm-lock.yaml'), 'utf8'))
      const bot = '@automagik/bots-dsh'
      const pin = `file:vendor/automagik-bots-dsh-${version}.tgz`
      const versionWithPeer = `${spec}(${bot}@${pin})`
      assert.deepEqual(lock.importers['.'].dependencies[name], { specifier: spec, version: versionWithPeer })
      assert.equal(lock.snapshots[`${name}@${versionWithPeer}`].optionalDependencies[bot], pin)
      const peerSnapshot = lock.snapshots[`${peerPlugin.name}@${peerPlugin.spec}(${bot}@${pin})`]
      assert.equal(peerSnapshot.optionalDependencies[bot], pin + suffix)
      for (const old of Object.values(current.entries)) assert.ok(!JSON.stringify(lock).includes(old))
      successful(img.source)({ profile })
      cpSync(join(f.target, 'node_modules', name), join(profile, 'node_modules', name), { recursive: true })
      cpSync(join(f.target, 'node_modules', peerPlugin.name), join(profile, 'node_modules', peerPlugin.name), { recursive: true })
    })
    assert.equal(result.result, 'updated')
    assert.equal(result.followsImage, true)
    const manifest = JSON.parse(readFileSync(join(f.target, 'package.json'), 'utf8'))
    for (const name of PLUGINS) assert.ok(manifest.dependencies[name].endsWith(`-${version}.tgz`))
    assert.equal(manifest.dependencies[name], spec)
    assert.deepEqual(readFileSync(path), before)
    const backups = join(f.dshHome, 'backups')
    const backup = join(backups, readdirSync(backups)[0])
    assert.equal(JSON.parse(readFileSync(join(backup, 'update.json'))).from, current.live.version)
    assert.equal(JSON.parse(readFileSync(join(backup, PROFILE, 'node_modules/@automagik/bots-dsh/package.json'))).version, current.live.version)
  })
}

test('an unfinished self-update blocks both image follow and first seeding before any profile writes', async t => {
  const f = fixture(t); await prepare(f)
  const { store } = signedFixture(f)
  write(join(store, 'state.json'), '{"version":1,"phase":"health"}')
  const before = profileBytes(f.target)
  const refuse = () => assert.fail('an unfinished update must never install the image')
  assert.equal((await prepare(f, f.next, refuse)).reason, 'self-update-unfinished')
  assert.deepEqual(profileBytes(f.target), before)
  const previous = `${f.target}.image-previous`
  renameSync(f.target, previous)
  const result = await prepare(f, f.next, refuse)
  assert.equal(result.reason, 'self-update-unfinished')
  assert.equal(result.seeded, false)
  assert.equal(existsSync(f.target), false)
  assert.deepEqual(profileBytes(previous), before)
})

test('bare startup refuses the follower recovery decision even with versions.json missing', async t => {
  const f = fixture(t); await prepare(f)
  const { store } = signedFixture(f)
  write(join(store, 'state.json'), '{"version":1,"phase":"health"}')
  const metadata = join(dirname(f.next.source), 'versions.json')
  fs.unlinkSync(metadata)
  const build = readJson(metadata) ?? {}
  const seeded = await prepare(f, { ...f.next, build }, () => assert.fail('an unfinished switch must skip install'))
  assert.equal(seeded.reason, 'invalid-image-metadata')
  assert.equal(seeded.result, 'self-update-unfinished')
  const warnings = []
  const decision = prepareImageLaunch(null, seeded, f.dshHome, message => warnings.push(message))
  assert.deepEqual(decision, { host: null, code: 1 })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /unfinished.*server\/README\.md/)
})

for (const window of ['before cutover', 'completed', 'owner edited']) {
  test(`recoverSwap accepts a signed previous profile in the ${window} window`, async t => {
    const f = fixture(t); await prepare(f)
    signedFixture(f)
    const previous = `${f.target}.image-previous`
    const before = profileBytes(f.target)
    renameSync(f.target, previous)
    const img = window === 'before cutover' ? f.next : image(join(f.dir, 'catch-up'), '3.94.0')
    if (window !== 'before cutover') {
      cpSync(img.source, f.target, { recursive: true })
      markSeed(f.target, img.build.automagik)
      if (window === 'owner edited') write(join(f.target, 'package.json'), '{"description":"owner edit"}')
    }
    const result = await prepare(f, img, () => assert.fail('the swap must be recovered without a new install'))
    if (window === 'before cutover') {
      // The profile that is back is ahead of this image, so there is nothing to update or repair.
      assert.equal(result.result, 'signed-update-ahead')
      assert.equal(existsSync(previous), false)
      assert.deepEqual(profileBytes(f.target), before)
    } else if (window === 'completed') {
      assert.equal(result.result, 'matching-image')
      assert.equal(existsSync(previous), false)
    } else {
      assert.equal(result.reason, 'owner-managed')
      assert.equal(readFileSync(join(f.target, 'package.json'), 'utf8'), '{"description":"owner edit"}')
      assert.deepEqual(profileBytes(previous), before)
    }
  })
}

for (const half of [false, true]) test(`a signed live profile is whole: the ${half ? 'half ' : ''}old one beside it goes`, async t => {
  const f = fixture(t); await prepare(f)
  const previous = `${f.target}.image-previous`
  cpSync(f.target, previous, { recursive: true })
  if (half) rmSync(join(previous, 'package.json'))
  signedFixture(f)
  const before = profileBytes(f.target)
  const { result } = await prepare(f, f.next, () => assert.fail('nothing to install'))
  assert.equal(result, 'signed-update-ahead')
  assert.equal(existsSync(previous), false)
  assert.deepEqual(profileBytes(f.target), before)
})

// FOLLOW_ADDITIONS_OPT_OUT / FOLLOW_DROP_ADDITIONS / FOLLOW_STALE_PEERS.
for (const legacy of [false, true]) test(`welcome-added plugins follow newer images and retain their locks (${legacy ? 'old' : 'new'} marker)`, async t => {
  const f = fixture(t); await prepare(f)
  if (legacy) {
    const markerPath = join(f.target, SEED_MARKER), marker = JSON.parse(readFileSync(markerPath, 'utf8'))
    delete marker.imagePackage; write(markerPath, JSON.stringify(marker))
  }
  const added = [addPlugin(f.target), addPlugin(f.target, '@example/canvas')]
  const beforePackage = readFileSync(join(f.target, 'package.json'), 'utf8')
  assert.equal(ownership(f.target, f.next.source).managed, true)
  // A same-image restart must not replace the workspace's augmented lock with the seed lock.
  assert.equal((await prepare(f)).result, 'matching-image')
  assert.equal(readFileSync(join(f.target, 'package.json'), 'utf8'), beforePackage)
  const oldLock = parse(readFileSync(join(f.target, 'pnpm-lock.yaml'), 'utf8'))
  for (const { name } of added) assert.ok(oldLock.importers['.'].dependencies[name])
  const result = await prepare(f, f.next, ({ profile }) => {
    const pkg = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))
    const lock = parse(readFileSync(join(profile, 'pnpm-lock.yaml'), 'utf8'))
    for (const { name, spec } of added) {
      assert.equal(pkg.dependencies[name], spec)
      assert.ok(pkg.dsh.profile.bundles.includes(name))
      assert.deepEqual(lock.packages[`${name}@${spec}`], oldLock.packages[`${name}@${spec}`])
      const version = lock.importers['.'].dependencies[name].version
      assert.ok(version.includes('automagik-bots-dsh-3.93.0.tgz'))
      assert.ok(lock.snapshots[`${name}@${version}`])
      cpSync(join(f.target, 'node_modules', name), join(profile, 'node_modules', name), { recursive: true })
    }
    assert.ok(!JSON.stringify(lock).includes('automagik-bots-dsh-3.90.1.tgz'))
    successful(f.next.source)({ profile })
  })
  assert.equal(result.result, 'updated'); assert.equal(result.followsImage, true)
  assertInstallInputs(f.target)
  for (const { name, spec } of added) {
    assert.equal(JSON.parse(readFileSync(join(f.target, 'package.json'))).dependencies[name], spec)
    assert.equal(JSON.parse(readFileSync(join(f.target, 'node_modules', name, 'package.json'))).version, '1.2.3')
  }
  const backup = join(f.dshHome, 'backups', readdirSync(join(f.dshHome, 'backups'))[0], 'automagik-web')
  assert.equal(readFileSync(join(backup, 'package.json'), 'utf8'), beforePackage)
  addPlugin(f.target, '@example/genie')
  assert.equal(ownership(f.target, f.next.source).managed, true, 'a later addition still follows')
})

// FOLLOW_DROP_ADDITION_UNCHECKED: even a zero-exit partial install must roll back.
test('an update that loses an added plugin rolls back the entire augmented profile', async t => {
  const f = fixture(t); await prepare(f); const { name } = addPlugin(f.target)
  const before = ['package.json', 'pnpm-lock.yaml', SEED_MARKER].map(file => readFileSync(join(f.target, file), 'utf8'))
  const result = await prepare(f, f.next, ({ profile }) => {
    assert.equal(existsSync(join(profile, 'node_modules', name, 'package.json')), true, 'staged node_modules stays intact before install')
    rmSync(join(profile, 'node_modules'), { recursive: true, force: true })
    successful(f.next.source)({ profile })
  })
  assert.equal(result.result, 'update-rolled-back')
  assert.deepEqual(['package.json', 'pnpm-lock.yaml', SEED_MARKER].map(file => readFileSync(join(f.target, file), 'utf8')), before)
  assert.equal(JSON.parse(readFileSync(join(f.target, 'node_modules', name, 'package.json'))).version, '1.2.3')
  assert.equal(result.ownerManaged, false)
})

// FOLLOW_GIT_INDEX_UNSHARED: DSH installs a git-hosted plugin (Omni's) with scripts allowed;
// the update's --ignore-scripts install must still find it offline, or every update rolls back.
test('a git-hosted addition reinstalls offline from the index DSH recorded at its install', async t => {
  const f = fixture(t); await prepare(f); const { name } = addPlugin(f.target)
  const store = join(f.dshHome, 'pnpm-store', 'v10'), entry = join(store, 'https+++codeload.github.com+example+channels')
  const index = JSON.stringify({ name, version: '1.2.3', files: {} })
  write(join(entry, 'integrity.json'), index)
  const kept = join(store, 'https+++codeload.github.com+example+kept')
  write(join(kept, 'integrity.json'), '{"built":true}\n'); write(join(kept, 'integrity-not-built.json'), '{"built":false}\n')
  const result = await prepare(f, f.next, ({ profile }) => {
    // The index pnpm reads for a git-hosted package under --ignore-scripts.
    if (readFileSync(join(entry, 'integrity-not-built.json'), 'utf8') !== index) throw new Error('ERR_PNPM_NO_OFFLINE_TARBALL')
    successful(f.next.source)({ profile })
    cpSync(join(f.target, 'node_modules', name), join(profile, 'node_modules', name), { recursive: true })
  })
  assert.equal(result.result, 'updated')
  assert.equal(readFileSync(join(kept, 'integrity-not-built.json'), 'utf8'), '{"built":false}\n', 'an index pnpm wrote stays')
  assert.equal(JSON.parse(readFileSync(join(f.target, 'node_modules', name, 'package.json'))).version, '1.2.3')
})

// MATCHING_LOCK_CRASH: a workspace lock that cannot be read must not stop the server at start.
test('a matching image restores its inputs from its own lock when the workspace lock is unreadable', async t => {
  const f = fixture(t); await prepare(f)
  rmSync(join(f.target, 'vendor'), { recursive: true })
  write(join(f.target, 'pnpm-lock.yaml'), 'packages: [\n')
  assert.equal((await prepare(f)).result, 'matching-image')
  assertInstallInputs(f.target)
})

test('matching-image repair preserves a readable workspace lock when materialization fails', async t => {
  const f = fixture(t); await prepare(f)
  const { name } = addPlugin(f.target)
  const file = join(f.target, 'pnpm-lock.yaml'), lock = parse(readFileSync(file, 'utf8'))
  const imageSpec = lock.importers['.'].dependencies[PLUGINS[0]].specifier
  delete lock.packages[`${PLUGINS[0]}@${imageSpec}`]
  const raw = stringify(lock)
  write(file, raw)
  const result = await prepare(f)
  assert.equal(result.result, 'update-rolled-back')
  assert.equal(result.reason, 'update-rolled-back')
  assert.equal(result.followsImage, false)
  assert.equal(readFileSync(file, 'utf8'), raw)
  assert.ok(parse(readFileSync(file, 'utf8')).importers['.'].dependencies[name])
})

test('matching-image repair refuses a symlinked workspace YAML and preserves its external bytes', async t => {
  const f = fixture(t); await prepare(f)
  const workspace = join(f.target, 'pnpm-workspace.yaml'), external = join(f.dir, 'shared-workspace.yaml')
  const before = Buffer.from('storeDir: "/previous/store"\n')
  write(external, before)
  rmSync(workspace)
  symlinkSync(external, workspace)
  const lock = join(f.target, 'pnpm-lock.yaml')
  const beforeLock = Buffer.concat([Buffer.from('# Owner lock comment\n'), readFileSync(lock)])
  write(lock, beforeLock)

  assert.equal((await prepare(f)).result, 'update-rolled-back')
  assert.equal(readlinkSync(workspace), external)
  assert.deepEqual(readFileSync(external), before)
  assert.deepEqual(readFileSync(lock), beforeLock)
})

test('matching-image repair pins a single-link workspace YAML in place', async t => {
  const f = fixture(t); await prepare(f)
  const workspace = join(f.target, 'pnpm-workspace.yaml')
  write(workspace, `packages:\n  - .\nstoreDir: "/previous/${'long-path/'.repeat(32)}store"\n`)
  chmodSync(workspace, 0o600)
  const before = statSync(workspace)
  assert.equal(before.nlink, 1)

  assert.equal((await prepare(f)).result, 'matching-image')
  const after = statSync(workspace)
  assert.equal(after.ino, before.ino)
  assert.equal(after.mode, before.mode)
  assert.equal(readFileSync(workspace, 'utf8'), `packages:\n  - .\nstoreDir: ${JSON.stringify(join(f.dshHome, 'pnpm-store'))}\n`)
})

test('matching-image repair pins a hard-linked workspace YAML without changing its other name', async t => {
  const f = fixture(t); await prepare(f)
  const workspace = join(f.target, 'pnpm-workspace.yaml'), external = join(f.dir, 'shared-workspace.yaml')
  const before = Buffer.from('packages:\n  - .\nstoreDir: "/previous/store"\n')
  write(external, before)
  chmodSync(external, 0o600)
  rmSync(workspace)
  linkSync(external, workspace)

  assert.equal((await prepare(f)).result, 'matching-image')
  assert.deepEqual(readFileSync(external), before)
  assert.equal(readFileSync(workspace, 'utf8'), `packages:\n  - .\nstoreDir: ${JSON.stringify(join(f.dshHome, 'pnpm-store'))}\n`)
  assert.equal(statSync(workspace).mode & 0o777, 0o600)
})

test('a refused matching-image repair publishes rollback even when the status path is a directory', async t => {
  const f = fixture(t); await prepare(f)
  const workspace = join(f.target, 'pnpm-workspace.yaml'), external = join(f.dir, 'shared-workspace.yaml')
  renameSync(workspace, external)
  symlinkSync(external, workspace)
  const status = join(f.dshHome, FOLLOW_STATUS)
  rmSync(status)
  mkdirSync(status)

  const result = await prepare(f)
  assert.equal(result.result, 'update-rolled-back')
  assert.equal(result.reason, 'update-rolled-back')
  assert.equal(result.followsImage, false)
  assert.equal(statSync(status).isDirectory(), true)
  assert.equal(profileState({ profile: f.target, ...f.old, dshHome: f.dshHome }).followsImage, false)

  const viewDir = join(f.dir, 'data', 'gate-view')
  mkdirSync(viewDir, { mode: 0o700 })
  writeProfileState(viewDir, result)
  const published = readProfileState(viewDir, f.old.build)
  assert.equal(published.reason, 'update-rolled-back')
  assert.equal(published.followsImage, false)

  const report = env => healthReport({ root: dirname(f.old.source), dshHome: f.dshHome, viewDir, env, probe: async () => 401 })
  for (const env of [{}, { AUTOMAGIK_GATE_ENABLED: '1' }]) {
    const health = await report(env)
    assert.equal(health.reason, 'update-rolled-back')
    assert.equal(health.followsImage, false)
    assert.equal(health.fence.healthy, true)
    assert.equal(health.healthy, false)
  }
  // Owner-only health retains this start's refusal even after the view's normal freshness window.
  rmSync(status, { recursive: true })
  write(join(viewDir, 'profile-state.json'), JSON.stringify({ ...published, at: new Date(0).toISOString() }))
  const health = await report({})
  assert.equal(health.reason, 'update-rolled-back')
  assert.equal(health.followsImage, false)
  assert.equal(health.healthy, false)

  rmSync(workspace)
  const repaired = await prepare(f)
  assert.equal(repaired.reason, 'matching-image')
  writeProfileState(viewDir, repaired)
  assert.equal((await report({})).healthy, true)
})

test('matching-image repair preserves an augmented lock after a partial write and succeeds on retry', async t => {
  const f = fixture(t); await prepare(f)
  const { name } = addPlugin(f.target)
  const file = join(f.target, 'pnpm-lock.yaml'), before = readFileSync(file)
  const { openSync, writeFileSync } = fs
  let lockFd, failures = 0
  const open = t.mock.method(fs, 'openSync', (path, ...args) => {
    const fd = openSync(path, ...args)
    if (typeof path === 'string' && path.startsWith(`${file}.`)) lockFd = fd
    return fd
  })
  const write = t.mock.method(fs, 'writeFileSync', (path, bytes, ...args) => {
    if (path !== file && path !== lockFd) return writeFileSync(path, bytes, ...args)
    writeFileSync(path, Buffer.from(bytes).subarray(0, 12), ...args)
    failures++
    throw Object.assign(new Error('Injected partial lock write'), { code: 'ENOSPC' })
  })
  syncBuiltinESMExports()
  try {
    assert.equal((await prepare(f)).result, 'update-rolled-back')
    assert.equal(failures, 1)
    assert.deepEqual(readFileSync(file), before)
    assert.equal(readdirSync(f.target).some(name => name.startsWith('pnpm-lock.yaml.')), false)
  } finally {
    write.mock.restore(); open.mock.restore(); syncBuiltinESMExports()
  }
  assert.equal((await prepare(f)).result, 'matching-image')
  assert.deepEqual(parse(readFileSync(file, 'utf8')).importers['.'].dependencies[name],
    parse(before.toString()).importers['.'].dependencies[name])
  assertInstallInputs(f.target)
})

// S10 MARKER_RECORDS_MERGED: the marker's base must stay the image's own manifest, or a plugin
// the person later removes reads as an edit to the image's part and the profile stops following.
test('after an update the marker records the image manifest, so removing an added plugin still follows', async t => {
  const f = fixture(t); await prepare(f); const { name } = addPlugin(f.target)
  const result = await prepare(f, f.next, ({ profile }) => {
    successful(f.next.source)({ profile })
    cpSync(join(f.target, 'node_modules', name), join(profile, 'node_modules', name), { recursive: true })
  })
  assert.equal(result.result, 'updated')
  const marker = JSON.parse(readFileSync(join(f.target, SEED_MARKER), 'utf8'))
  assert.deepEqual(marker.imagePackage, JSON.parse(readFileSync(join(f.next.source, 'package.json'), 'utf8')))
  assert.equal(marker.packageSha256, packageHash(f.target))
  const path = join(f.target, 'package.json'), pkg = JSON.parse(readFileSync(path, 'utf8'))
  delete pkg.dependencies[name]; pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter(bundle => bundle !== name)
  write(path, `${JSON.stringify(pkg, null, 2)}\n`)
  assert.equal(ownership(f.target, f.next.source).managed, true, 'removing an added plugin keeps the profile following')
})

// S7 ADDED_PLUGIN_NOT_INSTALLED: an added plugin missing before the update cannot be shown to
// survive it, so nothing is staged and the live profile stays as it is.
test('an added plugin that is not installed stops the update before anything is staged', async t => {
  const f = fixture(t); await prepare(f); const { name } = addPlugin(f.target)
  rmSync(join(f.target, 'node_modules', name), { recursive: true })
  const files = ['package.json', 'pnpm-lock.yaml', SEED_MARKER], before = files.map(file => readFileSync(join(f.target, file), 'utf8'))
  let called = false
  const result = await prepare(f, f.next, args => { called = true; successful(f.next.source)(args) })
  assert.equal(result.result, 'update-rolled-back'); assert.equal(called, false)
  assert.equal(existsSync(join(f.dshHome, 'backups')), false)
  assert.deepEqual(files.map(file => readFileSync(join(f.target, file), 'utf8')), before)
  assert.equal(installedPlugins(f.target)[PLUGINS[0]], '3.90.1')
})

// S3 BUNDLE_WITHOUT_DEPENDENCY, N5 DUPLICATE_ADDED_BUNDLE: neither is what the welcome or DSH writes.
test('changes to the image-owned dependencies, bundles or metadata still opt out', async t => {
  for (const change of [
    pkg => { pkg.dependencies[PLUGINS[0]] = '1.0.0' },
    pkg => { delete pkg.dependencies[PLUGINS[0]] },
    pkg => { pkg.dsh.profile.bundles.shift() },
    pkg => { pkg.dsh.profile.bundles.reverse() },
    pkg => { pkg.scripts = { start: 'custom' } },
    pkg => { pkg.dsh.profile.bundles.push('@example/not-a-dependency') },
    pkg => { pkg.dsh.profile.bundles.push(pkg.dsh.profile.bundles.at(-1)) },
  ]) {
    const f = fixture(t); await prepare(f); addPlugin(f.target)
    const path = join(f.target, 'package.json'), pkg = JSON.parse(readFileSync(path, 'utf8')); change(pkg)
    const raw = JSON.stringify(pkg); write(path, raw)
    const result = await prepare(f, f.next, () => assert.fail('owner profile must not install'))
    assert.equal(result.ownerManaged, true); assert.equal(readFileSync(path, 'utf8'), raw)
  }
})

// FOLLOW_OWNER_CHANGED_DURING_INSTALL: a late owner edit must still win over the staged image.
test('an owner package edit during staging cancels cutover and preserves the live profile', async t => {
  const f = fixture(t); await prepare(f)
  const pkg = JSON.parse(readFileSync(join(f.target, 'package.json'), 'utf8')); pkg.description = 'owner edit during update'
  const raw = `${JSON.stringify(pkg, null, 2)}\n`
  const result = await prepare(f, f.next, args => {
    successful(f.next.source)(args)
    write(join(f.target, 'package.json'), raw)
  })
  assert.equal(result.ownerManaged, true); assert.equal(result.result, 'owner-managed')
  assert.equal(readFileSync(join(f.target, 'package.json'), 'utf8'), raw)
  assert.ok(Object.values(installedPlugins(f.target)).every(v => v === '3.90.1'))
})

// FOLLOW_INSTALL_LIVE: directing a partial install at the live profile corrupts rollback.
test('a partial install failure preserves the old package, lock and all installed plugins and reports rollback', async t => {
  const f = fixture(t); await prepare(f)
  const before = [readFileSync(join(f.target, 'package.json'), 'utf8'), readFileSync(join(f.target, 'pnpm-lock.yaml'), 'utf8'), readFileSync(join(f.target, SEED_MARKER), 'utf8')]
  let calls = 0
  const result = await prepare(f, f.next, ({ profile }) => {
    calls++; write(join(profile, 'node_modules', ...PLUGINS[0].split('/'), 'package.json'), JSON.stringify({ name: PLUGINS[0], version: '3.93.0' }))
    write(join(profile, 'pnpm-lock.yaml'), 'partial install\n'); throw new Error('private installer diagnostics must not escape')
  })
  assert.equal(calls, 1); assert.equal(result.result, 'update-rolled-back'); assert.equal(result.reason, 'update-rolled-back')
  assert.deepEqual([readFileSync(join(f.target, 'package.json'), 'utf8'), readFileSync(join(f.target, 'pnpm-lock.yaml'), 'utf8'), readFileSync(join(f.target, SEED_MARKER), 'utf8')], before)
  assert.ok(Object.values(installedPlugins(f.target)).every(v => v === '3.90.1'))
  assert.equal(JSON.parse(readFileSync(join(f.dshHome, FOLLOW_STATUS), 'utf8')).result, 'update-rolled-back')
  const report = await healthReport({ root: dirname(f.next.source), dshHome: f.dshHome, env: {}, probe: async () => 401 })
  assert.equal(report.reason, 'update-rolled-back'); assert.equal(report.healthy, false)
  assert.equal((await prepare(f, f.next)).result, 'updated', 'a later restart can retry the failed image update')
})

// FOLLOW_DOWNGRADE: disabling both ordering guards overwrites newer plugins with an older image.
test('equal and older images never install or downgrade plugins', async t => {
  const f = fixture(t); await prepare(f, f.next)
  let called = false
  assert.equal((await prepare(f, f.next, () => { called = true })).result, 'matching-image')
  assert.equal((await prepare(f, f.old, args => { called = true; successful(f.old.source)(args) })).reason, 'newer-than-image')
  assert.equal(called, false); assert.ok(Object.values(installedPlugins(f.target)).every(v => v === '3.93.0'))
  for (const [a,b,expected] of [['3.90.1','3.93.0',-1],['3.93.0','3.93.0-rc.1',1],['3.93.0-rc.2','3.93.0-rc.10',-1]]) assert.equal(compareRelease(a,b), expected)
})

// FOLLOW_SKIP_RECOVERY: seeding over an interrupted swap loses the old profile's settings.
test('an interrupted directory swap restores the previous owned profile before first-seed logic', async t => {
  const f = fixture(t); await prepare(f)
  renameSync(f.target, `${f.target}.image-previous`)
  const result = await prepare(f, f.next, args => {
    assert.equal(installedPlugins(f.target)[PLUGINS[0]], '3.90.1')
    successful(f.next.source)(args)
  })
  assert.equal(result.seeded, false); assert.equal(result.result, 'updated')
  assert.equal(existsSync(`${f.target}.image-previous`), false)
})

// FOLLOW_SKIP_VERSION_VERIFY: a successful installer exit is not proof all three plugins moved.
test('a zero-exit partial install rolls back unless all three installed plugin versions match', async t => {
  const f = fixture(t); await prepare(f)
  const result = await prepare(f, f.next, ({ profile }) => {
    const dir = join(profile, 'node_modules', ...PLUGINS[0].split('/'))
    mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: PLUGINS[0], version: '3.93.0' }))
  })
  assert.equal(result.result, 'update-rolled-back')
  assert.ok(Object.values(installedPlugins(f.target)).every(v => v === '3.90.1'))
})

test('unsupported seed records are preserved and cannot turn into a new seed or owner-managed exception', async t => {
  const f = fixture(t); await prepare(f)
  const raw = JSON.stringify({ version: 2, packageSha256: packageHash(f.target) }); write(join(f.target, SEED_MARKER), raw)
  const result = await prepare(f, f.next)
  assert.equal(result.ownerManaged, false); assert.equal(result.followsImage, false); assert.equal(result.reason, 'unsupported-seed-marker')
  assert.equal(readFileSync(join(f.target, SEED_MARKER), 'utf8'), raw)
})

// FOLLOW_ONLINE_INSTALL: omitting offline/frozen flags lets runtime resolution reach the network.
test('the real installer invokes DSH with offline, frozen, production, no-script and force arguments', t => {
  const f = fixture(t), bin = join(f.dir, 'fake-dsh.mjs')
  write(bin, `import {writeFileSync} from 'node:fs';writeFileSync(process.env.DSH_HOME+'/argv.json',JSON.stringify(process.argv.slice(2)))`)
  installOffline({ dshBin: bin, profile: f.dshHome, dshHome: f.dshHome })
  assert.deepEqual(JSON.parse(readFileSync(join(f.dshHome, 'argv.json'), 'utf8')), ['plugin','--profile','automagik-web','install','--offline','--frozen-lockfile','--prod','--ignore-scripts','--force'])
})

test('real DSH 0.3 installOffline upgrades a core tarball while keeping an untouched 0.2.x extra across store changes', { timeout: 60000 }, t => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
  const pnpmBin = join(repoRoot, 'apps/desktop/runtime/node_modules/.bin/pnpm')
  const appsDir = join(repoRoot, 'apps')
  const dshBin = existsSync(appsDir)
    ? readdirSync(appsDir).sort().map(name => join(appsDir, name, 'dev/harness/node_modules/@deepseek-ai/dsh/lib/bin.js')).find(existsSync)
    : undefined
  if (!existsSync(pnpmBin) || !dshBin) {
    t.skip('requires workspace pnpm and DSH 0.3 harness binaries')
    return
  }

  const dir = mkdtempSync(join(tmpdir(), 'automagik-follow-dsh-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dshHome = join(dir, 'dsh'), profile = profileDirOf(dshHome)
  const builderStore = join(dir, 'builder-store'), runtimeStore = join(dshHome, 'pnpm-store')
  const pack = (name, version, dshRange) => {
    const src = join(dir, 'pkg', `${name.replace('/', '_')}-${version}`)
    write(join(src, 'package.json'), JSON.stringify({ name, version, main: 'index.js', engines: { dsh: dshRange } }))
    write(join(src, 'index.js'), `export default ${JSON.stringify(version)}\n`)
    return packPlugin(src)
  }

  const core = '@automagik/core-test', extra = '@example/omni-extra'
  const coreV1 = pack(core, '1.0.0', '>=0.2.2-rc.2 <0.3.0-0')
  const coreV2 = pack(core, '2.0.0', '>=0.3.0-rc.2 <0.4.0-0')
  const extraV1 = pack(extra, '1.0.0', '>=0.2.2-rc.2 <0.3.0-0')
  const coreV1Spec = 'file:vendor/core-1.0.0.tgz', coreV2Spec = 'file:vendor/core-2.0.0.tgz'
  const extraSpec = 'file:vendor/extra-1.0.0.tgz'

  write(join(profile, 'vendor/core-1.0.0.tgz'), coreV1)
  write(join(profile, 'vendor/extra-1.0.0.tgz'), extraV1)
  const pkg = {
    name: 'automagik-web',
    private: true,
    dependencies: { [core]: coreV1Spec, [extra]: extraSpec },
    dsh: { profile: { bundles: [core, extra] } },
  }
  write(join(profile, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
  write(join(profile, 'pnpm-workspace.yaml'), `packages:\n  - .\nstoreDir: ${JSON.stringify(builderStore)}\n`)

  const envWithPnpm = { ...process.env, PATH: `${dirname(pnpmBin)}${delimiter}${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}` }
  execFileSync(pnpmBin, ['install', '--prod', '--ignore-scripts', '--store-dir', builderStore], {
    cwd: profile, env: envWithPnpm, stdio: 'pipe', timeout: 60_000,
  })

  // Confirm initial install recorded the builder store in .modules.yaml.
  const initialModules = parse(readFileSync(join(profile, 'node_modules/.modules.yaml'), 'utf8'))
  assert.equal(initialModules.storeDir, join(builderStore, 'v10'))

  // Stage upgrade: update core to 2.0.0 (DSH 0.3), keep extra untouched (DSH 0.2), switch storeDir, add stale dir.
  write(join(profile, 'vendor/core-2.0.0.tgz'), coreV2)
  pkg.dependencies[core] = coreV2Spec
  write(join(profile, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)

  const lockPath = join(profile, 'pnpm-lock.yaml')
  const lock = parse(readFileSync(lockPath, 'utf8'))
  const coreV2Integrity = `sha512-${createHash('sha512').update(coreV2).digest('base64')}`
  lock.importers['.'].dependencies[core] = { specifier: coreV2Spec, version: coreV2Spec }
  delete lock.packages[`${core}@${coreV1Spec}`]
  delete lock.snapshots[`${core}@${coreV1Spec}`]
  lock.packages[`${core}@${coreV2Spec}`] = { resolution: { integrity: coreV2Integrity, tarball: coreV2Spec }, version: '2.0.0' }
  lock.snapshots[`${core}@${coreV2Spec}`] = {}
  write(lockPath, stringify(lock, { lineWidth: 0 }))

  cpSync(builderStore, runtimeStore, { recursive: true })
  write(join(profile, 'pnpm-workspace.yaml'), `packages:\n  - .\nstoreDir: ${JSON.stringify(runtimeStore)}\n`)
  write(join(profile, 'node_modules/stale-orphan/package.json'), JSON.stringify({ name: 'stale-orphan', version: '0.0.1' }))

  const previousPath = process.env.PATH
  process.env.PATH = envWithPnpm.PATH
  try {
    installOffline({ dshBin, profile, dshHome })
  } finally {
    process.env.PATH = previousPath
  }

  assert.equal(readJson(join(profile, 'node_modules', ...core.split('/'), 'package.json'))?.version, '2.0.0')
  assert.equal(readJson(join(profile, 'node_modules', ...extra.split('/'), 'package.json'))?.version, '1.0.0')
  assert.equal(existsSync(join(profile, 'node_modules/stale-orphan')), false)
  const updatedModules = parse(readFileSync(join(profile, 'node_modules/.modules.yaml'), 'utf8'))
  assert.equal(updatedModules.storeDir, join(runtimeStore, 'v10'))
})

test('local tarballs contain the inspected plugin files and their exact integrity reaches the lock', t => {
  const f = fixture(t), target = join(f.dir, 'materialized')
  materializePlugins({ source: f.next.source, target })
  const lock = readFileSync(join(target, 'pnpm-lock.yaml'), 'utf8')
  for (const name of PLUGINS) {
    const dir = join(f.next.source, 'node_modules', ...name.split('/')), bytes = packPlugin(dir)
    assert.ok(gunzipSync(bytes).includes(Buffer.from('package/package.json')))
    assert.ok(lock.includes(`sha512-${createHash('sha512').update(bytes).digest('base64')}`))
  }
})

// STORE_INCLUDE_UNUSED: copying the raw cache also ships files the inspected profile pruned.
test('the offline cache retains only inspected files and validates each content hash', t => {
  const f = fixture(t), store = join(f.dir, 'cache'), profile = join(f.dir, 'pruned'), out = join(f.dir, 'offline')
  const kept = Buffer.from('runtime file'), removed = Buffer.from('uninspected fixture'), digest = b => createHash('sha512').update(b).digest('hex')
  const records = {}, add = (name,bytes) => {
    const hex = digest(bytes); write(join(store,'v10','files',hex.slice(0,2),hex.slice(2)),bytes)
    records[name] = { integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`, mode: 0o644, size: bytes.length }
  }
  const pkg = Buffer.from(JSON.stringify({name:'fixture',version:'1.0.0'}))
  add('package.json',pkg); add('index.js',kept); add('tests/private.txt',removed)
  write(join(store,'v10','index','aa','fixture.json'),JSON.stringify({name:'fixture',version:'1.0.0',files:records}))
  write(join(profile,'node_modules','fixture','package.json'),pkg); write(join(profile,'node_modules','fixture','index.js'),kept)
  assert.equal(buildOfflineStore({store,profile,out}).packages,1)
  const index = JSON.parse(readFileSync(join(out,'v10','index','aa','fixture.json'),'utf8'))
  assert.deepEqual(Object.keys(index.files).sort(),['index.js','package.json'])
  const hash = digest(removed)
  assert.equal(existsSync(join(out,'v10','files',hash.slice(0,2),hash.slice(2))),false)
  write(join(profile,'node_modules','fixture','index.js'),'changed')
  assert.throws(()=>buildOfflineStore({store,profile,out}),/differs from inspected/)
})

import { mergeImageRows } from '../profile-follow.mjs'
import { ADAPTER, ADAPTER_SINCE, basePlugins, LEGACY_PLUGINS, legacyManifest } from '../profile-state.mjs'

const adapterPatch = "- insert:\n    - id: multiuser-dsh\n      name: '@automagik/multiuser-dsh'\n"
const disabledAdapter = '# Owner keeps this disabled.\n- id: multiuser-dsh\n  disabled: true # keep\n'

function legacyImage(root, release) {
  const { source, build, store } = image(root, release)
  const manifest = legacyManifest(JSON.parse(readFileSync(join(source, 'package.json'))))
  write(join(source, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  const lockFile = join(source, 'pnpm-lock.yaml'), lock = parse(readFileSync(lockFile, 'utf8'))
  const adapterSpec = lock.importers['.'].dependencies[ADAPTER].specifier
  delete lock.importers['.'].dependencies[ADAPTER]
  delete lock.packages[`${ADAPTER}@${adapterSpec}`]
  delete lock.snapshots[`${ADAPTER}@${adapterSpec}`]
  write(lockFile, stringify(lock))
  rmSync(join(source, 'node_modules', ADAPTER), { recursive: true })
  for (const name of LEGACY_PLUGINS) {
    const spec = manifest.dependencies[name].slice('file:'.length)
    write(join(source, spec), packPlugin(join(source, 'node_modules', name)))
  }
  delete build.plugins[ADAPTER]
  write(join(root, 'versions.json'), JSON.stringify(build))
  return { source, build, store }
}

function legacyVolume(t, marker, release = '3.160.4') {
  const f = fixture(t)
  f.old = legacyImage(join(f.dir, 'legacy'), release)
  f.next = image(join(f.dir, 'candidate'), ADAPTER_SINCE)
  write(join(f.next.source, 'cordis.patch.yml'), adapterPatch)
  cpSync(f.old.source, f.target, { recursive: true })
  if (marker === 'structured') markSeed(f.target, release)
  if (marker === 'hash-only') write(join(f.target, SEED_MARKER), JSON.stringify({
    version: 1, release, packageSha256: packageHash(f.target),
  }))
  if (marker === 'unknown') write(join(f.target, SEED_MARKER), 'unknown\n')
  return f
}

for (const marker of ['structured', 'hash-only', 'none', 'unknown']) {
  test(`three-plugin ${marker} seed follows the four-plugin image`, async t => {
    const f = legacyVolume(t, marker)
    assert.deepEqual(basePlugins(ownership(f.target, f.next.source)), LEGACY_PLUGINS)
    const state = profileState({ profile: f.target, source: f.next.source, build: f.next.build, dshHome: f.dshHome })
    assert.equal(state.reason, 'update-required')
    assert.equal(state.plugins[ADAPTER], null)
    assert.equal(state.matchesImage, false)
    const result = await prepare(f, f.next)
    assert.equal(result.result, 'updated')
    assert.deepEqual(result.plugins, f.next.build.plugins)
    assert.equal(result.followsImage, true)
    assert.equal(parse(readFileSync(join(f.target, 'cordis.patch.yml'), 'utf8'))[0].insert[0].name, ADAPTER)
    const backup = join(f.dshHome, 'backups', readdirSync(join(f.dshHome, 'backups'))[0], 'automagik-web')
    for (const name of ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml']) {
      assert.deepEqual(readFileSync(join(backup, name)), readFileSync(join(f.old.source, name)))
    }
    assert.deepEqual(basePlugins(ownership(f.target, f.next.source)), PLUGINS)
    assertInstallInputs(f.target)
  })
}

test('same-release expansion preserves the owner override, Omni peer snapshot and literal undefined lock text', async t => {
  const f = legacyVolume(t, 'hash-only', ADAPTER_SINCE)
  const { name, spec } = addPlugin(f.target)
  const lockFile = join(f.target, 'pnpm-lock.yaml'), lock = parse(readFileSync(lockFile, 'utf8'))
  lock.snapshots['preserve-undefined'] = { marker: 'literal-undefined' }
  write(lockFile, stringify(lock))
  write(join(f.target, 'cordis.patch.yml'), disabledAdapter)
  const result = await prepare(f, f.next, ({ profile }) => {
    cpSync(join(f.target, 'node_modules', name), join(profile, 'node_modules', name), { recursive: true })
    successful(f.next.source)({ profile })
  })
  assert.equal(result.result, 'updated')
  const merged = readFileSync(join(f.target, 'cordis.patch.yml'), 'utf8')
  assert.ok(merged.includes('# Owner keeps this disabled.\n'))
  assert.ok(merged.endsWith('- id: multiuser-dsh\n  disabled: true # keep\n'))
  assert.equal(parse(merged)[0].insert[0].name, ADAPTER)
  const updated = parse(readFileSync(lockFile, 'utf8'))
  const omni = updated.importers['.'].dependencies[name]
  assert.equal(omni.specifier, spec)
  assert.deepEqual(updated.snapshots[`${name}@${omni.version}`], lock.snapshots[`${name}@${omni.version}`])
  assert.deepEqual(updated.snapshots['preserve-undefined'], { marker: 'literal-undefined' })
  assert.ok(updated.importers['.'].dependencies[ADAPTER])
  assertInstallInputs(f.target)
  write(join(f.target, 'cordis.patch.yml'), '# Owner deleted the adapter row.\n')
  assert.equal((await prepare(f, f.next)).result, 'matching-image')
  assert.equal(readFileSync(join(f.target, 'cordis.patch.yml'), 'utf8'), '# Owner deleted the adapter row.\n')
})

for (const [version, expected] of [[ADAPTER_SINCE, 'updated'], ['3.160.7', 'newer-than-image']]) {
  test(`legacy base with a hoisted adapter ${version} reports ${expected}`, async t => {
    const f = legacyVolume(t, 'structured', ADAPTER_SINCE)
    const { name, spec } = addPlugin(f.target)
    write(join(f.target, 'node_modules', ADAPTER, 'package.json'), JSON.stringify({ name: ADAPTER, version }))
    const lockFile = join(f.target, 'pnpm-lock.yaml'), lock = parse(readFileSync(lockFile, 'utf8'))
    lock.snapshots[`${name}@${lock.importers['.'].dependencies[name].version}`].dependencies = { [ADAPTER]: version }
    lock.packages[`${ADAPTER}@${version}`] = { resolution: { integrity: 'sha512-TRANSITIVE' } }
    lock.snapshots[`${ADAPTER}@${version}`] = {}
    const oldLock = stringify(lock)
    write(lockFile, oldLock)
    const state = profileState({ profile: f.target, source: f.next.source, build: f.next.build, dshHome: f.dshHome })
    assert.equal(state.matchesImage, false)
    assert.equal(state.followsImage, false)
    assert.equal(state.reason, expected === 'updated' ? 'update-required' : expected)
    const result = await prepare(f, f.next, ({ profile }) => {
      assert.equal(expected, 'updated', 'the newer adapter must prevent install')
      cpSync(join(f.target, 'node_modules', name), join(profile, 'node_modules', name), { recursive: true })
      successful(f.next.source)({ profile })
    })
    assert.equal(result.result, expected)
    if (expected === 'updated') {
      const updated = parse(readFileSync(lockFile, 'utf8'))
      assert.equal(updated.importers['.'].dependencies[name].specifier, spec)
      assert.ok(updated.importers['.'].dependencies[ADAPTER])
      assert.equal(parse(readFileSync(join(f.target, 'cordis.patch.yml'), 'utf8'))[0].insert[0].name, ADAPTER)
      const backup = join(f.dshHome, 'backups', readdirSync(join(f.dshHome, 'backups'))[0], 'automagik-web')
      assert.equal(readFileSync(join(backup, 'pnpm-lock.yaml'), 'utf8'), oldLock)
    } else {
      assert.equal(result.plugins[ADAPTER], version)
      assert.equal(readFileSync(lockFile, 'utf8'), oldLock)
      assert.equal(existsSync(join(f.dshHome, 'backups')), false)
    }

    const signedVersion = '3.160.8'
    const { store } = installSignedProfile(f.target, signedVersion)
    write(join(store, 'state.json'), '{"version":1,"phase":"healthy"}')
    const signed = await prepare(f, f.next, () => assert.fail('a signed-ahead profile must stay installed'))
    const reason = expected === 'updated' ? 'signed-update-ahead' : 'newer-than-image'
    assert.equal(signed.result, reason)
    assert.equal(signed.reason, reason)
    assert.equal(signed.followsImage, false)
    assert.equal(signed.ownerManaged, false)
    assert.equal(signed.plugins[ADAPTER], version)
    assert.ok(LEGACY_PLUGINS.every(name => signed.plugins[name] === signedVersion))
    const view = join(f.dir, 'data', GATE_VIEW)
    mkdirSync(view)
    writeProfileState(view, signed)
    const published = readProfileState(view, f.next.build)
    assert.equal(published.reason, reason)
    assert.deepEqual(published.plugins, signed.plugins)
  })
}

test('stage refuses an absolute symlinked lock and keeps the external bytes', async t => {
  const f = legacyVolume(t, 'structured')
  const lock = join(f.target, 'pnpm-lock.yaml'), external = join(f.dir, 'shared-lock.yaml')
  const raw = readFileSync(lock)
  renameSync(lock, external)
  symlinkSync(external, lock)
  const pkg = readFileSync(join(f.target, 'package.json'))
  const result = await prepare(f, f.next, () => assert.fail('symlinked lock reached install'))
  assert.equal(result.reason, 'update-rolled-back')
  assert.equal(result.plugins[ADAPTER], null)
  assert.equal(readlinkSync(lock), external)
  assert.deepEqual(readFileSync(external), raw)
  assert.deepEqual(readFileSync(join(f.target, 'package.json')), pkg)
})

test('a symlinked live profile root leaves the external installation byte-equal', async t => {
  const f = legacyVolume(t, 'structured')
  const external = join(f.dir, 'external-profile')
  renameSync(f.target, external)
  symlinkSync(external, f.target)
  const files = ['package.json', 'pnpm-lock.yaml', SEED_MARKER, ...LEGACY_PLUGINS.flatMap(name =>
    ['package.json', 'main.js'].map(file => join('node_modules', name, file)))]
  const before = files.map(file => readFileSync(join(external, file)))
  const result = await prepare(f, f.next, () => assert.fail('symlinked profile reached install'))
  assert.equal(result.result, 'invalid-profile')
  assert.equal(result.followsImage, false)
  assert.equal(readlinkSync(f.target), external)
  assert.equal(existsSync(join(f.dshHome, 'backups')), false)
  assert.deepEqual(files.map(file => readFileSync(join(external, file))), before)
})

test('stage refuses a symlinked workspace YAML and preserves the live and external files', async t => {
  const f = legacyVolume(t, 'structured')
  const workspace = join(f.target, 'pnpm-workspace.yaml'), external = join(f.dir, 'shared-workspace.yaml')
  const files = ['package.json', 'pnpm-lock.yaml', SEED_MARKER, ...LEGACY_PLUGINS.map(name =>
    join('node_modules', name, 'package.json'))]
  const before = files.map(file => readFileSync(join(f.target, file)))
  renameSync(workspace, external)
  const externalBytes = readFileSync(external)
  symlinkSync(external, workspace)
  let installed = false
  const result = await prepare(f, f.next, () => { installed = true })
  assert.equal(result.result, 'update-rolled-back')
  assert.equal(installed, false)
  assert.equal(readlinkSync(workspace), external)
  assert.deepEqual(readFileSync(external), externalBytes)
  assert.deepEqual(files.map(file => readFileSync(join(f.target, file))), before)
})

for (const location of ['.plugin-manager', '.plugin-manager/logs']) {
  test(`stage refuses a symlinked ${location} before install and preserves its external directory`, async t => {
    const f = legacyVolume(t, 'structured')
    const path = join(f.target, location), external = join(f.dir, 'shared-manager')
    const existing = join(external, 'existing.log')
    const before = Buffer.from('externally owned\n')
    write(existing, before)
    mkdirSync(dirname(path), { recursive: true })
    symlinkSync(external, path)
    let installed = false

    const result = await prepare(f, f.next, () => { installed = true })
    assert.equal(result.result, 'update-rolled-back')
    assert.equal(result.plugins[ADAPTER], null)
    assert.equal(installed, false)
    assert.equal(readlinkSync(path), external)
    assert.deepEqual(readdirSync(external), ['existing.log'])
    assert.deepEqual(readFileSync(existing), before)
  })
}

for (const location of ['vendor', 'archive', 'cordis.patch.yml']) {
  test(`stage refuses a symlinked ${location} and preserves its external target`, async t => {
    const f = legacyVolume(t, 'structured')
    const spec = JSON.parse(readFileSync(join(f.next.source, 'package.json'))).dependencies[ADAPTER]
    const path = join(f.target, location === 'archive' ? spec.slice('file:'.length) : location)
    const external = join(f.dir, 'shared')
    if (location === 'vendor') {
      renameSync(path, external)
      write(join(external, 'untouched'), 'externally owned')
    } else {
      rmSync(path, { force: true })
      write(external, 'externally owned')
    }
    symlinkSync(external, path)
    const result = await prepare(f, f.next, () => assert.fail('symlinked input reached install'))
    assert.equal(result.reason, 'update-rolled-back')
    assert.equal(readlinkSync(path), external)
    assert.equal(readFileSync(location === 'vendor' ? join(external, 'untouched') : external, 'utf8'), 'externally owned')
  })
}

test('migration preserves owner archive identities and prunes only unreferenced old base archives', async t => {
  const f = legacyVolume(t, 'structured')
  const added = '@example/owner', pkgFile = join(f.target, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
  const oldBots = pkg.dependencies['@automagik/bots-dsh'], ownerSpec = `${oldBots}.owner.tgz`
  const unowned = 'vendor/automagik-multiuser-dsh-3.160.5.tgz'
  pkg.dependencies[added] = ownerSpec
  write(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`)
  write(join(f.target, 'node_modules', added, 'package.json'), JSON.stringify({ name: added, version: '1.2.3' }))
  write(join(f.target, ownerSpec.slice('file:'.length)), 'owner archive')
  write(join(f.target, unowned), 'pre-existing adapter archive')
  const lockFile = join(f.target, 'pnpm-lock.yaml'), lock = parse(readFileSync(lockFile, 'utf8'))
  const ownerEntry = { specifier: ownerSpec, version: ownerSpec }
  lock.importers['.'].dependencies[added] = ownerEntry
  lock.packages[`${added}@${ownerSpec}`] = { resolution: { tarball: ownerSpec } }
  const ownerText = `owner note @${oldBots}`
  lock.snapshots[`${added}@${ownerSpec}`] = { ownerText }
  // pnpm also accepts a relative tarball path in a resolution. This lock reference
  // is retained as written and the old archive it uses must survive pruning.
  const oldAcp = pkg.dependencies['@automagik/acp-dsh'].slice('file:'.length)
  lock.packages['@example/file@1.2.3'] = { resolution: { tarball: oldAcp } }
  write(lockFile, stringify(lock))
  const result = await prepare(f, f.next, ({ profile }) => {
    cpSync(join(f.target, 'node_modules', added), join(profile, 'node_modules', added), { recursive: true })
    successful(f.next.source)({ profile })
  })
  assert.equal(result.result, 'updated')
  const updated = parse(readFileSync(lockFile, 'utf8'))
  assert.deepEqual(updated.importers['.'].dependencies[added], ownerEntry)
  assert.deepEqual(updated.packages[`${added}@${ownerSpec}`], lock.packages[`${added}@${ownerSpec}`])
  assert.deepEqual(updated.snapshots[`${added}@${ownerSpec}`], { ownerText })
  assert.equal(readFileSync(join(f.target, ownerSpec.slice('file:'.length)), 'utf8'), 'owner archive')
  assert.equal(readFileSync(join(f.target, unowned), 'utf8'), 'pre-existing adapter archive')
  assert.equal(existsSync(join(f.target, oldAcp)), true)
  assert.equal(existsSync(join(f.target, oldBots.slice('file:'.length))), false)
})

test('clean legacy migration writes the canonical image manifest and can be adopted again', async t => {
  const f = legacyVolume(t, 'structured')
  assert.equal((await prepare(f, f.next)).result, 'updated')
  assert.deepEqual(readFileSync(join(f.target, 'package.json')), readFileSync(join(f.next.source, 'package.json')))
  rmSync(join(f.target, SEED_MARKER))
  const restarted = await prepare(f, f.next, () => assert.fail('matching seed should only be adopted'))
  assert.equal(restarted.result, 'matching-image')
  assert.equal(restarted.followsImage, true)
  assert.equal(restarted.ownerManaged, false)
  assert.equal(existsSync(join(f.target, SEED_MARKER)), true)
})

test('swap recovery keeps a valid previous profile when the target base is unspecified or incomplete', async t => {
  const f = legacyVolume(t, 'structured')
  const previous = `${f.target}.image-previous`
  cpSync(f.target, previous, { recursive: true })
  const savedMarker = readFileSync(join(previous, SEED_MARKER))
  const acp = LEGACY_PLUGINS[0]
  const incomplete = { dependencies: { [acp]: JSON.parse(savedMarker).imagePackage.dependencies[acp] } }
  const unspecified = { dependencies: {} }
  for (const imagePackage of [{}, { dependencies: { '@example/extra': 'file:vendor/extra.tgz' } }, incomplete, unspecified]) {
    if (imagePackage === incomplete) for (const name of LEGACY_PLUGINS.slice(1)) {
      rmSync(join(f.target, 'node_modules', name), { recursive: true })
    }
    if (imagePackage === unspecified) for (const name of PLUGINS) {
      write(join(f.target, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '3.160.4' }))
    }
    const marker = JSON.stringify({ ...JSON.parse(savedMarker), imagePackage })
    write(join(f.target, SEED_MARKER), marker)
    await assert.rejects(prepare(f, f.next, () => assert.fail('incomplete swap reached install')), /Incomplete image profile swap/)
    assert.equal(readFileSync(join(f.target, SEED_MARKER), 'utf8'), marker)
    assert.deepEqual(readFileSync(join(previous, SEED_MARKER)), savedMarker)
    assert.ok(LEGACY_PLUGINS.every(name => installedPlugins(previous)[name] === '3.160.4'))
  }
})

test('migration refuses different bytes at the exact candidate adapter archive path and accepts equal bytes', async t => {
  const f = legacyVolume(t, 'structured')
  const spec = JSON.parse(readFileSync(join(f.next.source, 'package.json'))).dependencies[ADAPTER]
  const archive = join(f.target, spec.slice('file:'.length)), ownerBytes = Buffer.from('owner archive')
  write(archive, ownerBytes)
  const paths = [archive, ...['package.json', 'pnpm-lock.yaml', SEED_MARKER].map(file => join(f.target, file))]
  const before = paths.map(path => readFileSync(path))
  let installed = false
  const result = await prepare(f, f.next, args => { installed = true; successful(f.next.source)(args) })
  assert.equal(result.result, 'update-rolled-back')
  assert.equal(installed, false)
  assert.equal(result.plugins[ADAPTER], null)
  assert.deepEqual(paths.map(path => readFileSync(path)), before)

  const imageBytes = packPlugin(join(f.next.source, 'node_modules', ADAPTER))
  write(archive, imageBytes)
  assert.equal((await prepare(f, f.next)).result, 'updated')
  assert.deepEqual(readFileSync(archive), imageBytes)
  assertInstallInputs(f.target)
})

test('a late owner setting edit cancels cutover and survives the retry', async t => {
  const f = legacyVolume(t, 'structured')
  const file = join(f.target, 'follow-smoke-owner-setting')
  write(file, 'old setting')
  const result = await prepare(f, f.next, args => {
    successful(f.next.source)(args)
    write(file, 'late owner setting')
  })
  assert.equal(result.reason, 'update-rolled-back')
  assert.equal(result.plugins[ADAPTER], null)
  assert.equal(readFileSync(file, 'utf8'), 'late owner setting')
  assert.equal((await prepare(f, f.next)).result, 'updated')
  assert.equal(readFileSync(file, 'utf8'), 'late owner setting')
})

for (const editRoot of [false, true]) {
  const name = editRoot ? 'a permission-only profile directory edit' : 'a permission-only owner edit'
  test(`${name} cancels cutover and survives the retry`, async t => {
    const f = legacyVolume(t, 'structured')
    const file = join(f.target, 'owner-setting')
    write(file, 'owner setting')
    const path = editRoot ? f.target : file
    const mode = editRoot ? 0o700 : 0o600
    chmodSync(path, editRoot ? 0o755 : 0o644)
    const before = statSync(path)
    const result = await prepare(f, f.next, args => {
      successful(f.next.source)(args)
      chmodSync(path, mode)
    })
    const after = statSync(path)
    assert.equal(result.result, 'update-rolled-back')
    assert.equal(result.plugins[ADAPTER], null)
    assert.equal(after.size, before.size)
    assert.equal(after.mtimeMs, before.mtimeMs)
    assert.equal(after.mode & 0o7777, mode)
    assert.equal((await prepare(f, f.next)).result, 'updated')
    assert.equal(statSync(path).mode & 0o7777, mode)
    assert.equal(readFileSync(file, 'utf8'), 'owner setting')
  })
}

test('owner-installed same-version adapter on a legacy base keeps its bytes, lock and vendor files', async t => {
  const f = legacyVolume(t, 'structured')
  const pkgFile = join(f.target, 'package.json'), pkg = JSON.parse(readFileSync(pkgFile))
  pkg.dependencies[ADAPTER] = 'file:vendor/owner-adapter-undefined.tgz'
  write(pkgFile, JSON.stringify(pkg, null, 2) + '\n')
  const file = join(f.target, 'node_modules', ADAPTER, 'package.json')
  write(file, JSON.stringify({ name: ADAPTER, version: ADAPTER_SINCE, description: 'owner bytes' }))
  const archive = join(f.target, pkg.dependencies[ADAPTER].slice('file:'.length))
  write(archive, 'custom adapter')
  addPlugin(f.target)
  const paths = [pkgFile, file, archive, join(f.target, 'pnpm-lock.yaml')]
  const bytes = paths.map(path => readFileSync(path))
  assert.equal((await prepare(f, f.next, () => assert.fail('owner adapter replaced'))).result, 'owner-managed')
  assert.deepEqual(paths.map(path => readFileSync(path)), bytes)
  assert.equal(existsSync(join(f.dshHome, 'backups')), false)
})

test('mergeImageRows handles empty, comment-only, empty sequence, pre-existing and same-id foreign inserts', t => {
  const f = legacyVolume(t, 'structured')
  const file = join(f.target, 'cordis.patch.yml')
  for (const before of ['', '# Owner comment\n', '[]\n', disabledAdapter]) {
    write(file, before)
    mergeImageRows(f.next.source, f.target)
    const after = readFileSync(file, 'utf8')
    assert.equal(parse(after)[0].insert[0].name, ADAPTER)
    if (before === disabledAdapter) {
      assert.ok(after.includes('# Owner keeps this disabled.\n'))
      assert.ok(after.endsWith('- id: multiuser-dsh\n  disabled: true # keep\n'))
    } else if (before.startsWith('#')) assert.ok(after.includes(before))
  }
  for (const before of [adapterPatch, adapterPatch.replace(ADAPTER, '@owner/adapter')]) {
    write(file, before)
    mergeImageRows(f.next.source, f.target)
    assert.equal(readFileSync(file, 'utf8'), before)
  }
})

test('malformed owner patch keeps the legacy live profile intact and reports rollback', async t => {
  const f = legacyVolume(t, 'structured')
  const files = ['package.json', 'cordis.patch.yml', 'pnpm-lock.yaml', SEED_MARKER]
  write(join(f.target, 'cordis.patch.yml'), 'owner settings: [\n')
  const bytes = files.map(name => readFileSync(join(f.target, name)))
  let installed = false
  const result = await prepare(f, f.next, () => { installed = true })
  assert.equal(installed, false)
  assert.equal(result.result, 'update-rolled-back')
  assert.equal(result.reason, 'update-rolled-back')
  assert.equal(result.plugins[ADAPTER], null)
  assert.deepEqual(files.map(name => readFileSync(join(f.target, name))), bytes)
})

for (const name of ['cordis.patch.yml', 'pnpm-lock.yaml']) {
  test(`a late ${name} edit cancels adapter cutover and survives the retry`, async t => {
    const f = legacyVolume(t, 'structured')
    const path = join(f.target, name)
    // The legacy seed has an empty sequence; use a comment-only profile before inserting.
    if (name === 'cordis.patch.yml') write(path, '# Legacy patch\n')
    const updated = readFileSync(path, 'utf8') + '# Late owner change\n'
    const result = await prepare(f, f.next, args => {
      successful(f.next.source)(args)
      write(path, updated)
    })
    assert.equal(result.reason, 'update-rolled-back')
    assert.equal(result.plugins[ADAPTER], null)
    assert.equal(readFileSync(path, 'utf8'), updated)
    assert.equal((await prepare(f, f.next)).result, 'updated')
    if (name === 'cordis.patch.yml') assert.ok(readFileSync(path, 'utf8').includes(updated))
  })
}
