// The Scheduled tasks page's rule text. DSH 0.2.2's own schedule tools create rrule tasks,
// so Settings must show their rule; before the rrule case it showed nothing.
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'

const plugin = dirname(dirname(fileURLToPath(import.meta.url)))
const { outputFiles } = await build({
  stdin: { contents: "export { SchedulesPage, ScheduleSummary, timingText } from './src/client/schedules.js'", resolveDir: plugin },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
const react = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  Fragment: 'fragment',
  useEffect() {},
  useState: value => [value, () => {}],
}
runInNewContext(outputFiles[0].text, {
  module,
  exports: module.exports,
  require: name => ({ react, 'react-dom': { createPortal: node => node } })[name] ?? {},
  Intl,
  Date,
})

test('an rrule task shows its rule line, without the DTSTART header', () => {
  const task = { kind: 'rrule', rrule: 'DTSTART:20300101T090000Z\nRRULE:FREQ=DAILY;INTERVAL=2' }
  assert.equal(module.exports.timingText(task), 'On the schedule FREQ=DAILY;INTERVAL=2')
})

function mountSchedule(Component, props) {
  const slots = []
  let at = 0
  let dirty = true
  let tree
  let effects = []
  const timers = new Map()
  let nextTimer = 0
  const effect = (run, deps) => {
    const i = at++
    const prev = slots[i]
    if (!prev || deps.some((v, idx) => v !== prev.deps[idx])) {
      effects.push(() => { prev?.cleanup?.(); slots[i] = { deps, cleanup: run() } })
    }
  }
  const hooks = {
    createElement: (type, p, ...children) => ({ type, props: p ?? {}, children: children.flat(Infinity) }),
    Fragment: 'fragment',
    useEffect: (run, deps = []) => effect(run, deps),
    useLayoutEffect: (run, deps = []) => effect(run, deps),
    useRef: (current) => { const i = at++; return slots[i] ??= { current } },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useState: (init) => {
      const i = at++
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
      return [slots[i], (val) => {
        const next = typeof val === 'function' ? val(slots[i]) : val
        if (slots[i] !== next) { slots[i] = next; dirty = true }
      }]
    },
  }
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: name => ({ react: hooks, 'react-dom': { createPortal: node => node } })[name] ?? {},
    Intl,
    Date,
    setTimeout: (fn) => { timers.set(++nextTimer, fn); return nextTimer },
    clearTimeout: id => timers.delete(id),
  })
  const render = () => {
    while (dirty) {
      dirty = false
      at = 0
      effects = []
      const Comp = mod.exports[Component]
      const expand = (node) => {
        if (Array.isArray(node)) return node.map(expand)
        if (!node || typeof node !== 'object') return node
        if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }))
        return { ...node, children: node.children.map(expand) }
      }
      tree = expand(Comp(props))
      for (const run of effects) run()
    }
  }
  const find = (node, match) => {
    if (Array.isArray(node)) return node.flatMap(child => find(child, match))
    if (!node || typeof node !== 'object') return []
    return [...(match(node) ? [node] : []), ...find(node.children, match)]
  }
  render()
  const flushTimers = () => {
    for (const [id, fn] of Array.from(timers)) { timers.delete(id); fn() }
  }
  return { render, tree: () => tree, find, flushTimers }
}

test('SchedulesPage surfaces load failure with Retry instead of infinite Loading, and surfaces delete failure', async () => {
  let loadCalls = 0
  let schedulesImpl = async () => {
    loadCalls += 1
    throw new Error('schedules unavailable')
  }
  const task = { id: 't1', sessionId: 'b1', botId: 'b1', title: 'Daily check', prompt: 'Check', kind: 'daily', time: '09:00', status: 'active', scheduledAt: '2030-01-01T09:00:00Z' }
  const actions = {
    schedules: () => schedulesImpl(),
    scheduleDelete: async () => { throw new Error('delete forbidden') },
    openSettings() {},
  }
  const roster = { bots: [{ id: 'b1', name: 'Ops', avatar: { shape: 'frog' } }], byId: { b1: { id: 'b1', name: 'Ops', avatar: { shape: 'frog' } } }, rooms: [], roomsById: {} }
  const page = mountSchedule('SchedulesPage', { roster, actions })
  await new Promise(resolve => setTimeout(resolve, 10))
  page.render()
  const alerts = page.find(page.tree(), n => n.props?.role === 'alert')
  assert.equal(alerts.length, 1, 'expected error banner on schedules load failure')
  assert.match(JSON.stringify(alerts[0]), /schedules unavailable/)
  assert.ok(!JSON.stringify(page.tree()).includes('Loading…'))
  const retryBtn = page.find(page.tree(), n => n.type === 'button' && JSON.stringify(n.children).includes('Try again'))[0]
  assert.ok(retryBtn, 'expected Retry / Try again button')

  // Retry succeeds and loads the task
  schedulesImpl = async () => {
    loadCalls += 1
    return { available: true, tasks: [task] }
  }
  retryBtn.props.onClick()
  page.render()
  await new Promise(resolve => setTimeout(resolve, 10))
  page.render()
  assert.ok(loadCalls >= 2)
  assert.ok(JSON.stringify(page.tree()).includes('Daily check'))

  // Two-click delete rejects and surfaces error instead of swallowing it
  const removeBtn = () => page.find(page.tree(), n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-task-remove'))[0]
  removeBtn().props.onClick()
  page.render()
  removeBtn().props.onClick()
  page.render()
  await new Promise(resolve => setTimeout(resolve, 10))
  page.render()
  const deleteAlerts = page.find(page.tree(), n => n.props?.role === 'alert')
  assert.equal(deleteAlerts.length, 1, 'expected error banner on scheduleDelete failure')
  assert.match(JSON.stringify(deleteAlerts[0]), /delete forbidden/)
  assert.equal(removeBtn().props.disabled, false, 'busy flag must clear after delete error')
})

test('SchedulesPage shows polling error and Try again alongside AutomationOff when cached view is unavailable', async () => {
  let attempt = 0
  const actions = {
    schedules: async () => {
      attempt += 1
      if (attempt === 1) return { available: false, tasks: [] }
      throw new Error('poll timed out')
    },
    openHarnessSettings: () => {},
  }
  const page = mountSchedule('SchedulesPage', { roster: { bots: [], rooms: [] }, actions })
  await new Promise(resolve => setTimeout(resolve, 10))
  page.render()
  assert.equal(page.find(page.tree(), n => n.props?.role === 'alert').length, 0)
  assert.match(JSON.stringify(page.tree()), /Open Harness settings/)

  // Next poll fails while cached view stays { available: false }.
  page.flushTimers()
  await new Promise(resolve => setTimeout(resolve, 10))
  page.render()
  const alerts = page.find(page.tree(), n => n.props?.role === 'alert')
  assert.equal(alerts.length, 1, 'polling error must still render when cached view has available: false')
  assert.match(JSON.stringify(alerts[0]), /poll timed out/)
  assert.match(JSON.stringify(alerts[0]), /Try again/)
  assert.match(JSON.stringify(page.tree()), /Open Harness settings/, 'AutomationOff guidance must remain visible')
})
