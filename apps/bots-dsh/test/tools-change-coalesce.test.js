import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { scratch } from './fixtures/w1-format-profile.mjs'

test('tools/change coalesces self-emitted register/dispose/restrict notifications into O(1) passes and avoids schema deep cloning', async (t) => {
  let schemasCalls = 0
  let viewCalls = 0
  let toolsChangeEmits = 0
  const ctx = fakeContext()
  const baseTools = ['bash', 'read', 'mail_send', 'mail_list', 'secret_get', 'write']
  const liveAgents = []

  const attachRestrict = (agent) => {
    const denied = new Set()
    const registered = new Set()
    let known = new Set(baseTools)
    agent._denied = denied
    agent._registered = registered
    agent._setTools = (list) => { known = new Set(list) }
    agent.ctx = {
      tools: {
        register: (def) => {
          registered.add(def.name)
          toolsChangeEmits += 1
          ctx.emit('tools/change')
          return () => {
            registered.delete(def.name)
            toolsChangeEmits += 1
            ctx.emit('tools/change')
          }
        },
        restrict: ({ deny }) => {
          for (const name of deny) denied.add(name)
          toolsChangeEmits += 1
          ctx.emit('tools/change')
          return () => {
            for (const name of deny) denied.delete(name)
            toolsChangeEmits += 1
            ctx.emit('tools/change')
          }
        },
      },
      on: () => () => {},
    }
    agent.visibleNames = () => new Set([...known].filter(name => !denied.has(name)))
    return agent
  }

  ctx.tools.view = (agent) => {
    viewCalls += 1
    const restrictableNames = new Set(baseTools)
    const visible = new Map()
    for (const name of baseTools) {
      if (!agent._denied?.has(name)) visible.set(name, { name })
    }
    return { visible, restrictableNames, knownNames: restrictableNames }
  }
  ctx.tools.schemas = (agent) => {
    schemasCalls += 1
    return [...(agent._visible ?? baseTools)].map(name => ({ name, parameters: { type: 'object' } }))
  }
  ctx.get = (name) => {
    if (name === 'agents') return { list: () => liveAgents, get: id => liveAgents.find(a => a.id === id) }
    return ctx.provided.get(name)
  }
  t.after(() => ctx.dispose())

  const rt = createRuntime(ctx, { home: scratch(t), github: false })
  await rt.load()
  rt.state.bots.b1 = { id: 'b1', name: 'One', roles: [], createdAt: Date.now() }
  rt.state.bots.b2 = { id: 'b2', name: 'Two', roles: [], createdAt: Date.now() }
  rt.state.connectors = { mail: { offFor: ['b1', 'b2'], connectedAt: Date.now() } }
  rt.indexSessions()

  const a1 = attachRestrict({ id: 'b1', session: { id: 'b1' } })
  const a2 = attachRestrict({ id: 'b2', session: { id: 'b2' } })
  liveAgents.push(a1, a2)

  // Only one tools/change listener should remain registered globally (connectors duplicate removed).
  assert.equal((ctx.listeners.get('tools/change') ?? []).length, 1)

  // shareBotTools + maskHiddenTools + maskConnectorTools + maskRoleTools emit tools/change via register/restrict,
  // but runSelfToolOp suppresses re-entrant reapplyToolMasks passes completely.
  rt.hideBotUnusedTools(a1)
  rt.hideBotUnusedTools(a2)
  assert.equal(schemasCalls, 0, 'view() path avoids deep schema cloning during tool masking')
  assert.ok(viewCalls > 0)

  // syncPackageTools, addTeamTool, and removeTeamTool emit tools/change from register/dispose
  // inside runSelfToolOp -> zero extra reapplyToolMasks passes!
  const viewsAfterHide = viewCalls
  const prevRoleRuntime = rt.roleRuntime
  rt.roleRuntime = {
    ...prevRoleRuntime,
    heldsOf: prevRoleRuntime?.heldsOf ?? (() => []),
    reconcile: prevRoleRuntime?.reconcile ?? (() => {}),
    tools: (_agent, currentKey) => currentKey === 'pkg-1'
      ? { key: 'pkg-1', definitions: [{ name: 'pkg_tool', description: 'p', parameters: {}, execute: async () => '' }], dispose: () => {} }
      : { key: 'pkg-1', definitions: [{ name: 'pkg_tool', description: 'p', parameters: {}, execute: async () => '' }], dispose: () => {} },
  }
  const emitsBeforePackageSync = toolsChangeEmits
  rt.hideBotUnusedTools(a1)
  assert.ok(toolsChangeEmits > emitsBeforePackageSync, 'syncPackageTools must emit tools/change via register()')
  const viewsBeforeSelfAddRemove = viewCalls
  const emitsBeforeAddRemove = toolsChangeEmits
  rt.addTeamTool({ name: 'extra_team_tool', description: 'e', parameters: {}, execute: async () => '' })
  rt.removeTeamTool('extra_team_tool')
  assert.ok(toolsChangeEmits > emitsBeforeAddRemove, 'addTeamTool/removeTeamTool must emit tools/change')
  await Promise.resolve()
  assert.equal(viewCalls - viewsAfterHide, 2, 'syncPackageTools self register must not trigger reapplyToolMasks across live agents')
  assert.equal(viewCalls, viewsBeforeSelfAddRemove, 'addTeamTool/removeTeamTool self register/dispose must not trigger reapplyToolMasks')

  // Emitting a burst of external tools/change events in one tick coalesces into a single microtask pass (O(1)).
  const emitsBefore = toolsChangeEmits
  const viewsBefore = viewCalls
  for (let i = 0; i < 20; i += 1) ctx.emit('tools/change')
  // Synchronously, microtask has not run yet.
  assert.equal(viewCalls, viewsBefore)
  await new Promise(resolve => queueMicrotask(resolve))
  assert.equal(toolsChangeEmits, emitsBefore)
  assert.ok(viewCalls - viewsBefore <= 4, `expected O(1) single pass for 20 burst emits, got ${viewCalls - viewsBefore} view calls`)
})
