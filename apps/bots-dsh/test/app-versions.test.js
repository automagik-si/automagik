import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { appVersions } from '../src/host/app-versions.js'
import { imageStatus, SERVER_LANE_URL } from '../src/host/image-status.js'

const revision = 'a'.repeat(40)
const record = (version, commit = revision) => ({ schema: 1, image: 'ghcr.io/automagik-si/automagik-server', version, revision: commit })

test('About reports only active plugin versions and bounded image facts independently of the legacy check', async t => {
  const root = mkdtempSync(join(tmpdir(), 'app-versions-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const profile = join(root, 'profiles', 'web'), modules = join(profile, 'node_modules')
  const entries = []
  const plugin = (name, version, state, disabled) => {
    const manifest = join(modules, name, 'package.json')
    mkdirSync(dirname(manifest), { recursive: true })
    writeFileSync(manifest, JSON.stringify({ name, version }))
    if (state !== undefined) entries.push({ options: { name }, fiber: { state }, disabled })
  }
  plugin('@automagik/multiuser-dsh', '3.187.2', 2)
  plugin('@automagik/bots-dsh', '3.187.2+build', 2)
  plugin('@automagik/disabled-dsh', '3.187.2', 2, true)
  plugin('@automagik/failed-dsh', '3.187.2', 3)
  plugin('@automagik/unloaded-dsh', '3.187.2')
  plugin('@automagik/invalid-dsh', '3.187', 2)
  plugin('@automagik/secret-dsh', '3.187.2-sk-abcdefghijklmnop', 2)
  const outside = join(root, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'package.json'), JSON.stringify({ name: '@automagik/linked-dsh', version: '1.2.3' }))
  symlinkSync(outside, join(modules, '@automagik/linked-dsh'), 'dir')
  entries.push({ options: { name: '@automagik/linked-dsh' }, fiber: { state: 2 } })
  const rt = { config: { updateCheck: false }, ctx: { get: name => ({
    loader: { entries: () => entries.values(), import: async () => ({ getDshRuntimeVersion: () => '0.2.2-rc.5' }) },
    profileContext: { dir: profile },
  })[name] } }
  const facts = { automagik: '3.187.2', revision, am: '3.187.1', herdrCore: '1.2.3', dsh: '0.2.1' }
  const info = await appVersions(rt, {
    env: { AUTOMAGIK_IMAGE_BUILD: JSON.stringify(facts), AUTOMAGIK_MULTIUSER: '1' },
    fetch: async url => { assert.equal(url, SERVER_LANE_URL); return Response.json(record('3.187.3')) },
  })
  assert.deepEqual(info, {
    version: 1, mode: 'multiuser', app: facts.automagik, revision, am: facts.am, herdrCore: facts.herdrCore, dsh: '0.2.2-rc.5',
    update: { supervised: false, off: false, auto: true, skip: null }, image: { state: 'newer', latest: '3.187.3' },
    plugins: [{ name: '@automagik/bots-dsh', version: '3.187.2+build' }, { name: '@automagik/multiuser-dsh', version: '3.187.2' }],
  })
})

test('the server-lane record is cached and distinguishes a new revision from a new version', async () => {
  let at = Date.now() + 31 * 60_000, downloads = 0
  let latest = record('3.187.3')
  const fetch = async () => { downloads++; return Response.json(latest) }
  const state = (automagik, commit = revision) => imageStatus({ running: { automagik, revision: commit }, now: () => at, fresh: true, fetch })
  assert.equal((await state('3.187.3')).state, 'current')
  assert.equal((await state('3.187.3', 'b'.repeat(40))).state, 'rebuilt')
  assert.equal((await state('3.188.0')).state, 'older')
  assert.equal(downloads, 1)
  assert.equal((await state('3.187.3', 'unknown')).state, 'unknown')
  latest = { ...latest, image: 'example.invalid/automagik' }
  at += 60_000
  assert.deepEqual(await state('3.187.3'), { state: 'unknown', latest: null })
  assert.equal(downloads, 2)
})
