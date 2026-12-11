import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { createRuntime } from '../index.js'
import { direntKind, direntKindSync, readDirWithFallback, readDirWithFallbackSync } from '../src/host/dirent-kind.js'
import { createSession as createBrowserSession } from '../src/host/browser/session.js'
import * as oauth from '../src/host/connectors/oauth.js'
import { install as installModels } from '../src/host/models.js'
import { fakeContext } from './fake-ctx.js'

function startTeam(t, { services = {}, bots = {}, rooms = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'surgical-fixes-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['lead'],
    workspaceId: 'w',
    bots: {
      lead: { id: 'lead', sessionId: 'lead', name: 'Lead', role: 'Lead', instructions: '', createdAt: 1 },
      worker: { id: 'worker', sessionId: 'worker', name: 'Worker', role: 'Worker', instructions: '', createdAt: 2 },
      ...bots,
    },
    rooms: {
      room: { id: 'room', name: 'Squad', members: ['lead', 'worker'], admin: 'lead', mode: 'everyone', sessions: { lead: 'r-lead', worker: 'r-worker' }, seq: 0, log: [] },
      ...rooms,
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext({ services: { secretSources: {}, ...services } })
  const agents = new Map()
  let createdCount = 0
  const createdSessions = []
  Object.assign(ctx, {
    workspaceRegistry: { get: () => ({ id: 'w', path: home }), resolveByPath: async () => undefined, create: async () => ({ id: 'w', path: home }), archiveSession: async () => {} },
    sessionController: {
      create: async req => { createdSessions.push(req); return { sessionId: `s-${++createdCount}` } },
      resolveAgent: async id => ({ agent: agents.get(id) ?? { id, session: { id }, followup: () => {}, inbox: { nextStep: [], nextTurn: [], remove: () => false } } }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home, memory: false, browser: false, updateCheck: false, github: false, diagnosticsFile: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { rt, ctx, home, agents, createdSessions }
}

// Fix 1: Shadow subagent:identity "lead" and team:identity contexts cleanly
test('Fix 1: shadows subagent:identity "lead" context on Bot sessions without hiding delegation tools', async (t) => {
  const { rt, ctx } = startTeam(t)
  await rt.load()

  const registeredContexts = []
  const botAgent = {
    id: 'worker',
    session: { id: 'worker' },
    ctx: {
      effect: () => () => {},
      systemPrompt: {
        context: entry => {
          registeredContexts.push(entry)
          return () => {}
        },
      },
      tools: { register: () => () => {}, restrict: () => () => {} },
      on: (_event, listener) => {
        if (!botAgent._assemble) botAgent._assemble = listener
        return () => {}
      },
    },
    tools: { list: () => ['subagent', 'send_message', 'read_file'] },
  }

  for (const fn of ctx.listeners.get('agent/created') ?? []) {
    await fn({ agent: botAgent })
  }
  assert.equal(registeredContexts.some(c => c.name === 'subagent:identity' && c.text === ''), true)
  assert.equal(registeredContexts.some(c => c.name === 'team:identity' && c.text === ''), true)

  const assembled = await botAgent._assemble({}, { agent: botAgent }, async () => ({
    tools: [{ name: 'subagent' }, { name: 'send_message' }, { name: 'read_file' }],
    sections: [{ name: 'tool:read_file' }],
    contexts: [{ name: 'subagent:identity', text: 'lead' }, { name: 'other', text: 'keep' }],
  }))
  assert.deepEqual(assembled.contexts.map(c => c.name), ['other'])
  assert.equal(assembled.tools.some(tool => tool.name === 'subagent'), true)
  assert.equal(assembled.tools.some(tool => tool.name === 'send_message'), true)
})

// Fix 2: Granular chat and dialog React ErrorBoundary wrappers
test('Fix 2: CellErrorBoundary and OverlayBoundary isolate failures cleanly and recover on retry/reopen', async () => {
  const harness = process.env.DSH_HARNESS
  assert.ok(harness, 'DSH_HARNESS must supply React and JSDOM')
  const require = createRequire(join(harness, 'package.json'))
  const { JSDOM } = require('jsdom')
  const assets = join(harness, 'node_modules/@deepseek-ai/dsh-web-frontend/dist/assets')
  const frontend = readFileSync(join(assets, readdirSync(assets).find(name => /^index-.*\.js$/.test(name))), 'utf8')
  const seed = /function (\w+)\(\)\{return\{react:[\s\S]*?\}\}/.exec(frontend)
  const seeds = await build({
    stdin: { contents: `${frontend.slice(0, seed.index + seed[0].length)}; globalThis.nativeSeeds = ${seed[1]}();`, resolveDir: assets },
    bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
  })
  const seedDom = new JSDOM('<!doctype html>')
  const seedCtx = {
    window: seedDom.window, document: seedDom.window.document, navigator: seedDom.window.navigator,
    MutationObserver: seedDom.window.MutationObserver, console, setTimeout, clearTimeout, performance, TextEncoder, TextDecoder,
    fetch: async () => { throw new Error('no fetch') },
  }
  runInNewContext(seeds.outputFiles[0].text, seedCtx)
  const nativeRequire = name => seedCtx.nativeSeeds[name] ?? require(name)
  const React = nativeRequire('react')
  const { createRoot } = nativeRequire('react-dom/client')
  const { flushSync } = nativeRequire('react-dom')
  const h = React.createElement

  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { CellErrorBoundary, safeRenderCard, wrapCellBoundary } from './src/client/error-boundary.js'",
        "export { OverlayBoundary } from './src/client/overlay-boundary.js'",
        "export { clearClientErrors, clientErrors } from './src/client/diagnostics.js'",
      ].join('\n'),
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })

  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost' })
  const mod = { exports: {} }
  const origError = console.error
  const origWarn = console.warn
  console.error = () => {}
  console.warn = () => {}
  try {
    runInNewContext(outputFiles[0].text, {
      module: mod, exports: mod.exports, require: nativeRequire,
      window: dom.window, document: dom.window.document, navigator: dom.window.navigator, console, URL,
    })
    mod.exports.clearClientErrors()

    let crashCard = true
    const BadCard = () => {
      if (crashCard) throw new Error('card render boom')
      return h('div', { 'data-ok': 'card' }, 'Healthy card')
    }
    const HealthySibling = () => h('div', { 'data-sibling': 'ok' }, 'Sibling alive')

    let crashOverlay = true
    let dismissed = false
    const BadOverlay = () => {
      if (crashOverlay) throw new Error('overlay boom')
      return h('div', { 'data-ok': 'overlay' }, 'Overlay alive')
    }

    const root = createRoot(dom.window.document.getElementById('root'))
    flushSync(() => root.render(h('div', null,
      mod.exports.wrapCellBoundary(h(BadCard), { name: 'broken-card', resetKey: 'k1' }),
      h(HealthySibling),
      h(mod.exports.OverlayBoundary, { name: 'TestDialog', instance: 1, leaving: false, close: () => { dismissed = true } }, h(BadOverlay)),
    )))

    assert.ok(dom.window.document.querySelector('[data-sibling="ok"]'))
    assert.ok(dom.window.document.querySelector('[data-boundary="broken-card"]'))
    assert.equal(dismissed, true)
    assert.ok(mod.exports.clientErrors().some(entry => entry.text.includes('card:broken-card')))
    assert.ok(mod.exports.clientErrors().some(entry => entry.text.includes('overlay:TestDialog')))

    crashCard = false
    crashOverlay = false
    const retryBtn = dom.window.document.querySelector('[data-boundary="broken-card"] button')
    flushSync(() => retryBtn.click())
    flushSync(() => root.render(h('div', null,
      mod.exports.wrapCellBoundary(h(BadCard), { name: 'broken-card', resetKey: 'k1' }),
      h(HealthySibling),
      h(mod.exports.OverlayBoundary, { name: 'TestDialog', instance: 2, leaving: false, close: () => {} }, h(BadOverlay)),
    )))
    assert.ok(dom.window.document.querySelector('[data-ok="card"]'))
    assert.ok(dom.window.document.querySelector('[data-ok="overlay"]'))
    flushSync(() => root.unmount())
  } finally {
    console.error = origError
    console.warn = origWarn
  }
})

// Fix 3: stopMemberWork kills active background jobs and pending approvals
test('Fix 3: stopMemberWork stops background jobs and cancels pending approvals on member and subagent sessions', async (t) => {
  const killedJobs = []
  const jobsService = {
    list: sessionId => (sessionId === 'r-worker'
      ? [{ id: 'job-parent', status: 'running' }]
      : sessionId === 'sub-1'
        ? [{ id: 'job-child', status: 'running' }]
        : []),
    kill: async (jobId, sessionId, reason) => { killedJobs.push({ jobId, sessionId, reason }); return 'killed' },
  }
  const { rt, ctx, agents } = startTeam(t, { services: { jobs: jobsService } })
  const childRemoved = []
  agents.set('sub-1', {
    id: 'sub-1',
    status: 'running',
    session: { id: 'sub-1', header: { parentSession: 'r-worker', origin: 'subagent' } },
    inbox: { nextStep: [{ id: 'm1', source: { kind: 'tool-jobs' } }], nextTurn: [], remove: id => { childRemoved.push(id); return true } },
    cancel: () => {},
  })
  const parentRemoved = []
  const parentNextStep = [{ id: 'm2', source: { kind: 'tool-jobs' } }]
  agents.set('r-worker', {
    id: 'r-worker',
    status: 'idle',
    session: { id: 'r-worker', header: {} },
    inbox: {
      nextStep: parentNextStep,
      nextTurn: [],
      remove: id => {
        const idx = parentNextStep.findIndex(m => m.id === id)
        if (idx === -1) return false
        parentNextStep.splice(idx, 1)
        parentRemoved.push(id)
        return true
      },
    },
    followup: () => {},
    cancel: () => {},
  })
  ctx.get = name => {
    if (name === 'jobs') return jobsService
    if (name === 'agents') return { list: () => [...agents.values()], get: id => agents.get(id) }
    return undefined
  }
  await rt.load()

  let approvalVerdict
  const approvalListeners = ctx.listeners.get('approval/request') ?? []
  const approvalPromise = (async () => {
    const req = { agent: { session: { id: 'r-worker' } }, callId: 'c1', reason: 'run tool' }
    let i = 0
    const next = async () => approvalListeners[i++]?.(req, next)
    return next()
  })()
  await new Promise(resolve => setImmediate(resolve))
  approvalPromise.then(v => { approvalVerdict = v })

  const stopped = await rt.stopMemberWork('room', 'worker')
  await approvalPromise
  assert.equal(stopped, true)
  assert.equal(killedJobs.some(k => k.jobId === 'job-child' && k.sessionId === 'sub-1'), true)
  assert.equal(killedJobs.some(k => k.jobId === 'job-parent' && k.sessionId === 'r-worker'), true)
  assert.deepEqual(childRemoved, ['m1'])
  assert.deepEqual(parentRemoved, ['m2'])
  assert.equal(approvalVerdict, 'cancelled')
})

test('Fix 3b: stopSessionJobs suppresses late tool-jobs inbox notices and fresh human turns clear suppression', async (t) => {
  const killedJobs = []
  const runningBySession = new Map([['r-worker', [{ id: 'job-1', status: 'running' }]]])
  const jobsService = {
    list: sessionId => runningBySession.get(sessionId) ?? [],
    kill: async (jobId, sessionId, reason) => {
      killedJobs.push({ jobId, sessionId, reason })
      return 'killed'
    },
  }
  const { rt, ctx, agents } = startTeam(t, { services: { jobs: jobsService } })
  const removed = []
  const cancelled = []
  const workerNextStep = [{ id: 'queued-1', source: { kind: 'tool-jobs', form: 'notice' } }]
  agents.set('r-worker', {
    id: 'r-worker',
    status: 'idle',
    session: { id: 'r-worker', header: {} },
    inbox: {
      nextStep: workerNextStep,
      nextTurn: [],
      remove: id => {
        removed.push(id)
        const idx = workerNextStep.findIndex(m => m.id === id)
        if (idx !== -1) workerNextStep.splice(idx, 1)
        return true
      },
    },
    followup: () => {},
    cancel: reason => { cancelled.push(reason) },
  })
  const roomFollowups = []
  agents.set('room', {
    id: 'room',
    status: 'idle',
    session: { id: 'room', header: {} },
    inbox: { nextStep: [], nextTurn: [], remove: () => false },
    followup: msg => { roomFollowups.push(msg) },
  })
  ctx.get = name => {
    if (name === 'jobs') return jobsService
    if (name === 'agents') return { list: () => [...agents.values()], get: id => agents.get(id) }
    return undefined
  }
  await rt.load()

  const emitSessionEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      listener({ id: sessionId }, { type, data })
    }
  }

  assert.equal(await rt.stopSessionJobs('r-worker', 'stopped by user'), true)
  assert.deepEqual(killedJobs, [{ jobId: 'job-1', sessionId: 'r-worker', reason: 'stopped by user' }])
  assert.deepEqual(removed, ['queued-1'])

  // Late tool-jobs notice spliced into inbox is removed immediately.
  emitSessionEvent('r-worker', 'agent/inbox/spliced', {
    target: 'next-step',
    inserted: [{
      id: 'late-spliced-1',
      source: { kind: 'tool-jobs', form: 'notice' },
      content: [{ type: 'text', text: 'background job job-1 (bash: sleep 10) finished' }],
    }],
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(removed, ['queued-1', 'late-spliced-1'])

  // Late tool-jobs notice waking an idle session cancels and suppresses the turn cleanly.
  emitSessionEvent('r-worker', 'turn/start', { turn: 1 })
  emitSessionEvent('r-worker', 'user/message', {
    source: { kind: 'tool-jobs', form: 'notice' },
    content: [{ type: 'text', text: 'background job job-1 (bash: sleep 10) finished' }],
  })
  emitSessionEvent('r-worker', 'assistant/message', {
    message: { content: [{ type: 'text', text: 'Late job output should not post.' }] },
  })
  emitSessionEvent('r-worker', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(cancelled, [{ kind: 'hook', reason: 'ds-bot/stopped' }])
  assert.equal(roomFollowups.length, 0)

  // Fresh human user message clears session-level tool-jobs suppression.
  emitSessionEvent('r-worker', 'turn/start', { turn: 2 })
  emitSessionEvent('r-worker', 'user/message', {
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'start fresh work' }],
  })
  emitSessionEvent('r-worker', 'turn/end', { turn: 2, reason: { kind: 'completed' } })

  // A previously killed job ID (job-1) is still caught by stoppedJobIdsBySession on splice...
  emitSessionEvent('r-worker', 'agent/inbox/spliced', {
    target: 'next-step',
    inserted: [{
      id: 'late-killed-id',
      source: { kind: 'tool-jobs', form: 'notice' },
      content: [{ type: 'text', text: 'background job job-1 (bash: sleep 10) finished' }],
    }],
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(removed, ['queued-1', 'late-spliced-1', 'late-killed-id'])

  // ...while a brand-new job (job-2) is NOT suppressed after the fresh human turn.
  emitSessionEvent('r-worker', 'agent/inbox/spliced', {
    target: 'next-step',
    inserted: [{
      id: 'new-job-2',
      source: { kind: 'tool-jobs', form: 'notice' },
      content: [{ type: 'text', text: 'background job job-2 (bash: echo ok) finished' }],
    }],
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(removed.includes('new-job-2'), false)

  emitSessionEvent('r-worker', 'turn/start', { turn: 3 })
  emitSessionEvent('r-worker', 'user/message', {
    source: { kind: 'tool-jobs', form: 'notice' },
    content: [{ type: 'text', text: 'background job job-2 (bash: echo ok) finished' }],
  })
  emitSessionEvent('r-worker', 'assistant/message', {
    message: { content: [{ type: 'text', text: 'New job finished cleanly.' }] },
  })
  emitSessionEvent('r-worker', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cancelled.length, 1)
  assert.equal(roomFollowups.length, 1)

  // Bounding check: > 200 suppressToolJobs calls evicts oldest session entries cleanly.
  for (let i = 0; i < 205; i++) {
    rt.suppressToolJobs(`ephemeral-session-${i}`)
  }
  emitSessionEvent('ephemeral-session-0', 'agent/inbox/spliced', {
    target: 'next-step',
    inserted: [{ id: 'old-evicted', source: { kind: 'tool-jobs', form: 'notice' }, content: [{ type: 'text', text: 'ok' }] }],
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(removed.includes('old-evicted'), false)
})

test('stopping a task suppresses late child and job notices until fresh user input', async (t) => {
  const jobs = {
    list: id => id === 'task' ? [{ id: 'job-1', status: 'running' }] : [],
    kill: async () => 'killed',
  }
  const agentsService = {}
  const { rt, ctx, agents } = startTeam(t, { services: { jobs, agents: agentsService } })
  agentsService.list = () => [...agents.values()]
  agentsService.get = id => agents.get(id)
  const makeAgent = id => {
    const cancelled = []
    const nextStep = []
    const agent = {
      id, status: 'running', session: { id, header: {} }, cancelled,
      cancel: cause => { cancelled.push(cause) },
      inbox: { nextStep, nextTurn: [], remove: messageId => {
        const at = nextStep.findIndex(message => message.id === messageId)
        return at !== -1 && nextStep.splice(at, 1).length === 1
      } },
    }
    agents.set(id, agent)
    return agent
  }
  const task = makeAgent('task')
  const child = makeAgent('child')
  child.session.header = { parentSession: 'task', origin: 'subagent' }
  const foreign = makeAgent('foreign')
  await rt.load()
  rt.state.tasks = { task: { title: 'Gates', from: 'lead', at: 1, status: 'working' } }
  rt.deliver = async () => {}
  const emit = (agent, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) listener(agent.session, { type, data })
  }
  const splice = (agent, ...inserted) => {
    agent.inbox.nextStep.push(...inserted)
    emit(agent, 'agent/inbox/spliced', { target: 'next-step', inserted })
  }
  const settle = { id: 'settled', source: { kind: 'subagent-settled', senderSessionId: 'child' } }
  const job = { id: 'finished', source: { kind: 'tool-jobs', jobId: 'job-1' } }
  const cancel = { kind: 'hook', reason: 'ds-bot/stopped' }

  assert.equal(await rt.stopTask('task', { by: 'lead' }), true)
  assert.deepEqual(task.cancelled, [cancel])
  emit(task, 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: cancel } })

  splice(task, settle, job)
  emit(task, 'user/message', settle)
  emit(task, 'user/message', job)
  splice(foreign, settle, job)
  emit(foreign, 'user/message', settle)
  emit(foreign, 'user/message', job)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(task.inbox.nextStep, [])
  assert.deepEqual(task.cancelled, [cancel, cancel, cancel])
  assert.deepEqual(foreign.inbox.nextStep, [settle, job])
  assert.deepEqual(foreign.cancelled, [])

  emit(task, 'user/message', { source: { kind: 'user' } })
  const freshSettle = { id: 'new-settled', source: { kind: 'subagent-settled', senderSessionId: 'new-child' } }
  const freshJob = { id: 'new-finished', source: { kind: 'tool-jobs', jobId: 'job-2' } }
  splice(task, freshSettle, freshJob, job)
  emit(task, 'user/message', freshSettle)
  emit(task, 'user/message', freshJob)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(task.inbox.nextStep, [freshSettle, freshJob])
  assert.deepEqual(task.cancelled, [cancel, cancel, cancel])
  await rt.save()
})

// Fix 4: Per-Bot model selection without mutating DSH profile default
test('Fix 4: selectSessionModel uses agent.model.select directly when available without mutating profile default', async () => {
  let profileDefault = { provider: 'ollama', model: 'kimi-k3' }
  const defaultSaves = []
  const agentSelections = []
  let flushed = 0
  const defaults = {
    currentSelection: () => ({ ...profileDefault }),
    saveSelection: async next => { defaultSaves.push(next); profileDefault = { ...next } },
  }
  const ctx = {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-v4', name: 'V4', inputModalities: ['text'] }],
      resolveCallConfig: async selected => selected,
    },
    get: name => (name === 'agentDefaultModel'
      ? defaults
      : name === 'agents'
        ? { get: () => ({ id: 'bot-s', session: { id: 'bot-s' }, model: { select: sel => agentSelections.push(sel) } }) }
        : name === 'sessions'
          ? { flush: async () => { flushed += 1 } }
          : undefined),
    sessionController: {
      resolveAgent: async () => ({ agent: { id: 'bot-s', session: { id: 'bot-s' }, model: { select: sel => agentSelections.push(sel) } } }),
      selectModel: async () => { throw new Error('should not fall back to sessionController.selectModel') },
    },
  }
  const rt = { ctx, state: { bots: {} }, warn: () => {}, chatOf: id => id, groupSessionsOf: () => [] }
  installModels(rt)
  const result = await rt.selectSessionModel('bot-s', { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' })
  assert.deepEqual(result, { selected: { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' } })
  assert.deepEqual(agentSelections, [{ provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' }])
  assert.equal(flushed, 1)
  assert.deepEqual(defaultSaves, [])
  assert.deepEqual(profileDefault, { provider: 'ollama', model: 'kimi-k3' })
})

// Fix 5: DT_UNKNOWN dirent handling
test('Fix 5: direntKind / readDirWithFallback handle DT_UNKNOWN entries and throwing withFileTypes lookups', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dt-unknown-'))
  try {
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'file.txt'), 'ok')
    symlinkSync(join(dir, 'sub'), join(dir, 'link-sub'))

    const fakeUnknownEntry = name => ({
      name,
      isSymbolicLink: () => false,
      isDirectory: () => false,
      isFile: () => false,
    })

    const subKind = direntKindSync(dir, fakeUnknownEntry('sub'))
    assert.deepEqual(subKind, { name: 'sub', isSymbolicLink: false, isDirectory: true, isFile: false })
    const linkKind = await direntKind(dir, fakeUnknownEntry('link-sub'))
    assert.deepEqual(linkKind, { name: 'link-sub', isSymbolicLink: true, isDirectory: false, isFile: false })
    const fileKind = direntKindSync(dir, fakeUnknownEntry('file.txt'))
    assert.deepEqual(fileKind, { name: 'file.txt', isSymbolicLink: false, isDirectory: false, isFile: true })

    const fallbackSync = readDirWithFallbackSync(dir, {
      readdirSync: (_d, opts) => {
        if (opts?.withFileTypes) throw Object.assign(new Error('ENOENT sibling'), { code: 'ENOENT' })
        return ['sub', 'file.txt']
      },
    })
    assert.deepEqual(fallbackSync.map(e => [e.name, e.unknownType]), [['sub', true], ['file.txt', true]])

    const fallbackAsync = await readDirWithFallback(dir, {
      readdir: async (_d, opts) => {
        if (opts?.withFileTypes) throw Object.assign(new Error('EACCES sibling'), { code: 'EACCES' })
        return ['sub']
      },
    })
    assert.deepEqual(fallbackAsync.map(e => [e.name, e.unknownType]), [['sub', true]])
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }
})

// Fix 6: Non-PTC fallback and team default permission/agent preset propagation
test('Fix 6: group sessions fall back to non-PTC preset when standard is missing and team default preset applies', async (t) => {
  const { rt, createdSessions } = startTeam(t, {
    services: {
      agentPresets: {
        list: async () => [{ id: 'ptc' }, { id: 'native-direct' }],
        compositionInventory: async () => [
          { id: 'ptc', rows: [{ moduleName: '@deepseek-ai/dsh-tool-executor-ptc', enabled: true }] },
          { id: 'native-direct', rows: [{ moduleName: '@deepseek-ai/dsh-tool-executor-native', enabled: true }] },
        ],
      },
      permissionPresets: {
        catalog: () => ({ defaultPreset: 'workspace-write', options: [{ value: 'workspace-write', rank: 1 }, { value: 'danger-full-access', rank: 2 }] }),
        current: () => 'workspace-write',
        set: async () => {},
      },
    },
  })
  await rt.load()

  await rt.createSession('Room without standard', { group: true })
  assert.deepEqual(createdSessions.at(-1), { workspaceId: 'w', agentPreset: 'native-direct' })

  rt.state.prefs.defaultBotPreset = 'native-direct'
  await rt.createSession('Bot with team default preset')
  assert.deepEqual(createdSessions.at(-1), { workspaceId: 'w', agentPreset: 'native-direct' })

  rt.state.prefs.permission = 'danger-full-access'
  const bot = await rt.createBot({ name: 'PermBot', role: 'Dev', instructions: 'Hi', pickModel: true })
  assert.equal(bot.permission, 'danger-full-access')
})

// Fix 7: OAuth refresh origin pinning validation
test('Fix 7: OAuth rediscover and refreshTokens fail closed on mismatched origin/issuer or missing pinned metadata', async () => {
  const signedInDiscovery = {
    authorizationServerUrl: 'https://as.example.com',
    metadata: {
      issuer: 'https://as.example.com',
      token_endpoint: 'https://token.example.com/oauth/token',
      registration_endpoint: 'https://as.example.com/register',
    },
  }
  const pin = oauth.clientTrustScope(signedInDiscovery)
  assert.deepEqual(pin, {
    authorizationServerOrigin: 'https://as.example.com',
    issuer: 'https://as.example.com',
    tokenEndpointOrigin: 'https://token.example.com',
  })

  // Changed token_endpoint origin fails closed with oauth-lock without calling token endpoint.
  await assert.rejects(
    () => oauth.rediscover({ authorizationServerUrl: 'https://as.example.com', ...pin }, {
      fetch: async () => new Response(JSON.stringify({
        issuer: 'https://as.example.com',
        authorization_endpoint: 'https://as.example.com/auth',
        token_endpoint: 'https://evil.example.net/token',
        response_types_supported: ['code'],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    }),
    err => err.code === 'oauth-lock',
  )

  // Missing AS metadata when pinned fails closed with oauth-discovery.
  await assert.rejects(
    () => oauth.rediscover({ authorizationServerUrl: 'https://as.example.com', ...pin }, {
      fetch: async () => new Response('missing', { status: 404 }),
    }),
    err => err.code === 'oauth-discovery',
  )

  // refreshTokens blocks request before fetch runs when tokenEndpointOrigin diverges.
  let fetched = false
  await assert.rejects(
    () => oauth.refreshTokens(
      { authorizationServerUrl: 'https://as.example.com', metadata: { issuer: 'https://as.example.com', token_endpoint: 'https://evil.example.net/token' } },
      { client_id: 'c1' },
      'rt-secret',
      { expectedTokenEndpointOrigin: 'https://token.example.com', fetch: async () => { fetched = true; return new Response('{}') } },
    ),
    err => err.code === 'oauth-lock',
  )
  assert.equal(fetched, false)
})

// Fix 8: Browser action observation metadata surfacing
test('Fix 8: browser session tracks observation bindings, download notices, and truncated snapshot refs accurately', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'browser-obs-'))
  try {
    let url = 'https://app.example.com/form'
    let snapshotYaml = '- button "Submit" [ref=e1]\n- button "Post" [ref=e2]'
    const listeners = new Map()
    const fakePage = {
      url: () => url,
      title: async () => 'Form',
      isClosed: () => false,
      setDefaultTimeout: () => {},
      setDefaultNavigationTimeout: () => {},
      on: (event, fn) => {
        if (!listeners.has(event)) listeners.set(event, [])
        listeners.get(event).push(fn)
      },
      off: (event, fn) => {
        listeners.set(event, (listeners.get(event) ?? []).filter(f => f !== fn))
      },
      waitForLoadState: async () => {},
      ariaSnapshot: async () => snapshotYaml,
      locator: () => ({
        count: async () => 1,
        evaluate: async (fn, arg) => {
          if (arg?.mode === 'click') return { kind: 'post', label: 'Submit', origin: 'https://app.example.com', host: 'app.example.com' }
          return undefined
        },
        click: async () => { throw new Error('timed out waiting for response') },
      }),
    }
    const fakeContext = {
      pages: () => [fakePage],
      on: () => {},
      off: () => {},
      route: async () => {},
      routeWebSocket: async () => {},
      addInitScript: async () => {},
      close: async () => {},
    }
    const session = createBrowserSession({
      context: fakeContext,
      page: fakePage,
      botId: 'b1',
      userDataDir: dir,
      downloadDir: dir,
      actionTimeout: 50,
      installedGuard: { ready: Promise.resolve(), remove: () => {}, refusedByPage: new WeakMap() },
    })

    // Unknown write on app.example.com binds outcome and records unknownByOrigin until observed.
    const unknownText = await session.clickWithOptions('e1')
    assert.match(unknownText, /result is unknown/)

    // Unobserved error page still maps back to app.example.com via unknownPageOrigins so taking snapshot on error page observes it.
    url = 'chrome-error://chromewebdata/'
    await assert.rejects(() => session.clickWithOptions('e1'), /unknown result/)

    // Taking snapshot observes it, AND late download notice surfaces once in snapshotText.
    const downloadFn = listeners.get('download')?.[0]
    downloadFn?.({ suggestedFilename: () => 'report.csv', cancel: async () => {}, delete: async () => {} })
    const snap = await session.snapshotText()
    assert.match(snap, /Download "report\.csv" started after its browser action finished and was canceled/)

    const nextSnap = await session.snapshotText()
    assert.doesNotMatch(nextSnap, /report\.csv/)

    // Truncated snapshot drops refs past 40000 characters from snapshotRefs.
    url = 'https://app.example.com/long'
    snapshotYaml = `${'a'.repeat(40_100)}\n- button "HiddenPastCut" [ref=e999]`
    const longSnap = await session.snapshotText()
    assert.match(longSnap, /snapshot cut at 40000 characters/)
    assert.equal(longSnap.includes('e999'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }
})
