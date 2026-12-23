// #2643: the identity an ACP agent gets in a Session another plugin runs for a Bot (an Omni
// thread, an Answer Mode child). Every Bot, Session and text here is made up.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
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
    // The second one is a task no Bot asked for.
    state: { tasks: { 'saved-task': { from: 'ada' }, 'plain-task': { title: 'Sample' } } },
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
  const mine = ['ada-chat', 'ada-group', 'ada', 'relay', 'live-task', 'saved-task', 'plain-task', 'old-part', 'scheduled']
  const before = mine.map(id => h.read(id)?.instructions)
  const asked = []
  let current
  h.rt.hooks.sessionOwner(() => ({ botId: 'bia', get instructions() { asked.push(current); return 'OTHER-TEXT' } }))
  assert.deepEqual(mine.map(id => { current = id; return h.read(id)?.instructions }), before)
  assert.deepEqual(asked, [], 'the text is not even read')
  assert.equal(h.read('free').instructions, 'OTHER-TEXT', 'the hook itself answers')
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
})

test('a refusal known before the text is read never reads it', t => {
  // Whether the team is current, the Bot the owner names after its first answer, and the reads.
  for (const [current, later, expected] of [[true, 'ada', 1], [false, 'ada', 0], [true, 'bia', 0]]) {
    const h = host(t)
    h.rt.teamCurrent = () => current
    let botId = 'ada', reads = 0
    h.rt.hooks.sessionOwner(() => {
      const owner = { botId, get instructions() { reads += 1; return THREAD } }
      botId = later
      return owner
    })
    const identity = h.read('thread-1')
    if (expected) assert.equal(identity.instructions, THREAD)
    else assert.equal(identity, undefined, `${current} ${later}`)
    assert.equal(reads, expected, `${current} ${later}`)
  }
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
    'the Bot is renamed in place': ({ h }) => { h.bots.get('ada').name = 'Ada Two' },
    'the Bot gets another role in place': ({ h }) => { h.bots.get('ada').role = 'Writer' },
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

test('a Session the team host comes to know while the text is read gets no external identity', t => {
  const known = {
    'a chat': rt => { rt.selfOf = () => 'ada' },
    'a live task': rt => rt.taskOwners.set('thread-1', { botId: 'ada' }),
    'a saved task': rt => { rt.state.tasks['thread-1'] = { from: 'ada' } },
    'a saved task no Bot asked for': rt => { rt.state.tasks['thread-1'] = { title: 'Sample' } },
    'an earlier part': rt => rt.pastOwners.set('thread-1', { botId: 'ada' }),
    'a schedule': rt => { rt.scheduledNativeOwner = () => 'ada' },
    'a group': rt => { rt.roomOf = () => ({ id: 'room' }) },
  }
  const resolve = change => {
    const h = host(t)
    h.own('thread-1', { botId: 'ada', get instructions() { change(h.rt); return THREAD } })
    return h.read('thread-1')?.instructions
  }
  assert.equal(resolve(rt => { rt.taskOwners.set('other', { botId: 'ada' }); rt.state.tasks.another = { title: 'Sample' } }),
    THREAD, 'other Sessions change nothing')
  assert.deepEqual(Object.keys(known).filter(name => resolve(known[name]) !== undefined), [])
})

// The host's own runtime over a made-up team in a temporary folder.
async function realHost(t, team = {}) {
  const home = mkdtempSync(join(tmpdir(), 'external-identity-'))
  const file = join(home, 'state.json')
  writeFileSync(file, JSON.stringify({ version: 2, revision: 1, mainBotIds: ['ada'],
    bots: { ada: { id: 'ada', name: 'Ada', role: 'Reviewer', sessionId: 'ada' } }, ...team }))
  let read
  const ctx = fakeContext({ services: { acpAgents: { botIdentity(fn) { read = fn; return () => {} } } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  return { rt, file, read: id => read(id) }
}

test('with the real runtime, a DSH bot chat and a task known only to the tasks record are the host\'s', async t => {
  const kinds = { dsh: 'dsh-chat', tasks: 'forgotten-task' }
  const { rt, read } = await realHost(t, { agents: Object.fromEntries(Object.entries(kinds)
    .map(([kind, session]) => [kind, { id: kind, kind, name: 'Sample', sessions: [session], createdAt: 1 }])) })
  let reads = 0, during = () => {}
  rt.hooks.sessionOwner(() => ({ botId: 'ada', get instructions() { reads += 1; during(); return THREAD } }))
  for (const [kind, session] of Object.entries(kinds)) {
    assert.equal(rt.state.tasks?.[session], undefined)
    reads = 0
    assert.equal(read(session), undefined, kind)
    assert.equal(reads, 0, kind)
    during = () => { rt.state.agents[kind].sessions.push(`new-${kind}`); rt.indexAgents() }
    assert.equal(read(`new-${kind}`), undefined, `${kind}, while the text is read`)
    assert.equal(reads, 1, kind)
    during = () => {}
  }
  assert.equal(read('thread-1').instructions, THREAD, 'a Session in no record')
})

test('with the real team store, an unrelated save does not stop the text', async t => {
  const { rt, file, read } = await realHost(t)
  let saved, during = () => {}
  rt.hooks.sessionOwner(id => (id === 'thread-1'
    ? { botId: 'ada', get instructions() { during(); return THREAD } } : undefined))
  const sent = () => { const { name, role, instructions } = read('thread-1') ?? {}; return [name, role, instructions] }
  assert.deepEqual(sent(), ['Ada', 'Reviewer', THREAD])
  during = () => { rt.state.prefs.sample = 'unrelated'; saved = rt.save() }
  assert.deepEqual(sent(), ['Ada', 'Reviewer', THREAD], 'saved while the text is read')
  during = () => {}
  await saved
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).prefs.sample, 'unrelated')
  assert.deepEqual(sent(), ['Ada', 'Reviewer', THREAD], 'saved before the text is read')
  during = () => { rt.botOf('ada').role = 'Writer' }
  assert.deepEqual(sent(), [undefined, undefined, undefined], 'the stored Bot is edited in place')
  assert.deepEqual(sent(), ['Ada', 'Writer', THREAD])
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
