// The Apps page's Automagik overlay is separate data, not an edit to the upstream catalog.
// catalog.js is upstream's file and must keep merging cleanly on the next upstream sync, so
// this test proves both halves: the overlay owns different ids, and the file itself has no
// diff against the upstream base.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { CATALOG, CATEGORIES } from '../src/host/connectors/catalog.js'
import * as official from '../src/host/connectors/official.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const CATALOG_FILE = 'src/host/connectors/catalog.js'
const git = (...args) => execFileSync('git', ['-C', PLUGIN, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

const upstreamRef = () => {
  for (const ref of ['origin/dev', 'dev']) {
    try {
      git('rev-parse', '--verify', `${ref}^{commit}`)
      return ref
    } catch {}
  }
  return null
}

test('the official overlay is its own list and shadows no upstream id', () => {
  const { OFFICIAL_APPS, OFFICIAL_IDS } = official
  assert.deepEqual(OFFICIAL_IDS, ['omni', 'genie', 'claude', 'codex', 'antigravity', 'grok', 'hermes', 'omp'])
  assert.deepEqual(OFFICIAL_APPS.map(app => app.id), ['omni', 'genie'])
  const catalogIds = new Set(CATALOG.map(entry => entry.id))
  assert.deepEqual(OFFICIAL_IDS.filter(id => catalogIds.has(id)), [], 'an overlay id is never added to catalog.js')
  assert.deepEqual(CATEGORIES, ['dev', 'docs', 'work', 'design', 'data', 'commerce', 'search', 'mail'], 'the upstream categories stay as upstream has them')
  for (const app of OFFICIAL_APPS) {
    assert.equal(typeof app.about, 'string', `${app.id} has its own one-line text`)
    assert.equal(typeof app.kind, 'string', `${app.id} says what installing it means`)
  }
})

test('official connectors are their own list and collide with no catalog or overlay id', () => {
  const { OFFICIAL_CONNECTORS, OFFICIAL_CONNECTOR_IDS, OFFICIAL_IDS } = official
  assert.deepEqual(OFFICIAL_CONNECTOR_IDS, ['workit'])
  assert.deepEqual(OFFICIAL_CONNECTORS.map(entry => entry.id), OFFICIAL_CONNECTOR_IDS)
  const catalogIds = new Set(CATALOG.map(entry => entry.id))
  assert.deepEqual(OFFICIAL_CONNECTOR_IDS.filter(id => catalogIds.has(id)), [], 'an official connector is never added to catalog.js')
  assert.deepEqual(OFFICIAL_CONNECTOR_IDS.filter(id => OFFICIAL_IDS.includes(id)), [], 'an official connector is not an app or coding agent id')
  for (const entry of OFFICIAL_CONNECTORS) {
    assert.ok(CATEGORIES.includes(entry.category), `${entry.id} uses an upstream category`)
    assert.equal(typeof entry.about, 'string', `${entry.id} has its own one-line text`)
  }
})

test('Workit shows as the services it serves, every tile backed by the one workit connector', () => {
  const { OFFICIAL_CONNECTOR_APPS, OFFICIAL_CONNECTOR_IDS } = official
  assert.deepEqual(OFFICIAL_CONNECTOR_APPS.map(app => app.name), [
    'Gmail', 'Google Drive', 'Google Docs', 'Google Sheets', 'Google Slides', 'Google Calendar', 'Microsoft 365', 'Word (.docx)',
  ])
  assert.deepEqual(OFFICIAL_CONNECTOR_APPS.map(app => app.mark), [
    'mail-gmail', 'google-drive', 'google-docs', 'google-sheets', 'google-slides', 'google-calendar', 'microsoft-365', 'word-docx',
  ])
  assert.ok(Object.isFrozen(OFFICIAL_CONNECTOR_APPS))
  const ids = OFFICIAL_CONNECTOR_APPS.map(app => app.id)
  assert.equal(new Set(ids).size, ids.length)
  const taken = new Set([...CATALOG.map(entry => entry.id), ...official.OFFICIAL_IDS, ...OFFICIAL_CONNECTOR_IDS])
  for (const app of OFFICIAL_CONNECTOR_APPS) {
    assert.ok(Object.isFrozen(app) && Object.isFrozen(app.keywords))
    assert.equal(app.connectorId, 'workit', `${app.name} is served by Workit's one sign-in and mount`)
    assert.ok(!taken.has(app.id), `${app.id} is a tile, never a connector id`)
    assert.ok(app.keywords.includes('workit'))
    assert.equal(typeof app.about, 'string')
  }
})

test('coding agents have their own list in settings order and use the ACP routes', () => {
  const { CODING_AGENTS } = official
  assert.ok(Array.isArray(CODING_AGENTS))
  assert.deepEqual(CODING_AGENTS.map(agent => agent.id), ['claude', 'codex', 'antigravity', 'grok', 'hermes', 'omp'])
  for (const agent of CODING_AGENTS) assert.equal(agent.route, 'acp-' + agent.id)
})

test('the official role providers and visible upstream tiles are allow-listed', () => {
  const { OFFICIAL_ROLE_PROVIDERS, UPSTREAM_SHOWN_IDS } = official
  assert.deepEqual(OFFICIAL_ROLE_PROVIDERS, ['orchestrator'])
  assert.deepEqual(UPSTREAM_SHOWN_IDS, [])
  assert.ok(UPSTREAM_SHOWN_IDS.every(id => CATALOG.some(entry => entry.id === id)))
})

test('catalog.js has no diff against upstream dev, in the tree and in the commit', (t) => {
  const base = upstreamRef()
  if (base === null) return t.skip('no dev ref in this checkout; the gate command covers this')
  assert.equal(git('diff', base, '--', CATALOG_FILE).trim(), '', 'the working tree did not edit catalog.js')
  assert.equal(git('diff', `${base}...HEAD`, '--', CATALOG_FILE).trim(), '', 'the branch did not edit catalog.js')
})
