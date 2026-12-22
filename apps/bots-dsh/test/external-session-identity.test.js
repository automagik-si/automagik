// #2643: the identity an ACP agent gets in a Session another plugin runs for a Bot (an Omni
// thread, an Answer Mode child). Every Bot, Session and text here is made up.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install as installExtend } from '../src/host/extend.js'
import { install as installPrompt } from '../src/host/prompt.js'
import { fakeContext } from './fake-ctx.js'

const THREAD = 'Serve the sample chat set. Reply with thread_say.'
const ANSWER = 'Answer the sample person. Reply only with thread_say.'

function host(t) {
  let reader
  const ctx = fakeContext({ services: {
    acpAgents: { botIdentity(read) { reader = read; return () => { reader = undefined } } },
  } })
  const bots = new Map([
    ['ada', { id: 'ada', name: 'Ada', role: 'Reviewer', instructions: 'ADA-OWN-TEXT',
      extraDirs: ['/sample/folder'], speed: { model: 'acp-codex/sample', value: 'fast' } }],
    ['bia', { id: 'bia', name: 'Bia', role: 'Writer', instructions: 'BIA-OWN-TEXT' }],
  ])
  const warnings = []
  const rt = {
    ctx, warn: (...args) => warnings.push(args.join(' ')),
    botOf: id => bots.get(id),
    selfOf: id => ({ 'ada-chat': 'ada', 'ada-group': 'ada' })[id],
    roomOf: id => (id === 'relay' ? { id: 'room' } : undefined),
    isBotSession: id => id === 'ada-chat' || id === 'ada-group',
    taskOwners: new Map([['live-task', { botId: 'ada' }]]),
    pastOwners: new Map([['old-part', { botId: 'ada' }]]),
    state: { tasks: { 'saved-task': { from: 'ada' } } },
    scheduledNativeOwner: id => (id === 'scheduled' ? 'ada' : undefined),
    teamCurrent: () => true,
    solverPolicyOf: () => ({ state: 'none' }),
    // As native-tools.js answers: an external Session has no Bot of its own there.
    nativeToolsEligible: id => id === 'ada-chat',
    nativeToolsFor: id => id === 'ada-chat',
    extraDirsOfSession: () => ['/sample/folder'],
  }
  installExtend(rt)
  installPrompt(rt)
  t.after(() => ctx.dispose())
  const own = (sessionId, owner) => rt.hooks.sessionOwner(id => (id === sessionId ? owner : undefined))
  return { rt, bots, own, warnings, read: (id, options) => reader(id, options) }
}

test('thread and Answer Mode Sessions get the owner Bot and their own text, and no one else does', t => {
  const h = host(t)
  h.own('thread-1', { botId: 'ada', label: 'Sample', instructions: THREAD })
  h.own('answer-1', { botId: 'bia', label: 'Sample', instructions: ANSWER })
  const closed = { nativeTools: false, nativeToolsBlocked: true }
  // Exact objects: no folder, role prompt, speed, DSH tool request or other Bot's text.
  assert.deepEqual(h.read('thread-1'), { name: 'Ada', role: 'Reviewer', instructions: THREAD, ...closed })
  assert.deepEqual(h.read('answer-1'), { name: 'Bia', role: 'Writer', instructions: ANSWER, ...closed })
  for (const key of ['extraDirs', 'rolePrompt', 'speed', 'needsDshTools', 'nativeToolsAgent']) {
    assert.equal(h.read('thread-1')[key], undefined, key)
  }
  for (const id of ['thread-2', 'answer-1-child', 'ada', '', undefined]) assert.equal(h.read(id), undefined, String(id))
  assert.equal(h.read('ada-chat').instructions, 'ADA-OWN-TEXT')
})

test('a returned identity is a copy, and the Bot record and text are read fresh', t => {
  const h = host(t)
  let text = ANSWER
  h.own('answer-1', { botId: 'ada', get instructions() { return text } })
  h.read('answer-1').nativeTools = true
  h.read('answer-1').instructions = 'Changed copy.'
  assert.equal(h.read('answer-1').nativeTools, false)
  assert.equal(h.read('answer-1').instructions, ANSWER)
  text = 'Edited sample text.'
  h.bots.get('ada').name = 'Ada Two'
  assert.equal(h.read('answer-1').instructions, text)
  assert.equal(h.read('answer-1').name, 'Ada Two')
})

test('a Session the team host knows is never taken over by another plugin', t => {
  const h = host(t)
  const mine = ['ada-chat', 'ada-group', 'ada', 'relay', 'live-task', 'saved-task', 'old-part', 'scheduled']
  const before = mine.map(id => h.read(id)?.instructions)
  h.rt.hooks.sessionOwner(() => ({ botId: 'bia', instructions: 'OTHER-TEXT' }))
  assert.equal(h.read('free').instructions, 'OTHER-TEXT', 'the hook itself answers')
  assert.deepEqual(mine.map(id => h.read(id)?.instructions), before)
})

test('an owner with no text, or one that is not a text, sends no identity', t => {
  for (const instructions of [undefined, null, '', '  \n', 7, {}, [THREAD], Promise.resolve(THREAD), Promise.reject(new Error('sample'))]) {
    const h = host(t)
    h.own('thread-1', { botId: 'ada', instructions })
    assert.equal(h.read('thread-1'), undefined)
  }
})

test('an unknown, unreadable or disputed owner sends no identity', t => {
  const text = { instructions: THREAD }
  const cases = {
    'unknown Bot': h => h.own('thread-1', { botId: 'gone', ...text }),
    'no Bot': h => h.own('thread-1', { ...text }),
    'null owner': h => h.own('thread-1', null),
    'promised owner': h => h.own('thread-1', Promise.resolve({ botId: 'ada', ...text })),
    'another Bot claims it': h => { h.own('thread-1', { botId: 'ada', ...text }); h.own('thread-1', { botId: 'bia' }) },
    'two texts': h => { h.own('thread-1', { botId: 'ada', ...text }); h.own('thread-1', { botId: 'ada', ...text }) },
    'a hook throws': h => { h.own('thread-1', { botId: 'ada', ...text }); h.rt.hooks.sessionOwner(() => { throw new Error('x') }) },
    'stale team': h => { h.own('thread-1', { botId: 'ada', ...text }); h.rt.teamCurrent = () => false },
  }
  for (const [name, add] of Object.entries(cases)) {
    const h = host(t)
    add(h)
    assert.equal(h.read('thread-1'), undefined, name)
  }
  // An owner that names another Bot after its first answer.
  const h = host(t)
  let named = 'ada'
  h.rt.hooks.sessionOwner(() => { const botId = named; named = 'bia'; return { botId, ...text } })
  assert.equal(h.read('thread-1'), undefined)
})

// Each case changes one thing while the identity is being resolved. `change` runs once, when the
// text is read, and `h.read` and the runtime's own answer must both be nothing.
test('a text is sent only if its hook, the registrations, the Bot and the team stay the same', t => {
  const cases = {
    'its hook is removed': ({ off }) => off(),
    'another hook is added': ({ h }) => h.own('other', { botId: 'bia' }),
    'the hook beside it is removed': ({ offBeside }) => offBeside(),
    'the owner names another Bot': ({ owner }) => { owner.botId = 'bia' },
    'the owner has another label': ({ owner }) => { owner.label = 'Other' },
    'the Bot is removed': ({ h }) => h.bots.delete('ada'),
    'the Bot is replaced': ({ h }) => h.bots.set('ada', { ...h.bots.get('ada'), name: 'Ada Two' }),
    'the team is no longer current': ({ h }) => { h.rt.teamCurrent = () => false },
  }
  const asks = { identity: h => h.read('thread-1'), runtime: h => h.rt.extended.sessionInstructions('thread-1') }
  const resolve = (ask, change) => {
    const h = host(t)
    const world = { h, offBeside: h.own('thread-1', { botId: 'ada', label: 'Beside' }) }
    let changed = false
    world.owner = { botId: 'ada', label: 'Sample', get instructions() {
      if (!changed) { changed = true; change(world) }
      return THREAD
    } }
    world.off = h.own('thread-1', world.owner)
    const answer = ask(h)
    assert.equal(changed, true)
    assert.doesNotMatch(h.warnings.join(), /sample chat set/)
    return answer
  }
  const sent = []
  for (const [asked, ask] of Object.entries(asks)) {
    assert.equal(resolve(ask, () => {})?.instructions, THREAD, `${asked}: nothing changes`)
    for (const [name, change] of Object.entries(cases)) if (resolve(ask, change) !== undefined) sent.push(`${asked}: ${name}`)
  }
  assert.deepEqual(sent, [])
})

test('two hooks that take turns for one Bot send neither text', t => {
  // Same Bot and label from both, so only the hook that answers tells them apart.
  for (const when of ['after the first answer', 'when the text is read']) {
    const h = host(t)
    let turn = 'first'
    const hook = (name, text) => h.rt.hooks.sessionOwner(() => {
      if (turn !== name) return undefined
      if (when === 'after the first answer') turn = 'second'
      return { botId: 'ada', label: 'Sample', get instructions() { turn = 'second'; return text } }
    })
    // The later one is asked first, so one round never gets an answer from both.
    hook('second', ANSWER)
    hook('first', THREAD)
    assert.equal(h.read('thread-1'), undefined, when)
    // Once the second hook is the steady owner, its text is the one sent.
    assert.equal(h.read('thread-1').instructions, ANSWER, when)
  }
})

test('a second owner hook that names the same Bot without a text changes nothing', t => {
  const h = host(t)
  h.own('thread-1', { botId: 'ada', label: 'Other' })
  h.own('thread-1', { botId: 'ada', label: 'Sample', instructions: THREAD })
  assert.equal(h.read('thread-1').instructions, THREAD)
})

test('a text that cannot be read is not logged, and removing the hook removes the identity', t => {
  const h = host(t)
  const offBad = h.own('thread-1', { botId: 'ada', get instructions() { throw new Error('SECRET-SAMPLE') } })
  assert.equal(h.read('thread-1'), undefined)
  assert.equal(h.warnings.length, 1)
  assert.doesNotMatch(h.warnings[0], /SECRET-SAMPLE|thread-1/)
  offBad()
  const off = h.own('thread-1', { botId: 'ada', instructions: THREAD })
  assert.equal(h.read('thread-1').instructions, THREAD)
  off()
  assert.equal(h.read('thread-1'), undefined)
})

test('a policy read and the notices that name an owner never read the text', t => {
  const h = host(t)
  let reads = 0
  h.own('thread-1', { botId: 'ada', label: 'Sample', get instructions() { reads += 1; return THREAD } })
  const policy = h.read('thread-1', { policy: true })
  assert.equal(policy.solverPolicy.state, 'none')
  assert.equal(policy.name, undefined)
  assert.deepEqual(h.rt.extended.sessionOwner('thread-1'), { botId: 'ada', label: 'Sample' })
  assert.equal(h.rt.extended.sessionBotOwner('thread-1'), 'ada')
  assert.equal(reads, 0)
  h.read('thread-1')
  assert.equal(reads, 1)
})

test('an external identity keeps the policy its Session already had', t => {
  const h = host(t)
  h.own('answer-1', { botId: 'ada', instructions: ANSWER })
  h.rt.solverPolicyOf = () => ({ state: 'solver', bot: h.bots.get('ada'), guarded: true, gateClosed: true })
  const identity = h.read('answer-1')
  assert.equal(identity.instructions, ANSWER)
  assert.deepEqual([identity.solver, identity.guardedSolver, identity.planGate], [true, true, true])
})
