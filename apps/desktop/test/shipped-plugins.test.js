import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { AUTOMAGIK_PLUGINS } from '../src/lane.js'
import { PLUGINS as FOLLOWING } from '../scripts/follow-dsh.mjs'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')

// The plugins scripts/lane.ts releases on the plugin lane (its PLUGINS, not exported: it is a Bun
// script with Bun-only imports), so a plugin the release attaches is never left out of the lane
// the app reads, as Alex was (#2399 added it to the release, not to the app).
const releasedPlugins = () => {
  const list = read('../../../scripts/lane.ts').match(/^const PLUGINS = \[([^\]]*)\];$/m)
  assert.ok(list, 'scripts/lane.ts declares const PLUGINS')
  return [...list[1].matchAll(/'([\w-]+)'/g)].map(match => `@automagik/${match[1]}`)
}

test('the desktop lane updates every plugin the release lane ships', () => {
  assert.deepEqual([...AUTOMAGIK_PLUGINS].sort(), releasedPlugins().sort())
})

test('the desktop app ships Automagik Alex preinstalled, on, updated by the lane and following its DSH pin', () => {
  const alex = '@automagik/alex-dsh'
  const profile = JSON.parse(read('../profile/package.json'))
  assert.equal(profile.dependencies[alex], '*')
  assert.ok(profile.dsh.profile.bundles.includes(alex))
  assert.ok(AUTOMAGIK_PLUGINS.includes(alex))
  assert.ok(FOLLOWING.includes('alex-dsh'))
  assert.match(read('../src/main.js'), /'@automagik\/alex-dsh': 'Automagik Alex'/)
})
