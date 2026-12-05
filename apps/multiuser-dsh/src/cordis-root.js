// Cordis 4.1 exposes the root Context on `ctx.root`, while Cordis 4.2 moves it to
// `Context.root` (`Symbol.for('cordis.root')`) and throws on string `.root` Proxy reads.
const CORDIS_ROOT = Symbol.for('cordis.root')

export function rootOf(ctx, ContextClass) {
  if (ctx === null || typeof ctx !== 'object') return undefined
  const key = ContextClass?.root ?? CORDIS_ROOT
  try {
    const symRoot = ctx[key]
    if (symRoot !== null && typeof symRoot === 'object') return symRoot
  } catch { /* fall through to legacy string lookup */ }
  if (key !== CORDIS_ROOT) {
    try {
      const symRoot = ctx[CORDIS_ROOT]
      if (symRoot !== null && typeof symRoot === 'object') return symRoot
    } catch { /* fall through */ }
  }
  try {
    const root = ctx.root
    return root !== null && typeof root === 'object' ? root : undefined
  } catch {
    return undefined
  }
}
