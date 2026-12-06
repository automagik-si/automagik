// Paths that a native file tool would create or change, read from its call arguments.
// Unknown arguments return nothing so extra-folder auto-approval stays narrow and never
// approves unparsed targets without asking the user.
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

// `@deepseek-ai/dsh-fs-patch` is an optional peer that ships inside linked DSH checkouts;
// standalone installs omit it and receive no `apply_patch` target list.
let parsePatch
try {
  ({ parsePatch } = require('@deepseek-ai/dsh-fs-patch'))
} catch {}

export const patchParserAvailable = typeof parsePatch === 'function'

const FILE_TOOLS = Object.freeze({
  write: 'file_path',
  edit: 'file_path',
})

// Reads the raw targets (in call order, unexpanded) of one DSH file tool call. Returns an
// empty list when the tool is not covered or its arguments cannot be parsed completely.
export function fileTargetsOf(name, args) {
  if (Object.hasOwn(FILE_TOOLS, name)) {
    const target = args?.[FILE_TOOLS[name]]
    return typeof target === 'string' && target.trim() !== '' ? [target] : []
  }
  if (name === 'apply_patch' && typeof parsePatch === 'function' && typeof args?.input === 'string') {
    try {
      const hunks = parsePatch(args.input)
      return hunks.length === 0 ? [] : hunks.flatMap(op => (op.kind === 'update' ? [op.path, op.moveTo] : [op.path])).filter(Boolean)
    } catch {
      return []
    }
  }
  return []
}
