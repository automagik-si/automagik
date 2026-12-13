import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'

export function rootOf(ctx) {
  if (!ctx || typeof ctx !== 'object') return ctx
  try {
    const root = ctx[Symbol.for('cordis.root')]
    if (root && typeof root === 'object') return root
  } catch {}
  let current = ctx
  while (current && typeof current === 'object' && Object.hasOwn(current, 'parent') && current.parent) {
    current = current.parent
  }
  return current
}

export function serviceOf(ctx, name) {
  return rootOf(ctx)?.get?.(name)
}

export function unwrapService(value) {
  let current = value
  const seen = new Set()
  while (current != null && typeof current === 'object') {
    if (seen.has(current)) break
    seen.add(current)
    if (Object.hasOwn(current, 'target')) {
      current = current.target
      continue
    }
    const proto = Object.getPrototypeOf(current)
    if (proto !== null && proto !== Object.prototype && Object.hasOwn(proto, 'target')) {
      current = proto.target
      continue
    }
    break
  }
  return current
}

// Keep a receipt for each registration we own. A disposed and re-added
// definition must not inherit the original call's approval.
const owned = new WeakMap()

// A program root exposes run_code, not the definitions in its SDK. A separate
// native root in an otherwise unused scope sees the same inherited registrations
// and restrictions, without changing the root of any Session.
export function toolBindings(ctx) {
  if (!ctx.tools?.setRoot || !ctx.inject) return ctx.tools
  const bindings = new NativeToolRegistry()
  ctx.inject(['tools'], owner => {
    const scope = createScope(owner, {})
    scope.ctx.tools.setRoot(bindings)
  })
  return bindings
}

export function declaredTool(tools, bindings, name, agent, step) {
  const direct = tools.get(name, agent)
  if (direct) return !step || step.declares(direct) ? direct : undefined
  const program = tools.get('run_code', agent)
  if (program && (!step || step.declares(program))) return bindings.get(name, agent)
}

export function registerTeamTool(tools, definition, registry) {
  const scope = tools.ctx && scopeOf(tools.ctx)
  let dispose
  if (registry && scope) {
    registry.set(scope, [definition.name])
    dispose = () => registry.set(scope, [])
  } else dispose = tools.register(definition)
  if (!scope) return dispose
  const bindings = owned.get(scope) ?? new Map()
  owned.set(scope, bindings)
  const receipt = { definition }
  bindings.set(definition.name, receipt)
  receipt.dispose = () => {
    if (bindings.get(definition.name) === receipt) bindings.delete(definition.name)
    return dispose()
  }
  return receipt.dispose
}

export const teamBinding = (agent, name) => owned.get(agent)?.get(name)
