import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { apply as registerDshScheduleTools } from '@deepseek-ai/dsh-tool-schedule'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { install as installSchedules, reminderText } from '../src/host/schedules.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Omni', role: 'Channel orchestrator', instructions: '', createdAt: 1 },
    w1: { id: 'w1', sessionId: 'w2', name: 'Writer', role: '', instructions: '', createdAt: 2, segments: [{ sessionId: 'w1', endedAt: 3 }] },
  },
  rooms: { g1: { id: 'g1', name: 'Launch', named: true, members: ['m1', 'w1'], admin: 'm1', mode: 'admin', notice: '', createdAt: 4 } },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

// An in-memory stand-in for DSH 0.2.2's schedule service: typed timing, target-based
// create, and edit({ action: 'delete' }) — the API apps/bots-dsh/src/host/schedules.js uses.
function scheduleService() {
  const tasks = new Map()
  let next = 1
  return {
    tasks,
    async create(request, actorSessionId) {
      const id = `schedule-${next++}`
      const timing = request.timing
      const entry = {
        id,
        kind: timing.kind,
        title: request.title,
        prompt: request.prompt,
        scheduledAt: timing.kind === 'at' ? timing.at : '2030-01-01T01:00:00.000Z',
        everySeconds: timing.every_seconds,
        time: timing.daily?.time ?? timing.weekly?.time,
        timeZone: timing.daily?.time_zone ?? timing.weekly?.time_zone ?? timing.cron?.time_zone,
        weekdays: timing.weekly?.weekdays,
        expression: timing.cron?.expression,
        rrule: timing.rrule,
        request,
        target: request.target,
        // DSH records the acting Session and the named target as involved.
        involvedSessionIds: [...new Set([
          ...(actorSessionId === undefined ? [] : [actorSessionId]),
          ...(request.target?.kind === 'new' ? [] : [request.target?.sessionId]),
        ])],
        status: 'active',
      }
      tasks.set(id, entry)
      return entry
    },
    // As DSH lists them: by the next firing, then by id.
    async catalog() {
      return [...tasks.values()].map(entry => ({ ...entry }))
        .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt) || a.id.localeCompare(b.id))
    },
    async edit({ id, action, patch }) {
      if (!tasks.has(id)) return { id, deleted: false, code: 'schedule_not_found' }
      if (action === 'delete') {
        tasks.delete(id)
        return { id, deleted: true }
      }
      if (action !== 'update') throw new Error(`unexpected edit ${action}`)
      const entry = tasks.get(id)
      if (patch?.target !== undefined) entry.target = patch.target
      if (patch?.active === false) entry.status = 'paused'
      else if (patch?.active === true) entry.status = 'active'
      return entry
    },
  }
}

// The Host-wide service of DSH 0.2.2: each task has a delivery target and changes through edit().
function hostSchedule() {
  const tasks = new Map()
  let next = 1
  const edits = []
  return {
    tasks,
    edits,
    async create({ title, prompt, timing, target }) {
      const id = `schedule-${next++}`
      const [selector] = Object.keys(timing).filter(key => key !== 'kind')
      tasks.set(id, { record: { id, kind: timing.kind, title, prompt, scheduledAt: timing.at ?? '2030-01-01T01:00:00.000Z' }, timing: timing[selector], target, status: 'active' })
      return { id }
    },
    async catalog() {
      return [...tasks.values()].map(task => ({ ...task.record, target: task.target, status: task.status }))
    },
    async edit(request) {
      edits.push(request)
      if (request.action === 'delete') tasks.delete(request.id)
      else Object.assign(tasks.get(request.id), request.patch)
      return { id: request.id }
    },
  }
}

function setup(services = {}, team = TEAM) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-schedules-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext({ services })
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  const rt = createRuntime(ctx, { home })
  const call = async (endpoint, payload) => (await ctx.route.fetch(new Request('http://localhost/api/omni-ui', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  return { ctx, home, call, rt }
}

// DSH 0.2.2 runs a due delivery inside the schedule service's one serialization queue:
// an edit made from the delivery waterfall waits for the drive to end, and a delivery the
// drive refused is re-attempted only when `runtime.requestDrive` asks for a drive. This
// stand-in holds that queue open, records each requested drive, and lets a row model the
// delivery DSH re-attempts.
function serializedDrive() {
  const schedule = scheduleService()
  const drives = []
  const state = { failPause: false }
  let inDrive = false
  let held = Promise.resolve()
  let releaseDrive
  const baseEdit = schedule.edit
  schedule.edit = async request => {
    if (inDrive) await held
    if (request.action === 'update' && state.failPause) throw new Error('schedule store is busy')
    return baseEdit(request)
  }
  schedule.runtime = {
    requestDrive() {
      drives.push(1)
      schedule.onDrive?.()
    },
  }
  return {
    schedule,
    drives,
    state,
    // Edits wait until release(), as one made during a drive waits for it to end.
    hold() {
      inDrive = true
      held = new Promise(resolve => { releaseDrive = resolve })
    },
    release() {
      inDrive = false
      releaseDrive?.()
    },
  }
}

// Runs `until` between turns of the event loop, up to 100 of them.
const settle = async (until) => {
  for (let index = 0; index < 100 && !until(); index += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

// L1: `requestDrive` is private in dsh-schedule; a bump that drops it must not be silent.
// This runs first, because the warning is once per process.
test('a schedule service without the drive hook warns once per process', async (t) => {
  const schedule = scheduleService()
  const { ctx, home, rt } = setup({ schedule })
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(args.map(value => String(value)).join(' '))
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  // Count the drive requests: the service exposes no hook to call.
  let requests = 0
  Object.defineProperty(schedule, 'runtime', {
    configurable: true,
    get() { requests += 1; return undefined },
  })
  const noDrive = () => warnings.filter(line => /no requestDrive hook/.test(line))
  // The load-backed sweep opens the guard and needs a drive.
  await rt.load()
  await settle(() => requests > 0)
  assert.equal(requests, 1)
  assert.equal(noDrive().length, 1, warnings.join('\n'))
  // A pause that recovers needs another drive; the warning is not repeated.
  const armed = await freshTask(schedule, 'w2')
  const edit = schedule.edit
  schedule.edit = async request => {
    if (request.action === 'update') throw new Error('schedule store is busy')
    return edit(request)
  }
  await rt.updateBot('w1', { denyTools: ['bash'] })
  schedule.edit = edit
  await rt.revokeNewSchedules()
  assert.equal(schedule.tasks.get(armed.id).status, 'paused')
  assert.equal(requests, 2)
  assert.equal(noDrive().length, 1, warnings.join('\n'))
  // The warning is the visible signal; without the hook the re-drive is simply absent.
  assert.match(warnings.join('\n'), /a refused delivery waits for DSH's own next tick/)
})

test('without the schedule service the page says so and creating is refused', async (t) => {
  const { ctx, home, call } = setup()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.deepEqual((await call('schedules', {})).value, { available: false, tasks: [] })
  const refused = await call('schedule-create', { target: 'm1', title: 'Briefing', prompt: 'Sum up', when: { kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai' } })
  assert.equal(refused.ok, false)
  assert.match(refused.error.message, /Automation tasks are off/)
})

test('schedule creation refuses a recognized sign-in code before calling the scheduler', async (t) => {
  const schedule = scheduleService()
  const calls = []
  const create = schedule.create
  schedule.create = async request => { calls.push(request); return create(request) }
  const state = 'fixture_schedule_state'
  const { ctx, home, call } = setup({ schedule, acpAgents: { loginTextMatches: text => text.includes(`#${state}`) } })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const task = { target: 'm1', title: 'Briefing', when: { kind: 'every', minutes: 30 } }
  const refused = await call('schedule-create', { ...task, prompt: `Check the plan: fake-code#${state}` })
  assert.equal(refused.error?.code, 'bot/refused')
  assert.match(refused.error.message, /sign-in code/)
  assert.deepEqual(calls, [])
  assert.equal((await call('schedule-create', { ...task, prompt: 'Check the plan.' })).ok, true)
  assert.equal(calls.length, 1)
})

test('schedule prompts stay within the sign-in matcher’s accepted length', async t => {
  const schedule = scheduleService()
  const max = 1_000_000
  const code = '#fixture_schedule_state'
  const { ctx, home, call } = setup({ schedule, acpAgents: { loginTextMatches: text => text.slice(0, max).includes(code) } })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const task = { target: 'm1', title: 'Briefing', when: { kind: 'every', minutes: 30 } }
  const oversized = await call('schedule-create', { ...task, prompt: 'x'.repeat(max) + code })
  assert.equal(oversized.error?.code, 'bot/invalid')
  const boundaryCode = await call('schedule-create', { ...task, prompt: 'x'.repeat(max - code.length) + code })
  assert.equal(boundaryCode.error?.code, 'bot/refused')
  assert.equal(schedule.tasks.size, 0)
  assert.equal((await call('schedule-create', { ...task, prompt: 'x'.repeat(max) })).ok, true)
  assert.equal(schedule.tasks.values().next().value.prompt.length, max)
})

test('schedule creation refuses a code in the title without writing a task', async t => {
  const schedule = scheduleService()
  const code = '#fixture_schedule_state'
  const { ctx, home, call } = setup({ schedule, acpAgents: { loginTextMatches: text => text.includes(code) } })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const task = { target: 'm1', prompt: 'Check the plan.', when: { kind: 'every', minutes: 30 } }
  assert.equal((await call('schedule-create', { ...task, title: `Briefing ${code}` })).error?.code, 'bot/refused')
  assert.equal(schedule.tasks.size, 0)
  assert.equal((await call('schedule-create', { ...task, title: 'Briefing' })).ok, true)
  assert.equal(schedule.tasks.values().next().value.title, 'Briefing')
})

test('Pocket task rename refuses a code before editing the scheduler', async t => {
  const code = '#fixture_schedule_state'
  let entry = { id: 'test-task', title: 'Briefing', kind: 'every', scheduledAt: '2030-01-01T00:00:00Z', status: 'active', target: { kind: 'session', sessionId: 'm1' } }
  const edits = []
  const schedule = {
    runtime: { requestDrive() {} },
    catalog: async () => [entry],
    async edit(request, _actor, signal) {
      signal.throwIfAborted()
      assert.equal(request.expectedUpdatedAt, null)
      edits.push(request)
      entry = { ...entry, ...request.patch, updatedAt: '2030-01-01T00:00:00.000Z' }
      return entry
    },
  }
  const ctx = fakeContext({ services: {
    schedule,
    sessionController: { follow() {}, events() {}, state() {}, observeState() {}, prompt() {}, cancel() {} },
  } })
  t.after(() => ctx.dispose())
  const rt = {
    ctx, home: '/unused', chatOwners: new Map([['m1', 'm1']]),
    warn() {}, loginTextMatches: text => text.includes(code),
  }
  installSchedules(rt)
  if (process.platform === 'win32') return t.skip('Pocket task writes are unavailable on Windows')
  const args = {
    botId: 'm1', controller: new AbortController(), refresh: async () => {},
    allowed: available => available ? undefined : 'unavailable',
  }
  const { schedules: { tasks: [task] } } = await rt.pocketSchedules.list(args)
  const rename = title => rt.pocketSchedules.rename({ ...args, id: task.id, rev: task.rev, title, controller: new AbortController() })
  const refused = await rename(`Briefing ${code}`)
  assert.equal(refused.reason, 'invalid')
  assert.match(refused.message, /sign-in code/)
  assert.deepEqual(edits, [])
  assert.equal((await rename('Planning')).state, 'saved')
  assert.deepEqual(edits.map(edit => edit.patch), [{ title: 'Planning' }])
  assert.equal(entry.updatedAt, '2030-01-01T00:00:00.000Z')
})

test('tasks are created on the Bot’s current part, listed by Bot, and deleted', async (t) => {
  const schedule = scheduleService()
  const { ctx, home, call } = setup({ schedule })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const daily = await call('schedule-create', { target: 'w1', title: ' Briefing ', prompt: 'Sum up the day', when: { kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai' } })
  assert.equal(daily.ok, true, JSON.stringify(daily))
  const [created] = [...schedule.tasks.values()]
  assert.equal(created.target.sessionId, 'w2')
  assert.deepEqual(created.request.timing, { kind: 'daily', daily: { time: '09:00:00', time_zone: 'Asia/Shanghai' } })
  assert.equal(created.title, 'Briefing')

  await schedule.create({ title: 'Old part', prompt: 'x', timing: { kind: 'every', every_seconds: 3600 }, target: { kind: 'session', sessionId: 'w1' } })
  await schedule.create({ title: 'Not ours', prompt: 'x', timing: { kind: 'every', every_seconds: 3600 }, target: { kind: 'session', sessionId: 'outside' } })
  // A task past its firing reads overdue; an inactive one is finished.
  schedule.tasks.set('schedule-late', { id: 'schedule-late', kind: 'at', title: 'Late', prompt: 'x', scheduledAt: '2020-01-01T00:00:00.000Z', target: { kind: 'session', sessionId: 'w2' }, involvedSessionIds: ['w2'], status: 'active' })
  schedule.tasks.set('schedule-done', { id: 'schedule-done', kind: 'at', title: 'Done', prompt: 'x', scheduledAt: '2020-01-01T00:00:00.000Z', target: { kind: 'session', sessionId: 'w2' }, involvedSessionIds: ['w2'], status: 'inactive' })
  const listed = (await call('schedules', {})).value
  assert.equal(listed.available, true)
  assert.deepEqual(listed.tasks.map(task => [task.title, task.botId]), [['Done', 'w1'], ['Late', 'w1'], ['Briefing', 'w1'], ['Old part', 'w1']])
  assert.deepEqual(listed.tasks.map(task => task.state), ['finished', 'overdue', 'scheduled', 'scheduled'])

  const weekly = await call('schedule-create', { target: 'm1', title: 'Week', prompt: 'Plan', when: { kind: 'weekly', time: '18:30', timeZone: 'UTC', weekdays: [5, 1, 1, 9] } })
  assert.equal(weekly.ok, true)
  assert.deepEqual([...schedule.tasks.values()].at(-1).request.timing, { kind: 'weekly', weekly: { time: '18:30:00', time_zone: 'UTC', weekdays: [1, 5] } })
  const every = await call('schedule-create', { target: 'm1', title: 'Ping', prompt: 'Check', when: { kind: 'every', minutes: 30 } })
  assert.deepEqual([...schedule.tasks.values()].at(-1).request.timing, { kind: 'every', every_seconds: 1800 }, JSON.stringify(every))

  for (const [when, message] of [
    [{ kind: 'at', at: '2000-01-01T00:00:00Z' }, /future/],
    [{ kind: 'weekly', time: '09:00', weekdays: [] }, /at least one day/],
    [{ kind: 'daily', time: '9am' }, /time of day/],
    [{ kind: 'every', minutes: 0 }, /1 minute to 7 days/],
  ]) {
    const refused = await call('schedule-create', { target: 'm1', title: 'x', prompt: 'y', when })
    assert.match(refused.error.message, message)
  }
  assert.match((await call('schedule-create', { target: 'm1', title: '', prompt: 'y', when: { kind: 'every', minutes: 5 } })).error.message, /name/)

  const removed = await call('schedule-delete', { sessionId: 'w2', id: created.id })
  assert.deepEqual(removed.value.tasks.map(task => task.title), ['Done', 'Late', 'Old part', 'Week', 'Ping'])
  assert.match((await call('schedule-delete', { sessionId: 'outside', id: 'schedule-3' })).error.message, /No such task/)
})

test('a group chat task lives on the group Session and lists under the group', async (t) => {
  const schedule = scheduleService()
  const { ctx, home, call } = setup({ schedule })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const made = await call('schedule-create', { target: 'g1', title: 'Standup', prompt: 'Where are we?', when: { kind: 'daily', time: '10:00', timeZone: 'UTC' } })
  assert.equal(made.ok, true, JSON.stringify(made))
  assert.equal([...schedule.tasks.values()][0].target.sessionId, 'g1')
  assert.deepEqual(made.value.tasks.map(task => [task.title, task.roomId, task.botId]), [['Standup', 'g1', undefined]])
  assert.match((await call('schedule-create', { target: 'nobody', title: 'x', prompt: 'y', when: { kind: 'every', minutes: 5 } })).error.message, /No such Bot or group chat/)
})

test('a due reminder reaches a group as its prompts', () => {
  const one = ['[SCHEDULE REMINDER]', 'framing', 'schedule_id_json: "s1"', 'occurrence_at: 2030-01-01T00:00:00Z', 'reminder_prompt_json: "Where are we?"'].join('\n')
  assert.equal(reminderText(one), '[Scheduled task] Where are we?')
  const batch = ['[SCHEDULE REMINDER BATCH]', 'framing', `reminders_json: ${JSON.stringify([{ schedule_id: 'a', reminder_prompt: 'One' }, { schedule_id: 'b', reminder_prompt: 'Two' }])}`].join('\n')
  assert.equal(reminderText(batch), '[Scheduled task] One\n[Scheduled task] Two')
  assert.equal(reminderText('plain text'), 'plain text')
})

// Fei2411/DS-Bot#814: DSH 0.2.2 keeps tasks Host-wide with a delivery target.
test('on DSH 0.2.2 tasks target the Bot’s current part, list by target, delete by id and move in place', async (t) => {
  const schedule = hostSchedule()
  const { ctx, home, call, rt } = setup({ schedule })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const made = await call('schedule-create', { target: 'w1', title: 'Briefing', prompt: 'Sum up the day', when: { kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai' } })
  assert.equal(made.ok, true, JSON.stringify(made))
  const [created] = [...schedule.tasks.values()]
  assert.deepEqual(created.target, { kind: 'session', sessionId: 'w2' })
  assert.equal(created.record.kind, 'daily')
  assert.deepEqual(created.timing, { time: '09:00:00', time_zone: 'Asia/Shanghai' })
  await call('schedule-create', { target: 'm1', title: 'Ping', prompt: 'Check', when: { kind: 'every', minutes: 30 } })
  assert.deepEqual([...schedule.tasks.values()].at(-1).timing, 1800)

  schedule.tasks.set('schedule-paused', { record: { id: 'schedule-paused', kind: 'rrule', title: 'Held', prompt: 'x', scheduledAt: '2030-01-01T00:00:00.000Z' }, target: { kind: 'session', sessionId: 'w2' }, status: 'paused' })
  schedule.tasks.set('schedule-ended', { record: { id: 'schedule-ended', kind: 'at', title: 'Done', prompt: 'x', scheduledAt: '2020-01-01T00:00:00.000Z' }, target: { kind: 'session', sessionId: 'w2' }, status: 'ended' })
  schedule.tasks.set('schedule-new', { record: { id: 'schedule-new', kind: 'at', title: 'Elsewhere', prompt: 'x', scheduledAt: '2030-01-01T00:00:00.000Z' }, target: { kind: 'new_once' }, status: 'active' })
  const listed = (await call('schedules', {})).value
  assert.deepEqual(listed.tasks.map(task => [task.title, task.botId, task.sessionId, task.state]), [
    ['Briefing', 'w1', 'w2', 'scheduled'], ['Ping', 'm1', 'm1', 'scheduled'], ['Held', 'w1', 'w2', 'paused'], ['Done', 'w1', 'w2', 'finished'],
  ])

  await rt.moveSchedules('w2', 's9')
  assert.deepEqual(schedule.edits.map(edit => [edit.id, edit.patch?.target?.sessionId]), [['schedule-1', 's9'], ['schedule-paused', 's9']])
  assert.deepEqual(schedule.tasks.get('schedule-ended').target, { kind: 'session', sessionId: 'w2' })

  assert.match((await call('schedule-delete', { sessionId: 'w2', id: 'schedule-1' })).error.message, /No such task/)
  assert.match((await call('schedule-delete', { sessionId: 'm1', id: 'schedule-new' })).error.message, /No such task/)
  const removed = await call('schedule-delete', { sessionId: 'm1', id: 'schedule-2' })
  assert.equal(removed.ok, true, JSON.stringify(removed))
  assert.equal(schedule.tasks.has('schedule-2'), false)
  assert.deepEqual(schedule.edits.at(-1), { id: 'schedule-2', action: 'delete' })
})

// DSH 0.2.2's task ids are Host-wide, so schedule_edit could reach another Bot's task.
test('on DSH 0.2.2 a Bot reads and changes only the tasks of its own chat', async (t) => {
  const schedule = hostSchedule()
  const { ctx, home, rt } = setup({ schedule })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  schedule.tasks.set('own', { record: { id: 'own', kind: 'at', title: 'Mine', prompt: 'x', scheduledAt: '2030-01-01T00:00:00.000Z' }, target: { kind: 'session', sessionId: 'w1' }, status: 'active' })
  schedule.tasks.set('chief', { record: { id: 'chief', kind: 'at', title: 'Chief', prompt: 'x', scheduledAt: '2030-01-01T00:00:00.000Z' }, target: { kind: 'session', sessionId: 'm1' }, status: 'active' })
  schedule.tasks.set('elsewhere', { record: { id: 'elsewhere', kind: 'at', title: 'New', prompt: 'x', scheduledAt: '2030-01-01T00:00:00.000Z' }, target: { kind: 'new_once' }, status: 'active' })
  const gate = ctx.listeners.get('tools/pre-execute').find(listener => listener.name === 'ownTasksGate')
  const check = (name, id, sessionId) => gate({ name, arguments: { id, action: 'delete' }, agent: { id: sessionId } }, async () => ({ kind: 'allow' }))
  assert.deepEqual(await check('schedule_edit', 'own', 'w2'), { kind: 'allow' })
  assert.deepEqual(await check('schedule_view', 'own', 'w2'), { kind: 'allow' })
  for (const id of ['chief', 'elsewhere']) {
    for (const name of ['schedule_edit', 'schedule_view']) assert.equal((await check(name, id, 'w2')).kind, 'deny')
  }
  assert.deepEqual(await check('schedule_edit', 'chief', 'm1'), { kind: 'allow' })
  assert.deepEqual(await check('schedule_edit', 'missing', 'w2'), { kind: 'allow' })
  assert.deepEqual(await check('schedule_list', 'chief', 'w2'), { kind: 'allow' })
  assert.deepEqual(await check('schedule_edit', 'chief', 'outside'), { kind: 'allow' })

  // schedule_list asks the tool for the Host range that holds the caller's page and
  // keeps the caller's own tasks. Other modules wrap tools/execute too.
  schedule.tasks.set('own2', { record: { id: 'own2', kind: 'at', title: 'Mine too', prompt: 'x', scheduledAt: '2030-01-01T00:00:00.000Z' }, target: { kind: 'session', sessionId: 'w2' }, status: 'active' })
  const list = ctx.listeners.get('tools/execute').find(listener => listener.name === 'listOwnSchedules')
  const asked = []
  // The tool's own page: the catalog order, cut at offset and limit.
  const run = (sessionId, args) => {
    const exec = { name: 'schedule_list', arguments: args, agent: { id: sessionId } }
    return list(exec, async () => {
      asked.push(exec.arguments)
      const { limit = 100, offset = 0 } = exec.arguments
      const all = (await schedule.catalog()).map(entry => ({ id: entry.id, title: entry.title, target: entry.target }))
      const items = all.slice(offset, offset + limit)
      return { isError: false, value: { items, shown: items.length, total: all.length, limit, offset } }
    }).then(result => ({ result, args: exec.arguments }))
  }
  const second = await run('w2', { active: true, limit: 1, offset: 1 })
  assert.deepEqual(asked.at(-1), { active: true, limit: 1, offset: 3 })
  assert.deepEqual(second.args, { active: true, limit: 1, offset: 1 })
  assert.deepEqual(second.result.value, { items: [{ id: 'own2', title: 'Mine too', target: { kind: 'session', sessionId: 'w2' } }], shown: 1, total: 2, limit: 1, offset: 1 })
  const both = await run('w2', {})
  assert.deepEqual(asked.at(-1), { limit: 4, offset: 0 })
  assert.deepEqual(both.result.value.items.map(task => task.id), ['own', 'own2'])
  assert.deepEqual((await run('w2', { offset: 5 })).result.value, { items: [], shown: 0, total: 2, limit: 100, offset: 5 })
  // A page out of DSH's range goes to DSH as asked, and what comes back is still narrowed.
  const wide = await run('w2', { limit: 501 })
  assert.deepEqual(asked.at(-1), { limit: 501 })
  assert.deepEqual(wide.result.value.items.map(task => task.id), ['own', 'own2'])
  assert.equal(wide.result.value.total, 2)
  assert.deepEqual((await run('m1', {})).result.value.items.map(task => task.id), ['chief'])
  assert.equal((await run('outside', {})).result.value.items.length, 4)
})

test('a failed task move can resume without losing identical remaining tasks', async (t) => {
  const schedule = scheduleService()
  const { ctx, home, rt } = setup({ schedule })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const seed = { title: 'Ping', prompt: 'Check', timing: { kind: 'every', every_seconds: 3600 }, target: { kind: 'session', sessionId: 'w2' } }
  await schedule.create(seed)
  await schedule.create(seed)
  // The Bot's own schedule tool makes rrule tasks on 0.2.2; a rotation must carry them too.
  await schedule.create({ title: 'Bot task', prompt: 'Check the build', timing: { kind: 'rrule', rrule: 'DTSTART:20300101T090000Z\nRRULE:FREQ=DAILY' }, target: { kind: 'session', sessionId: 'w2' } })

  // A task moves in place (its target changes), so a failure leaves the rest where they were.
  const edit = schedule.edit
  let attempts = 0
  schedule.edit = async (...args) => {
    if (++attempts === 2) throw new Error('down')
    return edit(...args)
  }
  await assert.rejects(rt.moveSchedules('w2', 's9'), /down/)
  const on = id => [...schedule.tasks.values()].filter(task => task.target.sessionId === id)
  assert.equal(on('s9').length, 1)
  assert.equal(on('w2').length, 2)

  schedule.edit = edit
  await rt.moveSchedules('w2', 's9')
  assert.equal(on('s9').length, 3)
  assert.equal(on('w2').length, 0)
  const movedRrule = on('s9').find(task => task.request.timing.kind === 'rrule')
  assert.equal(movedRrule?.request.timing.rrule, 'DTSTART:20300101T090000Z\nRRULE:FREQ=DAILY')
})

// #584, L5: a fresh-Session target (`new`/`new_once`) opens a Session no deny layer binds.
// A restricted Bot's already-armed tasks are paused; the record stays so the user can see it.
const freshTask = (schedule, actor, title = 'Nightly') => schedule.create({
  title, prompt: 'Check the build', timing: { kind: 'every', every_seconds: 3600 },
  target: { kind: 'new', create: { cwd: '/tmp' } },
}, actor)

test('restricting a Bot pauses the fresh-Session tasks its Sessions armed', async (t) => {
  const schedule = scheduleService()
  const { ctx, home, rt } = setup({ schedule })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  // Armed by w1's own chat (`w2`) before it had a deny list.
  const fresh = await freshTask(schedule, 'w2')
  const bound = await schedule.create({
    title: 'Reminder', prompt: 'Check', timing: { kind: 'every', every_seconds: 3600 },
    target: { kind: 'session', sessionId: 'w2' },
  }, 'w2')
  const outside = await freshTask(schedule, 'outside', 'Elsewhere')
  // A `new_once` task is rewritten to its fresh Session after the first delivery; that
  // Session has no lineage, so the task is still unbound.
  const delivered = await schedule.create({
    title: 'Once', prompt: 'Check', timing: { kind: 'every', every_seconds: 3600 },
    target: { kind: 'session', sessionId: 'fresh-1' },
  }, 'w2')
  // The new scope waits for proof, but the inherited restricted scope still pauses during a hold.
  rt.stateWriteProof = () => 'held'
  await rt.revokeNewSchedules()
  assert.equal(schedule.tasks.get(fresh.id).status, 'active')
  // The user's settings restrict it: its fresh-Session tasks pause, the bound one stays.
  await rt.updateBot('w1', { denyTools: ['bash'] })
  assert.equal(schedule.tasks.get(fresh.id).status, 'paused')
  assert.equal(schedule.tasks.get(delivered.id).status, 'paused')
  assert.equal(schedule.tasks.get(bound.id).status, 'active')
  assert.equal(schedule.tasks.get(outside.id).status, 'active')
})

// DSH's live registry holds loaded Sessions only; the durable copy keeps a child's
// parent and subagent origin after it ends or before it reopens on a restart.
const durableChild = async id => (id === 'child-1'
  ? { header: { id, origin: 'subagent', parentSession: 'w2' } }
  : undefined)

test('a subagent child that is no longer live resolves through its durable header', async (t) => {
  const schedule = scheduleService()
  const { ctx, home, rt } = setup({ schedule })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  ctx.sessions = undefined
  ctx.sessionPersistence = { stat: durableChild }
  await rt.load()
  const armed = await freshTask(schedule, 'child-1', 'Child')
  await rt.updateBot('w1', { denyTools: ['bash'] })
  assert.equal(schedule.tasks.get(armed.id).status, 'paused')
})

test('a restart with a restricted Bot pauses a child-armed task that is not live', async (t) => {
  const schedule = scheduleService()
  const armed = await freshTask(schedule, 'child-1', 'Child')
  const team = JSON.parse(JSON.stringify(TEAM))
  team.bots.w1.denyTools = ['bash']
  const { ctx, home, rt } = setup({ schedule }, team)
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  ctx.sessionPersistence = { stat: durableChild }
  await rt.load()
  for (let index = 0; index < 100 && schedule.tasks.get(armed.id).status === 'active'; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(schedule.tasks.get(armed.id).status, 'paused')
})

test('a pause that the schedule service refuses blocks unlineaged deliveries', async (t) => {
  const schedule = scheduleService()
  const { ctx, home, rt } = setup({ schedule })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const armed = await freshTask(schedule, 'w2')
  const edit = schedule.edit
  schedule.edit = async request => {
    if (request.action === 'update') throw new Error('schedule store is busy')
    return edit(request)
  }
  await rt.updateBot('w1', { denyTools: ['bash'] })
  assert.equal(schedule.tasks.get(armed.id).status, 'active')
  // Fail closed: an unlineaged Session is not activated while the pause is stuck...
  const guard = (ctx.listeners.get('schedule/resolve-agent') ?? [])[0]
  assert.equal(typeof guard, 'function')
  let nexted = 0
  await assert.rejects(
    () => guard('fresh-1', async () => { nexted += 1 }),
    /blocked until its task can be paused/,
  )
  // ...and the next sweep that can pause it clears the block.
  schedule.edit = edit
  await rt.revokeNewSchedules()
  assert.equal(schedule.tasks.get(armed.id).status, 'paused')
  await assert.rejects(() => guard('fresh-1', async () => { nexted += 1 }), /blocked until its task can be paused/)
  assert.equal(nexted, 0)
})

test('a restart with the deny list already set pauses the armed fresh-Session task', async (t) => {
  const schedule = scheduleService()
  const armed = await freshTask(schedule, 'w2')
  assert.equal(armed.status, 'active')
  const team = JSON.parse(JSON.stringify(TEAM))
  team.bots.w1.denyTools = ['bash']
  const { ctx, home, rt } = setup({ schedule }, team)
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  // The check runs after the boot load; give it the turns it needs.
  for (let index = 0; index < 100 && schedule.tasks.get(armed.id).status === 'active'; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(schedule.tasks.get(armed.id).status, 'paused')
})

test('deleting a Bot pauses the fresh-Session task its Session armed', async (t) => {
  const schedule = scheduleService()
  const { ctx, home, rt } = setup({ schedule })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  await rt.load()
  const armed = await freshTask(schedule, 'w2')
  await rt.deleteBot('w1')
  assert.equal(schedule.tasks.get(armed.id).status, 'paused')
})

test('a read-only host neither pauses nor vouches for unlineaged deliveries', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-schedules-'))
  const team = JSON.parse(JSON.stringify(TEAM))
  team.bots.w1.denyTools = ['bash']
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  // Another live process holds the team lock: this host only follows the file.
  writeFileSync(join(home, 'state.lock'),
    JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other', since: Date.now() }))
  const schedule = scheduleService()
  const armed = await freshTask(schedule, 'w2')
  const ctx = fakeContext({ services: { schedule } })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  // The other host owns the team: this one writes nothing and cannot vouch for the state.
  await rt.revokeNewSchedules()
  assert.equal(schedule.tasks.get(armed.id).status, 'active')
  const guard = (ctx.listeners.get('schedule/resolve-agent') ?? [])[0]
  await assert.rejects(
    () => guard('fresh-1', async () => 'ran'),
    /blocked until its task can be paused/,
  )
  ctx.provide('storageDomain', { get: () => ({ table: () => ({
    get: id => ({ record: { id }, pendingDelivery: { targetSessionId: 'fresh-1' } }),
  }) }) })
  // It takes the team over; the next delivery checks, pauses the task and refuses it.
  rmSync(join(home, 'state.lock'))
  await rt.refresh()
  await assert.rejects(
    () => guard('fresh-1', async () => 'ran'),
    /blocked until its task can be paused/,
  )
  // The refusal kicks the check off the delivery path; it pauses the task right after.
  for (let index = 0; index < 100 && schedule.tasks.get(armed.id).status === 'active'; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(schedule.tasks.get(armed.id).status, 'paused')
  // Run-now on the paused row is still subject to the managed policy.
  await assert.rejects(() => guard('fresh-1', async () => 'ran'), /blocked until its task can be paused/)
})

test('the attach-time check runs before the team loads without an error', async (t) => {
  const schedule = scheduleService()
  const ctx = fakeContext({ services: { schedule } })
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(args.map(value => String(value)).join(' '))
  const home = mkdtempSync(join(tmpdir(), 'dsb-schedules-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  // The service is present before the team is read, so the attach-time check runs first.
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.doesNotMatch(warnings.join('\n'), /before initialization/)
  assert.doesNotMatch(warnings.join('\n'), /fresh-Session tasks were not checked/)
})

test('the delivery guard refuses without waiting on a serialized schedule write', async (t) => {
  const schedule = scheduleService()
  const { ctx, home, rt } = setup({ schedule })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const armed = await freshTask(schedule, 'w2')
  // The real service serializes management writes behind the delivery drive: an edit made
  // from the waterfall waits for that drive to end. A guard that awaited it would hang.
  const baseEdit = schedule.edit
  let inDrive = false
  let failPause = true
  let releaseDrive
  let driveHeld = Promise.resolve()
  schedule.edit = async request => {
    if (inDrive) await driveHeld
    if (request.action === 'update' && failPause) throw new Error('store busy')
    return baseEdit(request)
  }
  await rt.updateBot('w1', { denyTools: ['bash'] })
  assert.equal(schedule.tasks.get(armed.id).status, 'active')
  const guard = (ctx.listeners.get('schedule/resolve-agent') ?? [])[0]
  inDrive = true
  driveHeld = new Promise(resolve => { releaseDrive = resolve })
  const outcome = await Promise.race([
    guard('fresh-1', async () => 'ran').then(() => 'next', () => 'refused'),
    new Promise(resolve => setTimeout(() => resolve('hung'), 250)),
  ])
  inDrive = false
  failPause = false
  releaseDrive()
  assert.equal(outcome, 'refused')
})

test('a stuck pause does not block a reminder on the user\'s own Session', async (t) => {
  const schedule = scheduleService()
  const { ctx, home, rt } = setup({ schedule })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  await freshTask(schedule, 'w2')
  // The user's own reminder on a Session outside the team, armed without an acting Bot.
  const own = await schedule.create({
    title: 'Mine', prompt: 'Check', timing: { kind: 'every', every_seconds: 3600 },
    target: { kind: 'session', sessionId: 'outside' },
  })
  assert.deepEqual(own.involvedSessionIds, ['outside'])
  const edit = schedule.edit
  schedule.edit = async request => {
    if (request.action === 'update') throw new Error('store busy')
    return edit(request)
  }
  await rt.updateBot('w1', { denyTools: ['bash'] })
  const guard = (ctx.listeners.get('schedule/resolve-agent') ?? [])[0]
  // The restricted Bot's fresh task is refused; the user's own reminder is not.
  await assert.rejects(
    () => guard('fresh-1', async () => 'ran'),
    /blocked until its task can be paused/,
  )
  assert.equal(await guard('outside', async () => 'ran'), 'ran')
})

test('clearing the deny list releases a stuck pause and asks DSH to drive again', async (t) => {
  const schedule = scheduleService()
  const drives = []
  schedule.runtime = { requestDrive: () => drives.push(1) }
  const { ctx, home, rt } = setup({ schedule }, { ...TEAM, bots: { ...TEAM.bots, w1: { ...TEAM.bots.w1, kind: 'dsh' } } })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const armed = await freshTask(schedule, 'w2')
  const edit = schedule.edit
  schedule.edit = async request => {
    if (request.action === 'update') throw new Error('store busy')
    return edit(request)
  }
  await rt.updateBot('w1', { denyTools: ['bash'] })
  assert.equal(schedule.tasks.get(armed.id).status, 'active')
  const before = drives.length
  // The user clears the list: there is no restriction left to bypass, so the task is
  // released, the guard opens and DSH is asked to re-drive what it refused.
  schedule.edit = edit
  await rt.updateBot('w1', { denyTools: [] })
  assert.equal(schedule.tasks.get(armed.id).status, 'active')
  assert.ok(drives.length > before)
  const guard = (ctx.listeners.get('schedule/resolve-agent') ?? [])[0]
  assert.equal(await guard('fresh-1', async () => 'ran'), 'ran')
})

// L2: the retry tick is what recovers a pause the store refused. Without it the task stays
// active and every delivery to a fresh Session stays refused.
test('the 15 s retry tick pauses a stuck task and releases its deliveries', async (t) => {
  const drive = serializedDrive()
  const { ctx, home, rt } = setup({ schedule: drive.schedule })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  // The load-backed sweep already asked for one drive when it opened the guard.
  const before = drive.drives.length
  const armed = await freshTask(drive.schedule, 'w2')
  const guard = (ctx.listeners.get('schedule/resolve-agent') ?? [])[0]
  drive.state.failPause = true
  t.mock.timers.enable({ apis: ['setInterval'] })
  await rt.updateBot('w1', { denyTools: ['bash'] })
  assert.equal(drive.schedule.tasks.get(armed.id).status, 'active')
  // A refusal made while the edit waits behind a held drive does not hang the delivery.
  drive.hold()
  const outcome = await Promise.race([
    guard('fresh-1', async () => 'ran').then(() => 'next', () => 'refused'),
    new Promise(resolve => setTimeout(() => resolve('hung'), 250)),
  ])
  drive.release()
  assert.equal(outcome, 'refused')
  // The sweep that refusal kicked off found the store still refusing: nothing moved yet.
  for (let turn = 0; turn < 5; turn += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(drive.schedule.tasks.get(armed.id).status, 'active')
  assert.equal(drive.drives.length, before)
  // The store answers: the next tick pauses the task and asks DSH to drive again.
  drive.state.failPause = false
  t.mock.timers.tick(15_000)
  await settle(() => drive.schedule.tasks.get(armed.id).status === 'paused')
  assert.equal(drive.schedule.tasks.get(armed.id).status, 'paused')
  assert.equal(drive.drives.length, before + 1)
  await assert.rejects(() => guard('fresh-1', async () => 'ran'), /blocked until its task can be paused/)
  // The tick that saw the queue clear stops the timer: no further drives.
  t.mock.timers.tick(15_000)
  t.mock.timers.tick(15_000)
  assert.equal(drive.drives.length, before + 1)
})

// L3: a reminder due during the boot window is refused until the team loads; the
// load-backed sweep then asks DSH to drive again, and the held delivery lands.
test('a boot-window reminder lands after load through the re-drive', async (t) => {
  const drive = serializedDrive()
  const { ctx, home, rt } = setup({ schedule: drive.schedule })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await drive.schedule.create({
    title: 'Mine', prompt: 'Check', timing: { kind: 'every', every_seconds: 3600 },
    target: { kind: 'session', sessionId: 'user-chat' },
  })
  const guard = (ctx.listeners.get('schedule/resolve-agent') ?? [])[0]
  let landed
  await assert.rejects(
    () => guard('user-chat', async () => { landed = 'ran' }),
    /blocked until its task can be paused/,
  )
  assert.equal(landed, undefined)
  assert.equal(drive.drives.length, 0)
  // DSH re-attempts the delivery it refused when a drive is requested.
  drive.schedule.onDrive = () => {
    void guard('user-chat', async () => { landed = 'ran' }).catch(() => {})
  }
  await rt.load()
  await settle(() => landed === 'ran')
  assert.equal(landed, 'ran')
  assert.equal(drive.drives.length, 1)
})

// DSH hides a `new` target's reserved Session id. A stuck pause must refuse that id and
// still let the user's ordinary reminder on another Session run.
test('an ordinary reminder is not wedged by a reserved fresh id', async (t) => {
  const drive = serializedDrive()
  const { ctx, home, rt } = setup({ schedule: drive.schedule })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const reserved = await drive.schedule.create({
    title: 'Nightly', prompt: 'Check the build', timing: { kind: 'every', every_seconds: 3600 },
    target: { kind: 'new_once', sessionId: 'reserved-7' },
  }, 'w2')
  drive.state.failPause = true
  await rt.updateBot('w1', { denyTools: ['bash'] })
  assert.equal(drive.schedule.tasks.get(reserved.id).status, 'active')
  const guard = (ctx.listeners.get('schedule/resolve-agent') ?? [])[0]
  // The reserved id is refused while its task cannot be paused...
  drive.hold()
  await assert.rejects(
    () => guard('reserved-7', async () => 'ran'),
    /blocked until its task can be paused/,
  )
  // ...and the user's own reminder runs, even with the delivery drive held open: the
  // guard reads the catalog, which the drive does not serialize.
  assert.equal(await guard('user-chat', async () => 'ran'), 'ran')
  drive.release()
})

// #1564 follow-up: a fresh Session a `new`/`new_once` task opens follows the switch of the one
// Bot behind its task (RFC 0003, Amendment: native tools in every chat of the Bot).
const NATIVE_TEAM = {
  ...TEAM,
  nativeToolsLocksRetired: true,
  bots: Object.fromEntries(Object.entries(TEAM.bots).map(([id, bot]) => [id, {
    ...bot, model: 'acp-claude/default', nativeTools: true, nativeToolsAgent: 'acp-claude',
  }])),
}

async function nativeSetup(t, schedule = scheduleService(), services = {}) {
  const sandboxPolicy = { defaultMode: 'workspace-write', resolve: () => ({ mode: 'workspace-write' }) }
  const team = structuredClone(NATIVE_TEAM)
  for (const bot of Object.values(team.bots)) bot.kind = 'dsh'
  const { ctx, home, rt, call } = setup({ schedule, sandboxPolicy, ...services }, team)
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const guard = (ctx.listeners.get('schedule/resolve-agent') ?? [])[0]
  // The owner a delivery's prompt would see.
  const drive = async (sessionId) => {
    let seen
    assert.equal(await guard(sessionId, async () => { seen = rt.scheduledNativeOwner(sessionId); return 'ran' }), 'ran')
    return seen
  }
  return { ctx, rt, schedule, guard, drive, call }
}

test('S-a each firing of a recurring new task is a new Session: two Bots behind the new tasks read OFF', async (t) => {
  const { rt, schedule, drive } = await nativeSetup(t)
  await freshTask(schedule, 'w2')
  const other = await freshTask(schedule, 'm1', 'Other')
  for (const id of ['fresh-1', 'fresh-2']) {
    assert.equal(await drive(id), undefined, id)
    assert.equal(rt.nativeToolsFor(id), false, id)
  }
  schedule.tasks.delete(other.id)
  assert.equal(await drive('fresh-3'), 'w1')
  assert.equal(rt.nativeToolsFor('fresh-3'), false)
  assert.deepEqual(rt.scheduledNativeSessions('w1'), ['fresh-3'])
})

test('S-b only one Bot behind the new tasks: the firing follows that Bot, and its OFF', async (t) => {
  const { rt, schedule, drive } = await nativeSetup(t)
  await freshTask(schedule, 'w2')
  await freshTask(schedule, 'w1', 'From an earlier part')
  assert.equal(await drive('fresh-1'), 'w1')
  assert.equal(rt.nativeToolsFor('fresh-1'), false)
  delete rt.botOf('w1').nativeTools
  assert.equal(rt.scheduledNativeOwner('fresh-1'), 'w1')
  assert.equal(rt.nativeToolsFor('fresh-1'), false)
})

test('S-c one task with two Bots has no owner; the destination and unknown Sessions do not vote', async (t) => {
  const { ctx, rt, schedule, drive, call } = await nativeSetup(t)
  const both = await freshTask(schedule, 'w2')
  for (const involved of [['w2', 'm1'], ['m1', 'w2']]) {
    schedule.tasks.get(both.id).involvedSessionIds = involved
    assert.equal(await drive('fresh-1'), undefined, involved.join())
  }
  schedule.tasks.get(both.id).involvedSessionIds = ['fresh-2', 'w2', 'ghost-session']
  assert.equal(await drive('fresh-2'), 'w1')
  // A past part of the Bot speaks for it.
  schedule.tasks.get(both.id).involvedSessionIds = ['w1']
  assert.equal(await drive('fresh-3'), 'w1')
  assert.equal(rt.nativeToolsFor('fresh-3'), false)
  // A deleted Bot's Sessions do not vote: the task follows the one Bot left.
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  const deleted = await call('delete-bot', { id: 'w1' })
  assert.equal(deleted.ok, true, JSON.stringify(deleted))
  schedule.tasks.get(both.id).involvedSessionIds = ['w2', 'm1', 'w1']
  assert.equal(await drive('fresh-4'), 'm1')
})

test('S-d an exact task decides: a new_once reservation, and a re-drive of a last delivery', async (t) => {
  const { schedule, drive } = await nativeSetup(t)
  await freshTask(schedule, 'w2')
  await schedule.create({
    title: 'Once', prompt: 'Check', timing: { kind: 'every', every_seconds: 3600 },
    target: { kind: 'new_once', sessionId: 'reserved-1' },
  }, 'm1')
  assert.equal(await drive('reserved-1'), 'm1')
  const [mine] = [...schedule.tasks.values()].filter(entry => entry.target.kind === 'new')
  mine.lastDelivery = { targetSessionId: 'fresh-9' }
  assert.equal(await drive('fresh-9'), 'w1')
  // A fresh firing with no exact task: a new_once task is never a candidate for another id.
  assert.equal(await drive('fresh-10'), 'w1')
})

test('S-e a failed lookup or a task with no Bot leaves no owner, and the delivery still runs', async (t) => {
  const { ctx, rt, schedule, drive } = await nativeSetup(t)
  const warns = []
  t.mock.method(rt, 'warn', (...args) => { warns.push(args) })
  await freshTask(schedule, 'w2')
  const anonymous = await freshTask(schedule, 'outside', 'No Bot')
  assert.equal(await drive('fresh-1'), undefined)
  schedule.tasks.delete(anonymous.id)
  const catalog = schedule.catalog
  schedule.catalog = async () => { throw new Error('store unavailable') }
  await assert.rejects(drive('fresh-2'), /store unavailable/)
  schedule.catalog = catalog
  const [mine] = [...schedule.tasks.values()]
  mine.involvedSessionIds = ['w2', 'boom']
  const selfOf = rt.selfOf
  rt.selfOf = id => {
    if (id === 'boom') throw new Error('lineage unavailable')
    return selfOf(id)
  }
  await assert.rejects(drive('fresh-3'), /held until its task's Sessions can be read/)
  rt.selfOf = selfOf
  assert.equal(await drive('fresh-4'), 'w1')
  // A subagent child whose durable header cannot be read may be another Bot's: no owner.
  let unreadable = true
  ctx.sessionPersistence = {
    stat: async id => {
      if (id === 'child-unread' && unreadable) throw new Error('header unavailable')
      if (!['child-read', 'child-unread'].includes(id)) return undefined
      return { header: { id, origin: 'subagent', parentSession: 'w2' } }
    },
  }
  mine.involvedSessionIds = ['w2', 'child-read']
  assert.equal(await drive('fresh-5'), 'w1')
  mine.involvedSessionIds = ['w2', 'child-unread']
  await assert.rejects(drive('fresh-6'), /held until its task's Sessions can be read/)
  assert.equal(mine.status, 'active')
  assert.equal(rt.nativeToolsFor('fresh-6'), false)
  assert.ok(warns.some(([format, id]) =>
    /held until Session/.test(format) && id === mine.id))
  unreadable = false
  assert.equal(await drive('fresh-6'), 'w1')
})

// ED-1: a re-drive decides the owner again, but until it has, an OFF or a close still reaches the
// Session's running native turn. The owner is never read from the earlier drive.
test('ED-1 an OFF while a re-drive looks up its task ends the running native turn', async (t) => {
  const ended = []
  const acpAgents = {
    endNative: (id) => { ended.push(['native', id]) },
    endOmpSession: (id) => { ended.push(['omp', id]) },
  }
  const { ctx, rt, schedule, guard, drive, call } =
    await nativeSetup(t, scheduleService(), { acpAgents })
  await freshTask(schedule, 'w2')
  assert.equal(await drive('fresh-1'), 'w1')
  const catalog = schedule.catalog
  let reached
  let release
  const looking = new Promise(resolve => { reached = resolve })
  const held = new Promise(resolve => { release = resolve })
  schedule.catalog = async () => {
    reached()
    await held
    return catalog.call(schedule)
  }
  const redrive = guard('fresh-1', async () => 'ran')
  await looking
  assert.equal(rt.scheduledNativeOwner('fresh-1'), undefined)
  assert.equal(rt.nativeToolsFor('fresh-1'), false)
  await rt.setNativeTools('w1', { nativeTools: false })
  assert.deepEqual(ended.filter(([, id]) => id === 'fresh-1'),
    [['native', 'fresh-1'], ['omp', 'fresh-1']])
  // A second Bot's task makes the re-drive end with no owner: nothing is left for the end walk.
  await freshTask(schedule, 'm1', 'Other')
  release()
  assert.equal(await redrive, 'ran')
  schedule.catalog = catalog
  assert.equal(rt.scheduledNativeOwner('fresh-1'), undefined)
  assert.deepEqual(rt.scheduledNativeSessions('w1'), [])

  // A re-drive held before its lookup keeps the Session for the end walk only, until it closes.
  schedule.tasks.clear()
  await freshTask(schedule, 'w2')
  assert.equal(await drive('fresh-2'), 'w1')
  assert.equal(await drive('fresh-3'), 'w1')
  const hold = rt.multiuserHold
  rt.multiuserHold = () => true
  schedule.catalog = async () => { throw new Error('store unavailable') }
  for (const id of ['fresh-2', 'fresh-3']) {
    await assert.rejects(guard(id, async () => 'ran'), /multiuser Bot hold/)
  }
  schedule.catalog = catalog
  rt.multiuserHold = hold
  assert.equal(rt.scheduledNativeOwner('fresh-2'), undefined)
  assert.deepEqual(rt.scheduledNativeSessions('w1'), ['fresh-2', 'fresh-3'])
  ended.length = 0
  ctx.emit('session/disposed', { id: 'fresh-2' })
  assert.deepEqual(ended, [['native', 'fresh-2'], ['omp', 'fresh-2']])
  assert.deepEqual(rt.scheduledNativeSessions('w1'), ['fresh-3'])
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  const deleted = await call('delete-bot', { id: 'w1' })
  assert.equal(deleted.ok, true, JSON.stringify(deleted))
  assert.ok(ended.some(([, id]) => id === 'fresh-3'))
  assert.deepEqual(rt.scheduledNativeSessions('w1'), [])
})

// E3-3: no idle native process of a closed scheduled Session survives its map entry.
test('a disposed fresh scheduled Session ends its native process and leaves the map', async (t) => {
  const { ctx, rt, schedule, drive } = await nativeSetup(t)
  const ended = []
  rt.endNativeSession = id => { ended.push(id) }
  await freshTask(schedule, 'w2')
  assert.equal(await drive('fresh-1'), 'w1')
  assert.equal(await drive('fresh-2'), 'w1')
  ctx.emit('session/disposed', { id: 'fresh-1' })
  assert.deepEqual(ended, ['fresh-1'])
  assert.equal(rt.scheduledNativeOwner('fresh-1'), undefined)
  assert.deepEqual(rt.scheduledNativeSessions('w1'), ['fresh-2'])
  // A Session that is not in the map ends nothing.
  ctx.emit('session/disposed', { id: 'w2' })
  assert.deepEqual(ended, ['fresh-1'])
})

// A deleted Bot's fresh scheduled Sessions are not released with its chats: the delete ends them.
test('deleting a Bot ends the native processes of its fresh scheduled Sessions', async (t) => {
  const { ctx, rt, schedule, drive, call } = await nativeSetup(t)
  const ended = []
  rt.endNativeSession = id => { ended.push(id) }
  await freshTask(schedule, 'w2')
  assert.equal(await drive('fresh-1'), 'w1')
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  const deleted = await call('delete-bot', { id: 'w1' })
  assert.equal(deleted.ok, true, JSON.stringify(deleted))
  assert.ok(ended.includes('fresh-1'))
  assert.equal(rt.scheduledNativeOwner('fresh-1'), undefined)
  assert.equal(rt.nativeToolsFor('fresh-1'), false)
})

test('managed partial edit binds the verified target to the row revision', async t => {
  const schedule = scheduleService()
  const { ctx, home, rt } = setup({ schedule })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()

  const row = await schedule.create({
    title: 'Planning', prompt: 'Summarize the plan',
    timing: { kind: 'every', every_seconds: 60 },
    target: { kind: 'session', sessionId: 'w2' },
  }, 'w2')
  row.updatedAt = '2030-01-01T00:00:00.000Z'
  const exec = { name: 'schedule_edit', agent: { id: 'w2' },
    arguments: { id: row.id, action: 'update', title: 'Review' } }
  const policy = rt.sessionPolicyOf('w2', exec.agent)
  await rt.assertScheduleToolTarget(exec, policy)
  assert.equal(exec.arguments.expectedUpdatedAt, row.updatedAt)

  // Dispatch through the installed tool definition, with a synthetic store
  // implementing the DSH scheduler's nullable timestamp precondition.
  const registered = new Map()
  const toolCtx = {
    inject: (_names, apply) => apply(toolCtx),
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    tools: { register: def => registered.set(def.name, def) },
    schedule: {
      deliveryLimits: () => ({ newSessionIntervalSeconds: 60 }),
      async edit({ expectedUpdatedAt, patch }) {
        if ((row.updatedAt ?? null) !== expectedUpdatedAt) return { code: 'schedule_conflict' }
        row.title = patch.title
        return { code: 'updated' }
      },
    },
  }
  registerDshScheduleTools(toolCtx)
  const edit = args => registered.get('schedule_edit').execute(args, {
    agent: { options: {}, session: { id: 'w2', header: {} } },
  })
  assert.deepEqual(await edit(exec.arguments), { code: 'updated' })
  assert.equal(row.title, 'Review')
  const second = { ...exec, arguments: { id: row.id, action: 'update', title: 'Later' } }
  await rt.assertScheduleToolTarget(second, policy)
  row.updatedAt = '2030-01-01T00:00:01.000Z'
  assert.deepEqual(await edit(second.arguments), { code: 'schedule_conflict' })
  assert.equal(row.title, 'Review')
  await assert.rejects(rt.assertScheduleToolTarget(second, policy), { code: 'schedule_conflict' })
  assert.equal(second.arguments.expectedUpdatedAt, '2030-01-01T00:00:00.000Z')
  delete row.updatedAt
  const legacy = { ...exec, arguments: { id: row.id, action: 'update', title: 'Legacy' } }
  await assert.rejects(rt.assertScheduleToolTarget(legacy, policy), /without a change stamp/)
  assert.equal(legacy.arguments.expectedUpdatedAt, undefined)
  assert.equal(row.title, 'Review')
})

test('a committed lineage policy holds and pauses a managed all-on Bot’s armed fresh schedule', async t => {
  const schedule = scheduleService()
  const team = structuredClone(TEAM)
  team.bots.w1.shell = true
  team.bots.w1.computer = { level: 'foreground' }
  const { ctx, home, rt } = setup({ schedule }, team)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const row = await schedule.create({
    title: 'Planning', prompt: 'Summarize the plan',
    timing: { kind: 'every', every_seconds: 60 },
    target: { kind: 'new_once', sessionId: 'reserved' },
  }, 'w2')
  assert.equal(row.status, 'active')
  const before = readFileSync(join(home, 'state.json'))
  rt.sidecarWritable = () => false
  for (const proof of ['held', 'compare', 'returned']) {
    rt.stateWriteProof = () => proof
    await rt.revokeNewSchedules()
    assert.deepEqual(readFileSync(join(home, 'state.json')), before)
    assert.equal(row.status, 'active')
  }
  rt.stateWriteProof = () => 'steady'
  rt.sidecarWritable = () => true
  await assert.rejects(rt.assertScheduleToolTarget(
    { name: 'schedule_create', agent: { id: 'w2' }, arguments: { target: 'new_once' } },
    rt.sessionPolicyOf('w2')), /verified Sessions/)
  const guard = ctx.listeners.get('schedule/resolve-agent')[0]
  let delivered = false
  await assert.rejects(() => guard('reserved', async () => { delivered = true }), /blocked until its task can be paused/)
  assert.equal(delivered, false)
  await rt.revokeNewSchedules()
  assert.equal(row.status, 'paused')
})

test('committed schedule policy rejects cross-Bot delivery and preserves native and standalone targets', async t => {
  const schedule = scheduleService()
  const team = structuredClone(TEAM)
  team.bots.m1.kind = 'dsh'
  const { ctx, home, rt } = setup({ schedule }, team)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const create = (actor, target) => schedule.create({
    title: 'Planning', prompt: 'Summarize the plan',
    timing: { kind: 'every', every_seconds: 60 }, target,
  }, actor)
  const crossBot = await create('w2', { kind: 'session', sessionId: 'm1' })
  const native = await create('m1', { kind: 'new_once', sessionId: 'native-1' })
  const standalone = await create('person', { kind: 'new_once', sessionId: 'standalone-1' })
  const guard = ctx.listeners.get('schedule/resolve-agent')[0]
  await assert.rejects(() => guard('m1', async () => 'delivered'), /blocked until its task can be paused/)
  await rt.revokeNewSchedules()
  assert.equal(crossBot.status, 'paused')
  assert.equal(native.status, 'active')
  assert.equal(standalone.status, 'active')
  for (const id of ['m1', 'person']) {
    const agent = { id, session: { id, header: { id, delegationDepth: 0 } } }
    const exec = { name: 'schedule_create', agent, arguments: { target: 'new_once' } }
    const policy = rt.sessionPolicyOf(id, agent)
    assert.notEqual(policy.state, 'unavailable')
    await rt.assertScheduleToolTarget(exec, policy)
  }
})

test('a top-level managed owner does not depend on a persisted header', async t => {
  const schedule = scheduleService()
  const { ctx, home, rt } = setup({ schedule })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  ctx.sessions = { get: id => id === 'w2' ? { id, header: { id, delegationDepth: 0 } } : undefined }
  let conflict = false
  ctx.provide('sessionPersistence', { async stat(id) {
    if (id !== 'w2') return undefined
    const header = conflict
      ? { id, origin: 'subagent', parentSession: 'm1', delegationDepth: 1 }
      : { id, delegationDepth: 0 }
    return { header }
  } })
  await rt.load()
  await schedule.create({
    title: 'Planning', prompt: 'Summarize the plan',
    timing: { kind: 'every', every_seconds: 60 },
    target: { kind: 'session', sessionId: 'w2' },
  }, 'w2')
  const guard = ctx.listeners.get('schedule/resolve-agent')[0]
  assert.equal(await guard('w2', async () => 'delivered'), 'delivered')
  conflict = true
  assert.equal(await guard('w2', async () => 'delivered'), 'delivered')
})

test('returned proof pauses new-scope rows only when predecessor sidecar writes are permitted', async t => {
  const schedule = scheduleService()
  const { ctx, home, rt } = setup({ schedule })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  rt.stateWriteProof = () => 'returned'
  rt.sidecarWritable = () => false
  await rt.load()
  const row = await freshTask(schedule, 'w2')
  await rt.revokeNewSchedules()
  assert.equal(row.status, 'active')
  rt.sidecarWritable = options => options?.predecessor === true
  await rt.revokeNewSchedules()
  assert.equal(row.status, 'paused')
})

test('a predecessor-restricted Bot can arm only from its durably bound Sessions', async t => {
  const schedule = scheduleService()
  const team = structuredClone(TEAM)
  team.bots.w1.denyTools = ['bash']
  const { ctx, home, rt } = setup({ schedule }, team)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const child = { id: 'child', session: { id: 'child', header: {
    id: 'child', origin: 'subagent', parentSession: 'w2', delegationDepth: 1,
  } } }
  const parent = { id: 'w2' }
  const arm = agent => rt.assertScheduleToolTarget({ name: 'schedule_create', agent,
    arguments: { target: 'this_session' } }, rt.sessionPolicyOf(agent.id, agent))
  assert.equal(rt.sessionPolicyOf('child', child).bot.id, 'w1')
  await assert.rejects(arm(child), /saved team binding/)
  await arm(parent)
  await arm({ id: 'w1' })
})

test('a top-level own-chat schedule does not need a readable header', async t => {
  const schedule = scheduleService()
  const { ctx, home, rt } = setup({ schedule })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  let unreadable = false
  ctx.provide('sessionPersistence', { async stat(id) {
    if (id !== 'w2') return undefined
    if (unreadable) throw new Error('temporary stat failure')
    return { header: { id, delegationDepth: 0 } }
  } })
  await rt.load()
  const row = await schedule.create({
    title: 'Planning', prompt: 'Summarize the plan',
    timing: { kind: 'every', every_seconds: 60 },
    target: { kind: 'session', sessionId: 'w2' },
  }, 'w2')
  const guard = ctx.listeners.get('schedule/resolve-agent')[0]
  unreadable = true
  assert.deepEqual(await rt.revokeNewSchedules(), [])
  assert.equal(row.status, 'active')
  assert.equal(await guard('w2', async () => 'delivered'), 'delivered')
  unreadable = false
  assert.deepEqual(await rt.revokeNewSchedules(), [])
  assert.equal(row.status, 'active')
  assert.equal(await guard('w2', async () => 'delivered'), 'delivered')
})

test('reservation fallback distinguishes an absent facility from a failed diagnostic read', async t => {
  const schedule = scheduleService()
  const { ctx, home, rt } = setup({ schedule })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const person = await freshTask(schedule, 'person')
  const guard = ctx.listeners.get('schedule/resolve-agent')[0]
  assert.equal(await guard('anonymous', async () => 'ran'), 'ran')
  const managed = await freshTask(schedule, 'w2')
  await assert.rejects(guard('anonymous', assert.fail), /blocked until/)
  assert.equal(managed.status, 'active')
  ctx.provide('storageDomain', { get: () => ({ table: () => ({
    get: id => id === person.id ? { record: { id }, pendingDelivery: { targetSessionId: 'anonymous' } } : undefined,
  }) }) })
  const own = await schedule.create({ title: 'Own', prompt: 'Own', timing: { kind: 'every', every_seconds: 60 },
    target: { kind: 'session', sessionId: 'person' } }, 'person')
  assert.equal(await guard('person', async () => 'ran'), 'ran')
  await assert.rejects(guard('anonymous', assert.fail), /held until/)
  assert.equal(own.status, 'active')
  assert.equal(managed.status, 'active')
})

test('a live child with failed durable lineage holds managed delivery and retries only while needed', async t => {
  const drive = serializedDrive()
  const { schedule } = drive
  const { ctx, home, rt } = setup({ schedule })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const header = { id: 'kid', origin: 'subagent', parentSession: 'w2', delegationDepth: 1 }
  ctx.sessions = { get: id => id === 'kid' ? { id, header } : undefined }
  let readable = false
  ctx.sessionPersistence = { stat: async id => {
    if (id !== 'kid') return undefined
    if (!readable) throw new Error('synthetic header read error')
    return { header }
  } }
  const row = await schedule.create({ title: 'Own', prompt: 'Own', timing: { kind: 'every', every_seconds: 60 },
    target: { kind: 'session', sessionId: 'w2' } }, 'kid')
  // Keep a previously armed row stable while evaluating provisional lineage.
  const guard = ctx.listeners.get('schedule/resolve-agent')[0]
  const before = drive.drives.length
  t.mock.timers.enable({ apis: ['setInterval'] })
  await assert.rejects(guard('w2', assert.fail), /held until/)
  t.mock.timers.tick(15_000)
  await settle(() => drive.drives.length === before + 1)
  await assert.rejects(guard('w2', assert.fail), /held until/)
  assert.equal(row.status, 'active')
  readable = true
  t.mock.timers.tick(15_000)
  await settle(() => drive.drives.length === before + 2)
  assert.equal(await guard('w2', async () => 'ran'), 'ran')
  readable = false
  await assert.rejects(guard('w2', assert.fail), /held until/)
  schedule.tasks.delete(row.id)
  t.mock.timers.tick(30_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(drive.drives.length, before + 2)
  await ctx.dispose()
  t.mock.timers.tick(30_000)
  assert.equal(drive.drives.length, before + 2)
})

test('verified native child can arm a fresh schedule and a live native owner keeps an existing reminder', async t => {
  const schedule = scheduleService()
  const team = structuredClone(TEAM)
  team.bots.w1.kind = 'dsh'
  const { ctx, home, rt } = setup({ schedule }, team)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const header = { id: 'kid', origin: 'subagent', parentSession: 'w2', delegationDepth: 1 }
  const agent = { id: 'kid', session: { id: 'kid', header } }
  ctx.sessions = { get: id => id === 'kid' ? agent.session : undefined }
  const policy = rt.sessionPolicyOf('kid', agent)
  assert.equal(policy.bot?.id, 'w1')
  await rt.assertScheduleToolTarget({ name: 'schedule_create', agent, arguments: { target: 'new_once' } }, policy)
  ctx.sessionPersistence = { stat: async id => {
    if (id === 'kid') throw new Error('synthetic header read error')
  } }
  await schedule.create({ title: 'Own', prompt: 'Own', timing: { kind: 'every', every_seconds: 60 },
    target: { kind: 'session', sessionId: 'w2' } }, 'kid')
  const guard = ctx.listeners.get('schedule/resolve-agent')[0]
  assert.equal(await guard('w2', async () => 'ran'), 'ran')
})


test('only unloaded legacy children with proven restricted parents can use the old pause sweep', async t => {
  const schedule = scheduleService()
  const team = structuredClone(TEAM)
  Object.assign(team.bots.w1, { kind: 'dsh', denyTools: ['bash'] })
  team.bots.m1.denyTools = ['bash']
  team.bots.other = { id: 'other', name: 'Unrestricted', sessionId: 'unrestricted' }
  const { ctx, home, rt } = setup({ schedule }, team)
  const host = new Context()
  t.after(async () => {
    await ctx.dispose()
    await host.fiber.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  const backend = await host.plugin(Jsonl, { root: join(home, 'sessions') })
  const store = host.get('sessionPersistence')
  async function child(id, parentSession) {
    const writer = await store.create({ version: 4, id, createdAt: 1, isSeeded: false, origin: 'subagent', parentSession })
    await writer.flush()
    await writer.close()
    const { header } = await store.stat(id)
    assert.equal(header.id, id)
    assert.equal(header.parentSession, parentSession)
    assert.equal(header.delegationDepth, 0)
    return header
  }
  await child('native-child', 'w2')
  await child('managed-child', 'm1')
  await child('unrestricted-child', 'unrestricted')
  await child('unknown-child', 'unbound-parent')
  const conflicted = await child('conflicting-child', 'w2')
  ctx.sessions = { get: id => id === conflicted.id
    ? { id, header: { ...conflicted, parentSession: 'm1', delegationDepth: 1 } } : undefined }
  ctx.provide('sessionPersistence', store)
  await rt.load()
  const guard = ctx.listeners.get('schedule/resolve-agent')[0]
  const native = await freshTask(schedule, 'native-child')
  const managed = await freshTask(schedule, 'managed-child')
  const unknown = await freshTask(schedule, 'unknown-child')
  const conflicting = await freshTask(schedule, 'conflicting-child')
  const unrestricted = await freshTask(schedule, 'unrestricted-child')
  const bound = await schedule.create({ title: 'Bound', prompt: 'Bound', timing: { kind: 'every', every_seconds: 60 },
    target: { kind: 'session', sessionId: 'w2' } }, 'managed-child')
  assert.deepEqual(new Set(await rt.revokeNewSchedules()), new Set([native.id, managed.id]))
  assert.equal(native.status, 'paused')
  assert.deepEqual([unrestricted, unknown, conflicting, bound].map(row => row.status), ['active', 'active', 'active', 'active'])
  await assert.rejects(guard('fresh-unresolved', assert.fail), /held until/)
  const ambiguous = await freshTask(schedule, 'native-child')
  rt.state.tasks ??= {}
  rt.state.tasks.w2 = { from: 'm1' }
  assert.deepEqual(await rt.revokeNewSchedules(), [])
  assert.equal(ambiguous.status, 'active')
  delete rt.state.tasks.w2
  const detail = id => schedule.create({ title: 'Legacy', prompt: 'Legacy', timing: { kind: 'every', every_seconds: 60 },
    target: { kind: 'new_once', sessionId: id } }, id === 'managed-destination' ? 'unrestricted-child' : 'native-child')
  await detail('native-destination')
  delete rt.botOf('w1').denyTools
  assert.equal(await guard('native-destination', async () => 'ran'), 'ran')
  await detail('managed-destination')
  t.mock.timers.enable({ apis: ['setInterval'] })
  let drives = 0
  schedule.runtime = { requestDrive: () => { drives++ } }
  await assert.rejects(guard('managed-destination', assert.fail), /blocked until/)
  t.mock.timers.tick(45_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(drives, 0)
  await backend.dispose()
  ctx.sessions = undefined
  ctx.provide('sessionPersistence', undefined)
  const after = await freshTask(schedule, 'native-child')
  assert.deepEqual(await rt.revokeNewSchedules(), [])
  assert.equal(after.status, 'active')
})

test('an independent unreadable sibling does not veto an old-scope pause', async t => {
  const schedule = scheduleService()
  const team = structuredClone(TEAM)
  team.bots.w1.denyTools = ['bash']
  const { ctx, home, rt } = setup({ schedule }, team)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  ctx.sessionPersistence = { stat: async id => {
    if (id === 'unknown-sibling') throw new Error('synthetic durable read failure')
  } }
  await rt.load()
  const row = await freshTask(schedule, 'unknown-sibling')
  row.involvedSessionIds.push('w2')
  assert.deepEqual(await rt.revokeNewSchedules(), [row.id])
  assert.equal(row.status, 'paused')
})

test('delivery read retries consume only the sampled holds and stop when no guard re-arms them', async t => {
  const drive = serializedDrive()
  const { schedule } = drive
  const { ctx, home, rt } = setup({ schedule })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  ctx.sessionPersistence = { stat: async id => {
    if (id === 'unknown-actor') throw new Error('synthetic durable read failure')
  } }
  await rt.load()
  const guard = ctx.listeners.get('schedule/resolve-agent')[0]
  const hold = id => assert.rejects(guard(id, assert.fail), /held until/)
  const once = async id => schedule.create({ title: 'Synthetic', prompt: 'Synthetic',
    timing: { kind: 'every', every_seconds: 60 }, target: { kind: 'new_once', sessionId: id } }, 'unknown-actor')
  const first = await once('first')
  await once('second')
  const paused = await once('paused')
  paused.status = 'paused'
  await freshTask(schedule, 'standalone')
  const before = drive.drives.length
  t.mock.timers.enable({ apis: ['setInterval'] })
  const tick = async (milliseconds = 15_000) => {
    t.mock.timers.tick(milliseconds)
    await new Promise(resolve => setImmediate(resolve))
  }
  await hold('first')
  schedule.tasks.delete(first.id)
  await tick()
  assert.equal(drive.drives.length, before)

  await hold('paused')
  await tick()
  await tick(30_000)
  assert.equal(drive.drives.length, before + 1)

  await hold('second')
  await hold('paused')
  let retried
  schedule.onDrive = () => { retried = hold('second') }
  await tick()
  await retried
  delete schedule.onDrive
  await tick()
  await tick(30_000)
  assert.equal(drive.drives.length, before + 3)

  // Keep a catalog read open while a different destination registers a new hold.
  await hold('second')
  const catalog = schedule.catalog
  const inFlight = Promise.withResolvers()
  const stale = await catalog()
  schedule.catalog = () => {
    schedule.catalog = catalog
    return inFlight.promise
  }
  await tick()
  await once('late')
  await hold('late')
  await tick()
  assert.equal(drive.drives.length, before + 3)
  inFlight.resolve(stale)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(drive.drives.length, before + 4)
  await tick()
  assert.equal(drive.drives.length, before + 5)

  await hold('late')
  const disposing = Promise.withResolvers()
  schedule.catalog = () => disposing.promise
  await tick()
  await ctx.dispose()
  disposing.resolve(await catalog())
  await tick(30_000)
  assert.equal(drive.drives.length, before + 5)
})

test('conflicting positive owner claims hold exact and fresh deliveries without recording either', async t => {
  const schedule = scheduleService()
  const team = structuredClone(TEAM)
  team.bots.w1.kind = 'dsh'
  const { ctx, home, rt } = setup({ schedule }, team)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  const record = rt.recordBotSession = t.mock.fn()
  await rt.load()
  const guard = ctx.listeners.get('schedule/resolve-agent')[0]
  const reminder = (kind, sessionId) => schedule.create({
    title: 'Synthetic', prompt: 'Synthetic', timing: { kind: 'every', every_seconds: 60 }, target: { kind, sessionId },
  }, 'w2')
  await reminder('session', 'w2')
  await reminder('new_once', 'fresh-conflict')
  assert.equal(await guard('w2', async () => 'ran'), 'ran')
  rt.state.tasks ??= {}
  rt.state.tasks.w2 = { from: 'm1' }
  assert.equal(rt.sessionPolicyOf('w2').conflict, true)
  for (const id of ['w2', 'fresh-conflict']) await assert.rejects(guard(id, assert.fail), /held until/)
  assert.equal(record.mock.callCount(), 0)
  assert.equal(rt.scheduledNativeOwner('fresh-conflict'), undefined)
  delete rt.state.tasks.w2
  assert.equal(await guard('w2', async () => 'ran'), 'ran')
  assert.equal(await guard('fresh-conflict', async () => 'ran'), 'ran')
  assert.equal(rt.scheduledNativeOwner('fresh-conflict'), 'w1')
})

test('a durable read failure does not erase a conflicting pair seen through the live child', async t => {
  const schedule = scheduleService()
  const team = structuredClone(TEAM)
  team.bots.w1.kind = 'dsh'
  const { ctx, home, rt } = setup({ schedule }, team)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  const header = { id: 'live-child', origin: 'subagent', parentSession: 'w2', delegationDepth: 1 }
  ctx.sessions = { get: id => id === 'live-child' ? { id, header } : undefined }
  ctx.sessionPersistence = { stat: async id => {
    if (id === 'live-child') throw new Error('synthetic read error')
  } }
  await rt.load()
  await schedule.create({ title: 'Fixture', prompt: 'Fixture', timing: { kind: 'every', every_seconds: 60 },
    target: { kind: 'session', sessionId: 'm1' } }, 'live-child')
  const guard = ctx.listeners.get('schedule/resolve-agent')[0]
  assert.equal(await guard('m1', async () => 'ran'), 'ran')
  rt.state.tasks ??= {}
  rt.state.tasks.w2 = { from: 'm1' }
  assert.equal(rt.sessionPolicyOf('live-child').conflict, true)
  await assert.rejects(guard('m1', assert.fail), /held until/)
  rt.multiuserHold = () => true
  await assert.rejects(guard('live-child', assert.fail), /multiuser Bot hold/)
  await assert.rejects(guard('m1', assert.fail), /multiuser Bot hold/)
  assert.equal(await guard('standalone', async () => 'ran'), 'ran')
  rt.multiuserHold = () => false
  delete rt.state.tasks.w2
  assert.equal(await guard('m1', async () => 'ran'), 'ran')
})

test('fallback does not authorize a conflicting parent behind a legacy or disagreeing child header', async t => {
  const schedule = scheduleService()
  const team = structuredClone(TEAM)
  team.bots.w1.kind = 'dsh'
  const { ctx, home, rt } = setup({ schedule }, team)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  const header = { version: 4, id: 'live-child', origin: 'subagent', parentSession: 'w2', delegationDepth: 0 }
  ctx.sessions = { get: id => id === header.id ? { id, header } : undefined }
  ctx.sessionPersistence = { stat: async id => id === header.id ? { header } : undefined }
  await rt.load()
  const row = await schedule.create({
    title: 'Fixture', prompt: 'Fixture', timing: { kind: 'every', every_seconds: 60 },
    target: { kind: 'session', sessionId: 'm1' },
  }, header.id)
  const guard = ctx.listeners.get('schedule/resolve-agent')[0]
  assert.equal(await guard('m1', async () => 'ran'), 'ran')
  rt.state.tasks ??= {}
  rt.state.tasks.w2 = { from: 'm1' }
  await assert.rejects(guard('m1', assert.fail), /held until/)
  ctx.provide('agents', { get: id => id === header.id ? { id, session: { id, header: {
    ...header, delegationDepth: 1, parentSession: 'different-parent',
  } } } : undefined })
  ctx.sessionPersistence = { stat: async id => {
    if (id === header.id) throw new Error('synthetic durable read failure')
  } }
  await assert.rejects(guard('m1', assert.fail), /held until/)
  assert.equal(row.status, 'active')
  delete rt.state.tasks.w2
  assert.equal(await guard('m1', async () => 'ran'), 'ran')
})

test('a denial wins within one task while separate anonymous candidates retain their read hold', async t => {
  const drive = serializedDrive()
  const { schedule } = drive
  const { ctx, home, rt } = setup({ schedule })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  let readable = false
  ctx.sessionPersistence = { stat: async id => {
    if (id === 'sibling' && !readable) throw new Error('synthetic durable read failure')
  } }
  rt.stateWriteProof = () => 'held'
  rt.sidecarWritable = () => false
  await rt.load()
  const guard = ctx.listeners.get('schedule/resolve-agent')[0]
  const create = (target, actors) => schedule.create({
    title: 'Fixture', prompt: 'Fixture', timing: { kind: 'every', every_seconds: 60 }, target,
  }, actors[0]).then(row => {
    row.involvedSessionIds.push(...actors.slice(1))
    return row
  })
  t.mock.timers.enable({ apis: ['setInterval'] })
  const tick = async () => {
    t.mock.timers.tick(15_000)
    await new Promise(resolve => setImmediate(resolve))
  }
  const before = drive.drives.length

  const once = await create({ kind: 'new_once', sessionId: 'once' }, ['sibling', 'm1'])
  await assert.rejects(guard('once', assert.fail), /blocked until its task can be paused/)
  once.involvedSessionIds.reverse()
  await assert.rejects(guard('once', assert.fail), /blocked until its task can be paused/)
  await tick()
  assert.equal(drive.drives.length, before)
  assert.equal(once.status, 'active')

  const doubt = await create({ kind: 'new_once', sessionId: 'multiple' }, ['sibling'])
  const denial = await create({ kind: 'new_once', sessionId: 'multiple' }, ['m1'])
  await assert.rejects(guard('multiple', assert.fail), /blocked until its task can be paused/)
  await tick()
  assert.equal(drive.drives.length, before)
  assert.equal(doubt.status, 'active')
  assert.equal(denial.status, 'active')

  const pending = await create({ kind: 'new' }, ['m1', 'sibling'])
  // The catalog is readable but no pending record attributes this destination.
  ctx.provide('storageDomain', { get: () => ({ table: () => ({ get: id => ({ record: { id } }) }) }) })
  for (let order = 0; order < 2; order++) {
    await assert.rejects(guard('anonymous', assert.fail), /blocked until its task can be paused/)
    await tick()
    assert.equal(drive.drives.length, before)
    pending.involvedSessionIds.reverse()
  }
  assert.equal(pending.status, 'active')

  const unknown = await create({ kind: 'new' }, ['sibling'])
  await assert.rejects(guard('anonymous', assert.fail), /held until its task's Sessions can be read/)
  await tick()
  assert.equal(drive.drives.length, before + 1)
  await tick()
  assert.equal(drive.drives.length, before + 1)

  let selected = pending
  ctx.provide('storageDomain', { get: () => ({ table: () => ({ get: id => ({
    record: { id },
    ...(id === selected.id ? { pendingDelivery: { targetSessionId: 'anonymous' } } : {}),
  }) }) }) })
  await assert.rejects(guard('anonymous', assert.fail), /blocked until its task can be paused/)
  await tick()
  assert.equal(drive.drives.length, before + 1)
  assert.deepEqual([pending.status, unknown.status], ['active', 'active'])

  selected = unknown
  await assert.rejects(guard('anonymous', assert.fail), /held until/)
  readable = true
  await tick()
  assert.equal(drive.drives.length, before + 2)
  assert.equal(await guard('anonymous', async () => 'ran'), 'ran')
  await tick()
  assert.equal(drive.drives.length, before + 2)
})

test('a managed reminder retries an unreadable destination until its ownership can be checked', async t => {
  const drive = serializedDrive()
  const { ctx, home, rt } = setup({ schedule: drive.schedule })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  let readable = false
  ctx.sessionPersistence = { stat: async id => {
    if (id === 'other-chat' && !readable) throw new Error('synthetic read failure')
  } }
  rt.stateWriteProof = () => 'held'
  rt.sidecarWritable = () => false
  await rt.load()
  const row = await drive.schedule.create({ title: 'Fixture', prompt: 'Fixture',
    timing: { kind: 'every', every_seconds: 60 }, target: { kind: 'session', sessionId: 'other-chat' },
  }, 'm1')
  const guard = ctx.listeners.get('schedule/resolve-agent')[0]
  t.mock.timers.enable({ apis: ['setInterval'] })
  const before = drive.drives.length
  await assert.rejects(guard('other-chat', assert.fail), /held until its task's Sessions can be read/)
  readable = true
  t.mock.timers.tick(15_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(drive.drives.length, before + 1)
  await assert.rejects(guard('other-chat', assert.fail), /blocked until its task can be paused/)
  assert.equal(row.status, 'active')
})

for (const restriction of [{ denyTools: ['bash'] }, { shell: false }]) {
  test(`restricted native reminders retry unreadable targets with ${Object.keys(restriction)[0]}`, async t => {
    const drive = serializedDrive()
    const team = structuredClone(TEAM)
    Object.assign(team.bots.w1, { kind: 'dsh' }, restriction)
    const { ctx, home, rt } = setup({ schedule: drive.schedule }, team)
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
    await rt.load()
    let readable = false
    const destinations = ['kid', 'unrelated']
    ctx.sessionPersistence = { stat: async id => {
      if (!destinations.includes(id)) return undefined
      if (!readable) throw new Error('synthetic header read error')
      if (id === 'kid') return { header: { id, origin: 'subagent', parentSession: 'w2', delegationDepth: 1 } }
    } }
    const guard = ctx.listeners.get('schedule/resolve-agent')[0]
    t.mock.timers.enable({ apis: ['setInterval'] })
    const rows = []
    for (const sessionId of destinations) {
      rows.push(await drive.schedule.create({ title: 'Fixture', prompt: 'Fixture',
        timing: { kind: 'every', every_seconds: 60 }, target: { kind: 'session', sessionId },
      }, 'w2'))
      await assert.rejects(guard(sessionId, assert.fail), /held until its task's Sessions can be read/)
    }
    assert.deepEqual(rows.map(row => row.status), ['active', 'active'])
    const before = drive.drives.length
    let retry
    drive.schedule.onDrive = () => {
      retry = Promise.allSettled([guard('kid', async () => 'delivered'), guard('unrelated', assert.fail)])
    }
    readable = true
    t.mock.timers.tick(15_000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(drive.drives.length, before + 1)
    const [own, unrelated] = await retry
    assert.deepEqual(own, { status: 'fulfilled', value: 'delivered' })
    assert.equal(unrelated.status, 'rejected')
    assert.match(unrelated.reason.message, /blocked until its task can be paused/)
    t.mock.timers.tick(15_000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(drive.drives.length, before + 1)
  })
}
