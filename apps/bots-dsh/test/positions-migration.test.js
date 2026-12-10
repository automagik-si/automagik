import assert from 'node:assert/strict'
import test from 'node:test'
import { migratePositions } from '../src/host/positions.js'
import { chiefNeedsRecovery, chiefOf, isChief } from '../src/shared/positions.js'

const env = {
  linked: false,
  denyLimit: 64,
  orchestrator: { version: '1.0.0' },
  attachedAt: '2026-01-01T00:00:00.000Z',
  source: { file: 'state.json.pre-positions-fixture', sha256: 'a'.repeat(64) },
}

test('chooses the first eligible legacy Main and saves the original live ordering separately', () => {
  const legacy = {
    mainBotIds: ['gone', 'private', 'second', 'first'],
    bots: { first: {}, second: {}, private: { private: true } },
  }
  const { patch } = migratePositions(legacy, env)
  assert.equal(chiefOf(patch), 'second')
  assert.equal(isChief(patch, 'first'), false)
  assert.deepEqual(patch.mainBotIds, ['second', 'private', 'first'])
  assert.deepEqual(patch.positionsFrom.mainBotIds, ['private', 'second', 'first'])
  assert.deepEqual(legacy.mainBotIds, ['gone', 'private', 'second', 'first'])
  assert.deepEqual(patch.teams, {})
})

test('a nonempty legacy roster without an eligible chief defers; inconsistent marked state holds', () => {
  const state = { mainBotIds: ['gone'], bots: { a: {} } }
  assert.equal(migratePositions(state, env).status, 'no-eligible-chief')
  assert.equal(chiefNeedsRecovery({ ...state, positions: 1, chiefId: 'a' }), true)
  assert.equal(chiefNeedsRecovery({ ...state, positions: 1, chiefId: 'a', mainBotIds: ['a'] }), false)
})

test('linked legacy operators retain preferences and explicit role decisions', () => {
  const pin = { id: 'orchestrator', source: 'registry', version: '1.0.0', attachedAt: env.attachedAt, grants: [] }
  const state = { mainBotIds: ['a'], bots: { a: {
    shell: true, computer: { level: 'view', apps: {} },
    denyTools: ['schedule_edit', 'read'], roles: [pin],
  } } }
  const { patch } = migratePositions(state, { ...env, linked: true, provider: { version: 'fixture' } })
  const bot = patch.bots.a
  assert.equal(bot.shell, true)
  assert.equal(bot.computer.level, 'view')
  assert.deepEqual(bot.roles, [pin])
  assert.deepEqual(patch.legacyTaskStart, [])
  // RFC 0050 amendment: the chief is never a legacy Omni operator; it keeps only its own denials.
  assert.deepEqual(patch.positionsFrom.omni.operators, [])
  assert.ok(!bot.denyTools.includes('bash'))
  assert.ok(bot.denyTools.includes('schedule_edit'))
  assert.ok(!bot.denyTools.includes('office_render'))
  assert.ok(!(bot.filesMirror?.added ?? []).includes('read'))
  assert.ok(!bot.denyTools.includes('start_task'))
})

test('unknown linkage defers and unlinked migration preserves every role slot', () => {
  const bots = {
    a: { kind: 'genie' },
    b: { kind: 'genie', roles: [] },
    c: { roles: [{ id: 'orchestrator', version: '1.0.0', source: 'registry', grants: [] }] },
  }
  const state = { mainBotIds: ['a', 'b', 'c'], bots }
  assert.equal(migratePositions(state, { ...env, linked: undefined }).status, 'unknown-omni-linkage')
  const { patch } = migratePositions(state, env)
  assert.equal(Object.hasOwn(patch.bots.a, 'roles'), false)
  assert.strictEqual(patch.bots.b.roles, bots.b.roles)
  assert.strictEqual(patch.bots.c.roles, bots.c.roles)
  assert.deepEqual(patch.legacyTaskStart, ['a', 'b', 'c'])
})
