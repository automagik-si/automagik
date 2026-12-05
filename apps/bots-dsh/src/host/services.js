export function rootOf(ctx) {
  if (!ctx || typeof ctx !== 'object') return ctx
  try {
    if (ctx.root && typeof ctx.root === 'object') return ctx.root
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
