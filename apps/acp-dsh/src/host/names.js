import { randomBytes } from 'node:crypto'

// Names that cross a process or a provider boundary, kept in one module so the bridge, the
// back-channel and the adapter cannot drift apart on them (RFC 0003, amendment, "The bridge").
// The server name is a contract: a Claude Code allow rule reads `mcp__dsh__*`.
export const BRIDGE_NAME = 'dsh'
export const HISTORY_TOOL_NAME = 'read_own_chat'
export const agyBridgeName = (tool, server = BRIDGE_NAME) => `mcp_${server}_${tool}`
export const ompBridgeName = tool => `mcp__${BRIDGE_NAME}_${tool}`
export const AGY_SKILL_TOOL = agyBridgeName('load_skill')
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'

export function agyRunServerName() {
  return BRIDGE_NAME + Array.from(randomBytes(10), byte => BASE32[byte & 31]).join('')
}

export const CREDENTIAL_ENV = 'DSH_BRIDGE_CREDENTIAL'
export const URL_ENV = 'DSH_BRIDGE_URL'
// The source marker of the tool-call block every bridge call adds as its v4 advertisement. It
// keeps that block out of provider history: the surface replaces it, and replay skips it.
export const SYNTHETIC_KIND = 'acp-bridge'

/**
 * The DSH tool a Hermes `tool_call` title names, or undefined. Hermes mounts the bridge as an
 * editor server `editor_<server>_<8 hex>` and titles a call `<tool name>` or
 * `<tool name>: <preview>` with nothing else naming it (agents.js, acp-hermes). Only for the
 * chat's display: a title is the agent's own text, so it never answers a permission question,
 * never marks a call as the bridge's and never runs anything (acp.js, adapter.js).
 */
export function hermesBridgeTool(title, server = BRIDGE_NAME) {
  if (typeof title !== 'string' || !/^[A-Za-z0-9]+$/.test(server)) return undefined
  const match = new RegExp(`^mcp__editor_${server}_[0-9a-f]{8}__([A-Za-z0-9_]+)(?::\\s|$)`).exec(title)
  return match?.[1]
}

/** The structured tool name an MCP server's tool gets in the agent. */
export const mcpName = (server, tool) => `mcp__${server}__${tool}`

/**
 * Whether a structured tool name belongs to the bridge.
 * Without explicit server identity (`mcpServer`), only exact `mcp__<server>__*` matches;
 * flat/single-underscore forms (`mcp__<server>_*`, `mcp_<server>_*`) and bare
 * progressive-disclosure meta tools (`dsh_list_tools`, `dsh_call_tool`) require the wire
 * update's `mcpServer` to equal the registered loopback server name.
 */
export function isBridgeName(name, serverOrOpts = BRIDGE_NAME) {
  if (typeof name !== 'string' || name === '') return false
  const opts = typeof serverOrOpts === 'string' ? { server: serverOrOpts } : (serverOrOpts ?? {})
  const servers = Array.isArray(opts.servers)
    ? opts.servers
    : [typeof opts.server === 'string' && opts.server !== '' ? opts.server : BRIDGE_NAME]
  const { mcpServer, provider } = opts
  for (const server of servers) {
    if (typeof server !== 'string' || server === '') continue
    if (mcpServer !== undefined && mcpServer !== server) continue
    const prefix = `mcp__${server}__`
    if (name.startsWith(prefix) && name.length > prefix.length) return true
    if (mcpServer === server) {
      if (provider === 'acp-omp' && name.startsWith(`mcp__${server}_`) && !name.slice(`mcp__${server}_`.length).includes('__')) {
        return true
      }
      if (provider === 'acp-antigravity' && name.startsWith(`mcp_${server}_`) && name.length > `mcp_${server}_`.length) {
        return true
      }
      if (name === 'dsh_list_tools' || name === 'dsh_call_tool') {
        return true
      }
    }
  }
  return false
}

// The failure code of a turn an agent refused because its CLI is not signed in (ACP's
// `auth_required`). The Bot team reads it by name: such a turn never moves to a fallback model
// and asks for a sign-in instead (bots-dsh, fallback.js and models.js).
export const MODEL_ACCESS_REQUIRED = 'MODEL_ACCESS_REQUIRED'
// The failure code of a turn the host stopped from outside the app: its agent process got the
// host's SIGTERM, or the agent cancelled its own prompt while the DSH turn was still live. The
// Bot team reads it by name (bots-dsh resume.js): the work was cut while running, so it is
// resumed after the restart instead of being marked failed.
export const AGENT_INTERRUPTED = 'AGENT_INTERRUPTED'
// ACP's `auth_required` error (RequestError.authRequired in the SDK): JSON-RPC -32000, whose
// message starts "Authentication required". -32000 alone is any server error.
const AUTH_REQUIRED_CODE = -32000

/** Whether an error an agent raised says its CLI must sign in first. */
export const isAuthRequired = error => error?.code === AUTH_REQUIRED_CODE && /^authentication required/i.test(String(error?.message ?? ''))
