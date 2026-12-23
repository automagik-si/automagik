// #2643: an identity for a Session another plugin runs (an Omni thread, an Answer Mode child), as
// bots-dsh sends it, reaches the agent as text only: the toolset stays the one a Session with no
// identity gets. Every name and text here is made up.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CLAUDE, CODEX, nativeWorld } from './fixtures/managed-native-world.js'

const none = { solverPolicy: { state: 'none' } }
const external = {
  name: 'Ada', role: 'Reviewer', instructions: 'Answer the sample person. Reply only with thread_say.',
  nativeTools: false, nativeToolsBlocked: true,
}

function world(t, hidden) {
  const w = nativeWorld(t, {
    hidden,
    identity: (id, request) => request?.policy ? none
      : id === 'answer-1' ? { ...external } : id === 'ada' ? { name: 'Ada', nativeTools: true } : undefined,
  })
  w.adapter.policyState = w.identityReaders.readState
  return w
}

test('Claude gets the external identity with its built-in tools off, whatever else is ON', async t => {
  // The hidden setting and the same Bot's own chat both say ON.
  const w = world(t, { Ada: true, 'answer-1': true })
  for (const id of ['answer-1', 'unknown', 'ada']) {
    const chunks = await w.chat(id).turn('hi')
    assert.equal(chunks.at(-1).reason.kind, 'stop', id)
  }
  const [answer, unknown, own] = w.events('new-session')
  const text = answer.systemPrompt
  assert.match(text, /^# Your identity\nYou are Ada, a Bot on the user's team\. Your role: Reviewer\.\n\nAnswer the sample person\. Reply only with thread_say\./)
  assert.equal(unknown.systemPrompt, undefined)
  assert.equal(answer.meta.disableBuiltInTools, true)
  assert.deepEqual(answer.meta, unknown.meta)
  assert.equal(own.meta.disableBuiltInTools, false)
  assert.equal(w.adapter.live.get('answer-1').native, false)
  assert.equal(w.adapter.bridgeOn(w.adapter.agents.get(CLAUDE), 'answer-1'), true)
})

test('an external identity decides no tool question differently from no identity at all', t => {
  const w = world(t, true)
  for (const provider of [CLAUDE, CODEX]) {
    for (const nativeSwitch of [undefined, 'config']) {
      const row = w.adapter.agents.get(provider)
      const agent = nativeSwitch ? Object.assign(row, { nativeSwitch }) : row
      const answers = id => [w.adapter.nativeOn(agent, id, provider), w.adapter.savedNativeOn(id, provider),
        w.adapter.roleToolsInDsh(id), w.adapter.bridgeDecision(agent, id), w.adapter.bridgeDecision(agent, id, true)]
      assert.deepEqual(answers('answer-1'), answers('unknown'), `${provider}/${nativeSwitch}`)
      assert.equal(answers('answer-1')[0], false)
    }
  }
})
