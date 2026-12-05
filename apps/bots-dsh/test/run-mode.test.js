import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentAvatar, badgeOf, isLocalRoute, modelsFor } from '../src/client/agent-routes.js'
import { avatarAfter, createPayload, runModeNotes, startModel } from '../src/client/bot-draft.js'

// -----------------------------------------------------------------------------
// The form and the menus.

const CATALOG = [
  { ref: 'ds/flash', provider: 'ds', id: 'flash', name: 'Flash' },
  { ref: 'ds/nokey', provider: 'ds', id: 'nokey', name: 'No key', needsKey: true },
  { ref: 'local-devin-cli/default', provider: 'local-devin-cli', id: 'default', name: 'CLI default' },
  { ref: 'local-codex-cli/default', provider: 'local-codex-cli', id: 'default', name: 'CLI default' },
  { ref: 'local-codex-cli/gpt', provider: 'local-codex-cli', id: 'gpt', name: 'GPT' },
  { ref: 'local-acp-x/default', provider: 'local-acp-x', id: 'default', name: 'CLI default' },
]

test('a menu lists only what its Bot may pick', () => {
  const refs = ref => modelsFor(CATALOG, ref).map(model => model.ref)
  assert.deepEqual(refs('ds/flash'), ['ds/flash', 'ds/nokey'])
  assert.deepEqual(refs(undefined), ['ds/flash', 'ds/nokey'])
  assert.deepEqual(refs('local-codex-cli/gpt'), ['local-codex-cli/default', 'local-codex-cli/gpt'])
  assert.deepEqual(refs('local-acp-x/default'), ['local-acp-x/default'])
  assert.deepEqual(modelsFor(undefined, 'ds/flash'), [])
})

test('the form never starts on a local agent', () => {
  assert.equal(startModel({ models: CATALOG, prefs: { defaultBotModel: 'local-codex-cli/gpt' }, defaultModel: 'local-devin-cli/default' }), 'ds/flash')
  assert.equal(startModel({ models: CATALOG.filter(model => model.provider !== 'ds') }), '')
})

test('a new local Bot wears its CLI\'s logo only when it has no look of its own', () => {
  const look = { shape: 'whale', color: 'blue' }
  const worn = createPayload({ name: 'A', look, image: null, model: 'local-codex-cli/gpt' })
  assert.equal(worn.avatar.image, agentAvatar('local-codex-cli').image)
  const own = createPayload({ name: 'B', look, image: null, model: 'local-codex-cli/gpt', ownLook: true })
  assert.equal(own.avatar.image, undefined)
  const photo = createPayload({ name: 'C', look, image: 'data:image/png;base64,AA', model: 'local-codex-cli/gpt' })
  assert.equal(photo.avatar.image, 'data:image/png;base64,AA')
  assert.equal(createPayload({ name: 'D', look, image: null, model: 'ds/flash' }).avatar.image, undefined)
})

test('a Bot wearing its old CLI\'s logo changes it along; its own picture stays', () => {
  const logo = agentAvatar('local-codex-cli').image
  const wearing = { engine: 'local-codex-cli', avatar: { shape: 'whale', image: logo } }
  assert.deepEqual(avatarAfter(wearing, 'ds/flash'), { avatar: { shape: 'whale' } })
  assert.deepEqual(avatarAfter({ engine: 'local-codex-cli', avatar: { image: logo } }, 'ds/flash'), { avatar: null })
  assert.equal(avatarAfter(wearing, 'local-devin-cli/default').avatar.image, agentAvatar('local-devin-cli').image)
  assert.deepEqual(avatarAfter({ engine: 'local-codex-cli', avatar: { image: 'data:image/png;base64,AA' } }, 'ds/flash'), {})
  assert.deepEqual(avatarAfter({ avatar: { shape: 'whale' } }, 'local-codex-cli/default'), {})
})

test('the confirmation says what the change does to this Bot', () => {
  const roster = { rooms: [{ members: ['b'] }, { members: ['b', 'a'] }, { members: ['a'] }] }
  const plain = runModeNotes({ bot: { id: 'c' }, roster, target: 'ds/flash' })
  assert.equal(plain.length, 2)
  assert.match(plain[0], /^Its own chat starts/)
  const full = runModeNotes({ bot: { id: 'b', capabilities: ['x'], private: true }, roster, target: 'local-codex-cli/default', agent: { name: 'Codex', signedIn: false } })
  assert.match(full[0], /2 group chats/)
  assert.ok(full.some(note => /MCP servers and skills/.test(note)))
  assert.ok(full.some(note => /Codex is not signed in/.test(note)))
  assert.ok(full.some(note => /privacy rules/.test(note)))
  const toModel = runModeNotes({ bot: { id: 'b', capabilities: ['x'], private: true }, roster, target: 'ds/flash' })
  assert.equal(toModel.length, 2)
})

// The page reads the run mode from the route's prefix, so a model of DSH's own
// OpenCode provider is not shown as a local agent (#1059).
test('only prefixed routes count as local agents on the page', () => {
  assert.equal(isLocalRoute('opencode/glm-5'), false)
  assert.equal(isLocalRoute('local-opencode/default'), true)
  assert.deepEqual(badgeOf('local-codex-cli'), ['CX', 'green'])
  assert.deepEqual(badgeOf('local-acp-a1'), ['AC', 'rose'])
  assert.equal(badgeOf('codex-cli'), undefined)
})
