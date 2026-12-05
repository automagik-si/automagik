// The product(s) Automagik was opened for: `omni desktop` starts it with Omni preloaded,
// `genie desktop` with Genie (apps/desktop src/dsh.js preloadOf), and hosted workspaces may
// pass a comma-separated list like `AUTOMAGIK_PRELOAD=omni,genie`. Unfold's own instance
// starts with Unfold. The team step lists those first and starts with them chosen. Anything
// invalid, or nothing, is no preference.
import { z } from 'zod'

export const PRELOADS = Object.freeze(['omni', 'genie', 'unfold'])
const Preload = z.string().trim().toLowerCase().pipe(z.enum(PRELOADS))

/** Ordered unique preloaded products from AUTOMAGIK_PRELOAD (single value or CSV). */
export function preloadsOf(env = process.env) {
  const raw = env?.AUTOMAGIK_PRELOAD
  if (typeof raw !== 'string') return []
  const trimmed = raw.trim()
  if (trimmed === '') return []
  const items = []
  for (const part of trimmed.split(',')) {
    const parsed = Preload.safeParse(part)
    if (!parsed.success) return []
    if (!items.includes(parsed.data)) items.push(parsed.data)
  }
  return items
}

/** Primary preloaded product ('omni', 'genie', 'unfold'), or null for none. */
export function preloadOf(env = process.env) {
  return preloadsOf(env)[0] ?? null
}
