import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/model-state.js'
import { fakeContext } from './fake-ctx.js'

function bench({ model = 'deepseek/current', previousModel = 'deepseek/old' } = {}) {
  const ctx = fakeContext()
  const bot = { id: 'b1', name: 'Sample Bot', model, ...(previousModel === undefined ? {} : { previousModel }) }
  const saved = [], applied = []
  const rt = {
    ctx,
    state: { bots: { b1: bot } },
    botOf: id => rt.state.bots[id],
    chatOwners: new Map([['session-b1', 'b1']]),
    save: async () => { saved.push({ ...bot }) },
    warn() {},
    applyModel: async () => { applied.push(bot.model) },
    awaitingFirstAnswer: () => false,
  }
  install(rt)
  const session = { id: 'session-b1' }
  const listener = ctx.listeners.get('session/event')[0]
  const emit = (type, data, time) => listener(session, { type, data, time })
  return { rt, bot, saved, applied, emit }
}

const answer = ref => ({
  type: 'assistant/message',
  data: { message: { source: { kind: 'model', provider: ref.split('/')[0], model: ref.split('/').slice(1).join('/') } } },
})

test('an answer on the selected model confirms the pick', () => {
  const b = bench()
  b.emit('request/header', { header: { config: { provider: 'deepseek', model: 'current' } } }, 1000)
  assert.equal(b.rt.modelStateView().b1.requestStarted.ref, 'deepseek/current')
  const carried = answer('deepseek/current')
  b.emit(carried.type, carried.data, 2000)
  const view = b.rt.modelStateView().b1
  assert.equal(view.lastAnswer.ref, 'deepseek/current')
  assert.equal(view.answered, true)
  assert.equal(view.pending, false)
  assert.equal(b.bot.previousModel, 'deepseek/current')
})

test('after that answer a switch-type failure no longer moves the pick back', () => {
  const b = bench()
  b.emit(answer('deepseek/current').type, answer('deepseek/current').data, 2000)
  b.emit('turn/end', { reason: { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'Cannot switch to deepseek/current' } } }, 3000)
  assert.equal(b.bot.model, 'deepseek/current')
  assert.deepEqual(b.applied, [])
})

test('a late answer from the previous model retains its own attribution', () => {
  const b = bench({ model: 'deepseek/model-b', previousModel: 'deepseek/model-a' })
  const earlier = answer('deepseek/model-a')
  b.emit(earlier.type, earlier.data, 2000)
  const view = b.rt.modelStateView().b1
  assert.equal(view.lastAnswer.ref, 'deepseek/model-a')
  assert.equal(view.answered, false)
  assert.equal(view.pending, true)
  assert.equal(b.bot.previousModel, 'deepseek/model-a')
})
