// Plain JSON Schema normalization, 13.5 KiB progressive MCP disclosure, and
// loopback Host/Origin DNS-rebinding guards for the local SSE MCP server.
import { isIP } from 'node:net'

const HOST_HEADER_RE = /^(?:\[([^\]]+)\]|([^:\s/\\?#@]+))(?::([0-9]+))?$/

/**
 * Validate an HTTP `Host` header against loopback addresses and an optional listen port.
 * Rejects rebound external hostnames, userinfo smuggling, or wrong ports before auth runs.
 */
export function isLoopbackHostHeader(host, exactPort) {
  if (typeof host !== 'string') return false
  const clean = host.trim().toLowerCase()
  if (clean === '') return false
  if (clean === '::1') return true
  const match = HOST_HEADER_RE.exec(clean)
  if (!match || (match[3] !== undefined && Number(match[3]) > 65535)) return false
  if (exactPort !== undefined && match[3] !== undefined && Number(match[3]) !== exactPort) return false
  const hostname = match[1] ?? match[2]
  if (match[1] !== undefined) return hostname === '::1'
  return hostname === 'localhost' || (isIP(hostname) === 4 && hostname.startsWith('127.'))
}

/**
 * Validate an HTTP `Origin` header: absent/empty (non-browser MCP clients) or canonical
 * loopback `http:`/`https:` origins pass; opaque `'null'`, non-loopback origins, or
 * non-canonical URLs with credentials/paths/queries are rejected.
 */
export function isLoopbackOrigin(origin) {
  if (origin === undefined) return true
  const trimmed = String(origin).trim()
  if (trimmed === '') return true
  let url
  try { url = new URL(trimmed) } catch { return false }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (trimmed !== url.origin) return false
  if (url.port !== '' && Number(url.port) === 0) return false
  return isLoopbackHostHeader(url.host)
}

const scalarType = type => typeof type === 'string'
const isSchemaObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

const SCHEMA_UNION_KEYS = ['oneOf', 'anyOf', 'allOf']
const SCHEMA_MAP_KEYS = ['properties', 'patternProperties', 'dependentSchemas']
const SCHEMA_CHILD_KEYS = [
  'items', 'prefixItems', 'additionalItems', 'additionalProperties',
  'unevaluatedProperties', 'unevaluatedItems', 'propertyNames', 'contentSchema',
  'contains', 'not', 'if', 'then', 'else',
]
const REF_DEF_KEYS = ['$ref', '$defs', 'definitions', '$dynamicRef', '$recursiveRef', '$dynamicAnchor', '$recursiveAnchor']
const MAX_REF_DEPTH = 32
const MAX_REF_EXPANSIONS = 5000

function matchesSchemaType(value, type) {
  switch (type) {
    case 'string': return typeof value === 'string'
    case 'boolean': return typeof value === 'boolean'
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'array': return Array.isArray(value)
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value)
    case 'null': return value === null
    default: return false
  }
}

const nullBranch = (branch) => {
  const type = branch?.type
  if (type === 'null') return true
  return Array.isArray(type) && !type.some(part => typeof part === 'string' && part !== 'null')
}

function enumType(values) {
  const kept = values.filter(value => value !== null)
  if (kept.length === 0) return undefined
  if (kept.every(value => typeof value === 'string')) return 'string'
  if (kept.every(value => typeof value === 'boolean')) return 'boolean'
  if (kept.every(value => typeof value === 'number')) return kept.every(Number.isInteger) ? 'integer' : 'number'
  return undefined
}

function hasSchemaRefsOrDefs(node, seen = new WeakSet()) {
  if (!isSchemaObject(node) || seen.has(node)) return false
  seen.add(node)
  for (const key of REF_DEF_KEYS) {
    if (Object.hasOwn(node, key)) return true
  }
  for (const key of SCHEMA_UNION_KEYS) {
    if (Array.isArray(node[key]) && node[key].some(branch => hasSchemaRefsOrDefs(branch, seen))) return true
  }
  for (const key of SCHEMA_MAP_KEYS) {
    if (isSchemaObject(node[key]) && Object.values(node[key]).some(schema => hasSchemaRefsOrDefs(schema, seen))) return true
  }
  if (isSchemaObject(node.dependencies)) {
    for (const value of Object.values(node.dependencies)) {
      if (isSchemaObject(value) && hasSchemaRefsOrDefs(value, seen)) return true
    }
  }
  for (const key of SCHEMA_CHILD_KEYS) {
    const value = node[key]
    if (Array.isArray(value)) {
      if (value.some(item => hasSchemaRefsOrDefs(item, seen))) return true
    } else if (isSchemaObject(value) && hasSchemaRefsOrDefs(value, seen)) {
      return true
    }
  }
  return false
}

function resolveLocalPointer(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined
  let current = root
  for (const segment of ref.slice(2).split('/')) {
    let decoded = segment
    try { decoded = decodeURIComponent(segment) } catch {}
    const token = decoded.replace(/~1/g, '/').replace(/~0/g, '~')
    if (current === null || typeof current !== 'object') return undefined
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9]\d*)$/.test(token) || !Object.hasOwn(current, token)) return undefined
      current = current[Number(token)]
    } else {
      if (!Object.hasOwn(current, token)) return undefined
      current = current[token]
    }
  }
  return isSchemaObject(current) ? current : undefined
}

function inlineChildren(out, root, resolving, ancestors, depth, budget) {
  for (const key of SCHEMA_UNION_KEYS) {
    if (Array.isArray(out[key])) {
      out[key] = out[key].map(branch => inlineRefs(branch, root, resolving, ancestors, depth, budget))
    }
  }
  for (const key of SCHEMA_MAP_KEYS) {
    if (isSchemaObject(out[key])) {
      out[key] = Object.fromEntries(Object.entries(out[key]).map(([name, schema]) => [name, inlineRefs(schema, root, resolving, ancestors, depth, budget)]))
    }
  }
  if (isSchemaObject(out.dependencies)) {
    out.dependencies = Object.fromEntries(Object.entries(out.dependencies).map(([name, value]) => [
      name,
      isSchemaObject(value) ? inlineRefs(value, root, resolving, ancestors, depth, budget) : value,
    ]))
  }
  for (const key of SCHEMA_CHILD_KEYS) {
    const value = out[key]
    if (Array.isArray(value)) {
      out[key] = value.map(item => inlineRefs(item, root, resolving, ancestors, depth, budget))
    } else if (isSchemaObject(value)) {
      out[key] = inlineRefs(value, root, resolving, ancestors, depth, budget)
    }
  }
  return out
}

function inlineRefs(node, root, resolving, ancestors, depth, budget) {
  if (!isSchemaObject(node)) return node
  if (ancestors.has(node)) return {}
  ancestors.add(node)
  try {
    const ref = Object.hasOwn(node, '$ref') && typeof node.$ref === 'string' ? node.$ref : undefined
    const siblings = { ...node }
    for (const key of REF_DEF_KEYS) delete siblings[key]
    inlineChildren(siblings, root, resolving, ancestors, depth, budget)
    if (ref === undefined) return siblings
    if (ref === '#' || resolving.has(ref) || depth >= MAX_REF_DEPTH || budget.remaining <= 0) {
      return siblings
    }
    const target = resolveLocalPointer(root, ref)
    if (target === undefined || ancestors.has(target)) return siblings
    budget.remaining -= 1
    resolving.add(ref)
    let expanded
    try {
      expanded = inlineRefs(target, root, resolving, ancestors, depth + 1, budget)
    } finally {
      resolving.delete(ref)
    }
    if (Object.keys(siblings).length === 0) return expanded
    const merged = { ...expanded, ...siblings }
    if (isSchemaObject(expanded.properties) && isSchemaObject(siblings.properties)) {
      merged.properties = { ...expanded.properties, ...siblings.properties }
    }
    if (Array.isArray(expanded.required) && Array.isArray(siblings.required)) {
      merged.required = [...new Set([...expanded.required, ...siblings.required])]
    }
    return merged
  } finally {
    ancestors.delete(node)
  }
}

export function inlineToolSchemaRefs(parameters) {
  if (!isSchemaObject(parameters) || !hasSchemaRefsOrDefs(parameters)) return parameters
  return inlineRefs(parameters, parameters, new Set(['#']), new WeakSet(), 0, { remaining: MAX_REF_EXPANSIONS })
}

function typed(node, { negated = false, enumValues } = {}) {
  if (!isSchemaObject(node)) return node
  const out = { ...node }
  for (const key of REF_DEF_KEYS) delete out[key]
  if (Object.hasOwn(node, 'const')) {
    delete out.const
    if (!Array.isArray(out.enum)) out.enum = [node.const]
  }
  let narrowedType = false
  for (const key of SCHEMA_UNION_KEYS) {
    const list = node[key]
    const first = list?.find?.(branch => !nullBranch(branch))
      ?? (negated && Array.isArray(list)
        ? list.find(branch => branch?.type === 'null' || (Array.isArray(branch?.type) && branch.type.includes('null')))
        : undefined)
    delete out[key]
    if (first !== undefined) {
      const inheritedEnum = Array.isArray(out.enum) ? out.enum : enumValues
      if (Array.isArray(first.type) && Array.isArray(inheritedEnum)) narrowedType = true
      Object.assign(out, typed(first, { negated, enumValues: Array.isArray(first.enum) ? undefined : inheritedEnum }))
    }
  }
  const activeEnum = Array.isArray(out.enum) ? out.enum : enumValues
  if (Array.isArray(out.type)) {
    const hasNull = out.type.includes('null')
    const named = out.type.filter(part => typeof part === 'string' && part !== 'null')
    if (named.length > 0) {
      const matched = Array.isArray(activeEnum)
        ? named.find(candidate => activeEnum.some(value => value !== null && matchesSchemaType(value, candidate)))
        : undefined
      out.type = matched ?? named[0]
      if (matched !== undefined) narrowedType = true
    } else if (negated && hasNull) {
      out.type = 'null'
    } else {
      delete out.type
    }
  }
  for (const key of SCHEMA_MAP_KEYS) {
    if (isSchemaObject(out[key])) {
      out[key] = Object.fromEntries(Object.entries(out[key]).map(([name, schema]) => [name, typed(schema, { negated })]))
    }
  }
  if (isSchemaObject(out.dependencies)) {
    out.dependencies = Object.fromEntries(Object.entries(out.dependencies).map(([name, value]) => [
      name,
      isSchemaObject(value) ? typed(value, { negated }) : value,
    ]))
  }
  for (const key of SCHEMA_CHILD_KEYS) {
    if (out[key] !== undefined) {
      const childOptions = { negated: key === 'not' ? !negated : negated }
      out[key] = Array.isArray(out[key]) ? out[key].map(item => typed(item, childOptions)) : typed(out[key], childOptions)
    }
  }
  if (out.type === undefined) {
    if (out.properties !== undefined) out.type = 'object'
    else if (out.items !== undefined) out.type = 'array'
    else if (Array.isArray(out.enum)) out.type = enumType(out.enum)
  }
  if (Array.isArray(out.enum) && scalarType(out.type) && out.type !== 'null') {
    const matched = narrowedType ? out.enum.filter(value => value !== null && matchesSchemaType(value, out.type)) : []
    out.enum = matched.length > 0 ? matched : out.enum.filter(value => value !== null)
  }
  return out
}

export function plainToolSchema(parameters) {
  return typed(inlineToolSchemaRefs(parameters ?? {}))
}

/**
 * Flatten JSON Schema unions, `$ref`/`$defs`, and `const` so strict ACP CLIs
 * (like Antigravity) accept every tool schema.
 */
export function flattenSchema(node) {
  if (node === null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(flattenSchema)
  return plainToolSchema(node)
}

export const DEFAULT_SCHEMA_BUDGET = 13_500
export const META_LIST_TOOLS = 'dsh_list_tools'
export const META_CALL_TOOL = 'dsh_call_tool'
export const META_TOOL_NAMES = new Set([META_LIST_TOOLS, META_CALL_TOOL])

const INLINE_DEFERRED_NAMES_MAX_BYTES = 600
const LIST_SUMMARY_MAX_CHARS = 180
const LIST_QUERY_FULL_SCHEMA_LIMIT = 5

export const DEFAULT_CORE_TOOLS = [
  'bash',
  'read',
  'edit',
  'write',
  'find',
  'glob',
  'grep',
  'ls',
  'load_skill',
  'read_own_chat',
  'use_secret',
  'approve_agent_action',
  'delegate_work',
  'ask_back',
  'answer_work',
  'note_bot',
  'list_bots',
  'post_to_group',
  'read_group_chat',
  'group_task',
  'bot_recall',
  'bot_remember',
  'ask_user',
  'group_goal',
  'schedule_create',
  'schedule_list',
]

const jsonBytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8')
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export const formatMcpTool = (tool, { flatten = false } = {}) => {
  const schema = tool.inputSchema ?? tool.parameters ?? { type: 'object', properties: {} }
  return {
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: flatten ? flattenSchema(schema) : schema,
  }
}

const summarizeDescription = (description) => {
  const oneLine = String(description ?? '').replace(/\s+/gu, ' ').trim()
  if (oneLine.length <= LIST_SUMMARY_MAX_CHARS) return oneLine
  return `${oneLine.slice(0, LIST_SUMMARY_MAX_CHARS - 1)}…`
}

const CALL_META_TOOL = {
  name: META_CALL_TOOL,
  description: `Invoke a deferred DSH tool by exact name and JSON arguments object. Use ${META_LIST_TOOLS} first if you need its schema.`,
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Exact DSH tool name to invoke' },
      arguments: { type: 'object', description: 'JSON object of arguments for the tool' },
    },
    required: ['name'],
  },
}

const LIST_TOOL_BASE_DESC = `List deferred DSH tools or inspect a tool's full JSON schema before calling ${META_CALL_TOOL}.`

function buildListMetaTool(deferredNames, maxToolBytes) {
  const schema = {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Exact tool name to inspect its full JSON schema' },
      query: { type: 'string', description: 'Keyword to filter available tools by name or description' },
    },
  }
  const bare = { name: META_LIST_TOOLS, description: LIST_TOOL_BASE_DESC, inputSchema: schema }
  if (deferredNames.length === 0) return bare
  const budget = Math.min(maxToolBytes, jsonBytes(bare) + INLINE_DEFERRED_NAMES_MAX_BYTES)
  const formatDesc = (names) => {
    const remaining = deferredNames.length - names.length
    const suffix = remaining > 0 ? ` (+${remaining} more)` : ''
    return `${LIST_TOOL_BASE_DESC} Deferred (${deferredNames.length}): ${names.join(', ')}.${suffix}`
  }
  const shown = []
  for (let i = 0; i < deferredNames.length; i += 1) {
    const candidateNames = [...shown, deferredNames[i]]
    const candidate = { ...bare, description: formatDesc(candidateNames) }
    if (jsonBytes(candidate) > budget) break
    shown.push(deferredNames[i])
  }
  if (shown.length === 0) return bare
  return { ...bare, description: formatDesc(shown) }
}

/**
 * Pack MCP tool definitions within `schemaBudget` bytes (13.5 KiB for Antigravity).
 * Tools that exceed the budget are deferred behind `dsh_list_tools` and `dsh_call_tool`.
 */
export function packMcpTools(listed, { schemaBudget, flattenSchemas = schemaBudget > 0, coreTools = DEFAULT_CORE_TOOLS } = {}) {
  const entries = (Array.isArray(listed) ? listed : []).map(tool => formatMcpTool(tool, { flatten: flattenSchemas }))
  if (!(schemaBudget > 0)) return { tools: entries, deferred: [], packed: false }
  const sizes = entries.map(jsonBytes)
  const totalBytes = sizes.reduce((sum, size) => sum + size, 0)
  if (totalBytes <= schemaBudget) return { tools: entries, deferred: [], packed: false }

  const callBytes = jsonBytes(CALL_META_TOOL)
  const bareListTool = buildListMetaTool([], 0)
  const bareListBytes = jsonBytes(bareListTool)
  const metaBaseBytes = callBytes + bareListBytes
  if (metaBaseBytes >= schemaBudget) {
    return {
      tools: [bareListTool, CALL_META_TOOL],
      deferred: entries,
      packed: true,
    }
  }

  const inlineReserve = Math.min(INLINE_DEFERRED_NAMES_MAX_BYTES, Math.floor((schemaBudget - metaBaseBytes) / 4))
  const directBudget = schemaBudget - metaBaseBytes - inlineReserve
  const byName = new Map(entries.map((entry, index) => [entry.name, { entry, size: sizes[index], index }]))
  const picked = new Set()
  let usedBytes = 0

  for (const name of coreTools) {
    const item = byName.get(name)
    if (item === undefined || picked.has(item.index)) continue
    if (usedBytes + item.size <= directBudget) {
      picked.add(item.index)
      usedBytes += item.size
    }
  }

  const remaining = entries
    .map((entry, index) => ({ entry, size: sizes[index], index }))
    .filter(item => !picked.has(item.index))
    .sort((a, b) => a.size - b.size || a.index - b.index)
  for (const item of remaining) {
    if (usedBytes + item.size <= directBudget) {
      picked.add(item.index)
      usedBytes += item.size
    }
  }

  const direct = entries.filter((_, index) => picked.has(index))
  const deferred = entries.filter((_, index) => !picked.has(index))
  const listMaxBytes = Math.max(bareListBytes, schemaBudget - usedBytes - callBytes)
  const listTool = buildListMetaTool(deferred.map(entry => entry.name), listMaxBytes)
  return {
    tools: [...direct, listTool, CALL_META_TOOL],
    deferred,
    packed: true,
  }
}

export function handleMetaListTools(listed, rawArgs, { schemaBudget, flattenSchemas = schemaBudget > 0, coreTools = DEFAULT_CORE_TOOLS } = {}) {
  const { deferred } = packMcpTools(listed, { schemaBudget, flattenSchemas, coreTools })
  const deferredNames = new Set(deferred.map(tool => tool.name))
  const args = isPlainObject(rawArgs) ? rawArgs : {}

  const wantedName = typeof args.name === 'string' ? args.name.trim() : ''
  if (wantedName !== '') {
    const tool = listed.find(item => item?.name === wantedName)
    if (tool === undefined) {
      return { isError: true, text: `Tool "${wantedName}" is not available in this session. Call ${META_LIST_TOOLS} without arguments to see available tools.` }
    }
    return { isError: false, text: JSON.stringify(formatMcpTool(tool, { flatten: flattenSchemas })) }
  }

  const query = typeof args.query === 'string' ? args.query.trim() : ''
  if (query !== '') {
    const needle = query.toLowerCase()
    const matches = listed.filter(tool =>
      String(tool?.name ?? '').toLowerCase().includes(needle)
      || String(tool?.description ?? '').toLowerCase().includes(needle))
    if (matches.length === 0) {
      return { isError: false, text: `No DSH tools matched "${query}". Call ${META_LIST_TOOLS} without arguments to list available tools.` }
    }
    if (matches.length <= LIST_QUERY_FULL_SCHEMA_LIMIT) {
      return {
        isError: false,
        text: JSON.stringify({
          tools: matches.map(tool => formatMcpTool(tool, { flatten: flattenSchemas })),
          note: `Invoke deferred tools with ${META_CALL_TOOL}({ name, arguments }).`,
        }),
      }
    }
    return {
      isError: false,
      text: JSON.stringify({
        tools: matches.map(tool => ({
          name: tool.name,
          deferred: deferredNames.has(tool.name),
          summary: summarizeDescription(tool.description),
        })),
        note: `Call ${META_LIST_TOOLS}({ name }) for full inputSchema, then ${META_CALL_TOOL}({ name, arguments }) to invoke.`,
      }),
    }
  }

  const catalog = deferred.length > 0 ? deferred : listed
  return {
    isError: false,
    text: JSON.stringify({
      tools: catalog.map(tool => ({
        name: tool.name,
        summary: summarizeDescription(tool.description),
      })),
      note: `Call ${META_LIST_TOOLS}({ name }) for full inputSchema, then ${META_CALL_TOOL}({ name, arguments }) to invoke.`,
    }),
  }
}

export function resolveMetaCallTool(listed, rawArgs) {
  if (!isPlainObject(rawArgs)) {
    return { isError: true, text: `${META_CALL_TOOL} requires a JSON object with "name" and optional "arguments".` }
  }
  const targetName = typeof rawArgs.name === 'string' ? rawArgs.name.trim() : ''
  if (targetName === '') {
    return { isError: true, text: `${META_CALL_TOOL} requires a non-empty string "name".` }
  }
  if (targetName === META_LIST_TOOLS || targetName === META_CALL_TOOL) {
    return { isError: true, text: `Cannot invoke meta-tool "${targetName}" via ${META_CALL_TOOL}.` }
  }
  if (!listed.some(item => item?.name === targetName)) {
    return { isError: true, text: `Tool "${targetName}" is not available in this session.` }
  }
  const rawToolArgs = rawArgs.arguments
  let targetArgs
  if (rawToolArgs === undefined || rawToolArgs === null) {
    targetArgs = {}
  } else if (isPlainObject(rawToolArgs)) {
    targetArgs = rawToolArgs
  } else if (typeof rawToolArgs === 'string') {
    const trimmed = rawToolArgs.trim()
    if (trimmed === '') {
      targetArgs = {}
    } else {
      try {
        const parsed = JSON.parse(trimmed)
        if (!isPlainObject(parsed)) {
          return { isError: true, text: `${META_CALL_TOOL} "arguments" must be a JSON object.` }
        }
        targetArgs = parsed
      } catch {
        return { isError: true, text: `${META_CALL_TOOL} "arguments" must be a JSON object.` }
      }
    }
  } else {
    return { isError: true, text: `${META_CALL_TOOL} "arguments" must be a JSON object.` }
  }
  return { isError: false, name: targetName, arguments: targetArgs }
}
