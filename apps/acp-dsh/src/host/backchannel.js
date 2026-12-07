// The bridge→DSH leg (RFC 0003, amendment, "The bridge"). The bridge runs as the agent's child,
// so it cannot inherit a pipe from DSH: it reaches this plugin over a loopback HTTP channel with
// a per-session credential minted at spawn and passed only in that bridge's env. The credential
// binds a request to its Session. The host revokes it when the session or agent process ends,
// a fork replaces it, or a probe ends. A bridge process exit only detaches, so a respawn can
// use the same credential. Same-user code can read the bearer and impersonate a replacement.
// DSH's server-side approval service owns each call under the Session's level.
//
// This module also owns the tool set the bridge serves: the Session's preset tools (standard,
// or cordis in creator mode: whatever preset the Session runs), minus the tools its level cannot
// use, minus the mirror tool. A preset, model or level change is a new signature, and the
// bridge announces it (`notifications/tools/list_changed`) instead of the agent keeping a stale
// list.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { createAssistantMessage, createDeveloperMessage, createToolResultMessage, HarnessError } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import { TOOL_ABORTED_BEFORE_DISPATCH } from '@deepseek-ai/dsh-tools'
import { HISTORY_TOOL_NAME, SYNTHETIC_KIND } from './names.js'
import { bridgeImages, nestedPlaceholder, readMsOf, readStoredImage, refMediaType } from './bridge-image.js'
import {
  DEFAULT_CORE_TOOLS, DEFAULT_SCHEMA_BUDGET, flattenSchema, handleMetaListTools,
  isLoopbackHostHeader, isLoopbackOrigin, META_CALL_TOOL, META_LIST_TOOLS, META_TOOL_NAMES,
  packMcpTools, resolveMetaCallTool,
} from './mcp-schema.js'
import { levelOf, TOOL_NAME } from './tool.js'
import { guardSession } from './write-guard.js'

export {
  DEFAULT_CORE_TOOLS, DEFAULT_SCHEMA_BUDGET, flattenSchema, isLoopbackHostHeader, isLoopbackOrigin,
  META_CALL_TOOL, META_LIST_TOOLS, META_TOOL_NAMES, packMcpTools,
}

export function bridgeRefusalText(name, outcome, policy) {
  if (outcome === 'rejected') return policy === 'never'
    ? `Nobody was asked about ${name}: approval prompts are off in this conversation, so DSH refused it.`
    : `The person rejected ${name}.`
  if (outcome === 'unavailable') return `DSH could not approve ${name}: nobody could answer its approval request.`
  return `DSH could not approve ${name}.`
}

/**
 * The text an in-process approval listener left on a bridge ask it rejected (`bridgeCall.refused`,
 * the Solver's review guard, RFC 0048), so the agent reads why instead of "The person rejected".
 */
export const refusedText = request => {
  const reason = request?.bridgeCall?.refused?.reason
  return typeof reason === 'string' && reason.trim() !== '' ? reason.replace(/\s+/g, ' ').slice(0, 2000) : undefined
}

/** How long a bridge's long-poll and SSE keepalive wait before emitting a heartbeat. */
export const WAIT_MS = 20_000
export const KEEPALIVE_MS = 20_000
// DSH's file tools (dsh-tool-fs). Their own work takes milliseconds, so a call of one that has
// no answer after FILE_TOOL_TIMEOUT_MS is stuck on something else (the turn that should take it,
// an approval nobody answers, a wedged run): the bridge stops waiting, says so, and logs it.
export const FILE_TOOLS = Object.freeze(new Set(['read', 'read_image', 'write', 'edit', 'apply_patch']))
// Five minutes: hundreds of times the slowest real read or write, time enough for a person to
// answer an approval card, and far inside the MCP client's own limit (Claude Code gives a
// silent call 1800 s), so the agent hears a clear error instead of a timeout half an hour later.
export const FILE_TOOL_TIMEOUT_MS = 300_000
// What a bridged call can be waiting on, as the timeout and diagnostics say it.
export const WAITING_ON = Object.freeze({
  turn: 'the agent turn to hand it to DSH',
  step: 'an open DSH step',
  approval: 'an approval answer',
  run: 'the tool to finish',
})
// Before these the call had not started: it will not run after the bridge stops waiting.
const NOT_STARTED = new Set(['turn', 'step'])
const BRIDGE_TIMEOUT_CODE = 'BRIDGE_TOOL_TIMEOUT'
const UNREADABLE_CODE = 'BRIDGE_UNREADABLE_REQUEST'

// The file a call names, for a message or a log line: a path only (never content), one line,
// capped. apply_patch names its files inside the patch text, which is never read here.
function fileOf(args) {
  const path = args?.file_path ?? args?.path
  if (typeof path !== 'string' || path === '') return undefined
  const line = path.replace(/[\x00-\x1f\x7f-\x9f]/g, '?')
  return line.length > 300 ? `${line.slice(0, 300)}…` : line
}
const MAX_BODY = 16 * 1024 * 1024
const MAX_RETIRED = 64
const OUTPUT_LIMIT = 20_000
// A reviewer that never answers must not hold the bridge's call forever. Auto only.
const REVIEW_TIMEOUT_MS = 120_000
// Events that can change the Session's level while a review is pending.
const LEVEL_EVENTS = new Set(['permission/preset', 'sandbox/mode', 'approval/policy'])
const CANCELLED_INFO = Object.freeze({ name: 'BridgeCancelledError', code: 'BRIDGE_CANCELLED' })
const APPROVAL_ABORT_INFO = Object.freeze({ name: 'AbortError', code: TOOL_ABORTED_BEFORE_DISPATCH })

// Match the DSH pipeline's pre-execute approval denials for asks carried by the bridge.
const approvalDenial = (reason, code) => ({ kind: 'deny', reason, info: { name: 'ApprovalError', code } })

class ApprovalError extends HarnessError {}

function historyCancelled() {
  return { content: [], isError: true, error: CANCELLED_INFO }
}

const secretRequests = new WeakMap()
const secretRequestIds = new WeakMap()
const digestArguments = args => createHash('sha256').update(JSON.stringify(args ?? {})).digest('hex')

function currentSecretRequest(record, prompt, attachmentSignal) {
  return record.listed && !record.closed && !record.disconnected &&
    attachmentSignal !== undefined && !attachmentSignal.aborted && attachmentSignal === record.attachmentAbort?.signal &&
    prompt !== undefined && !prompt.aborted && prompt === record.historyPrompt?.() &&
    record.restrictedSecretRequest?.(prompt) === true
}

function issueSecretRequest(record, body, id, prompt, attachmentSignal) {
  if (body.name !== 'use_secret' || Object.hasOwn(body, 'callId') || id === undefined || id !== record.attachment ||
      !currentSecretRequest(record, prompt, attachmentSignal)) return
  const { requestId } = body
  if (!(typeof requestId === 'string' && requestId !== '' || Number.isSafeInteger(requestId))) return
  let ids = secretRequestIds.get(attachmentSignal)
  if (ids === undefined) secretRequestIds.set(attachmentSignal, ids = new Set())
  if (ids.has(requestId)) return
  ids.add(requestId)
  const proof = Object.freeze({})
  secretRequests.set(proof, { record, prompt, attachmentSignal, digest: digestArguments(body.arguments) })
  return proof
}

function secretRequestAllowed(proof, record, args, prompt, attachmentSignal) {
  const binding = secretRequests.get(proof)
  return binding?.record === record && binding.prompt === prompt && binding.attachmentSignal === attachmentSignal &&
    currentSecretRequest(record, prompt, attachmentSignal) && binding.digest === digestArguments(args)
}

const requestHistory = (record, name) => name === HISTORY_TOOL_NAME && record.restrictedRequest !== undefined

function historyRequestAllowed(record, name, callId, prompt) {
  if (!record.restrictedRequest(name, prompt)) return false
  if (!callId) return true
  // A verified operation can conflict even if the ACP call was never bound to a prompt.
  const claim = record.restrictedClaim(callId, name)
  return claim === 'unknown' || claim === 'live'
}

// Tools that only write files: a Session in DSH's read-only sandbox cannot run them, so they
// are not offered. Shell tools stay (read-only commands are legitimate; the sandbox denies the
// writes) and every other tool is DSH's own decision at execution time.
export const MUTATING_TOOLS = Object.freeze(new Set(['write', 'edit', 'apply_patch', 'str_replace_editor', 'office_convert', 'office_recalculate', 'office_render']))
// User-owned terminals are outside the Session's read-only filesystem boundary.
export const READ_ONLY_DENIED_TOOLS = new Set([...MUTATING_TOOLS, 'user_terminal_list', 'user_terminal_read'])
// Native-tools mode (`nativeTools`, #1564): the agent keeps its own built-in tools, so the
// bridge does not offer DSH's twin of any of them, nor the DSH subagent tools that would only
// talk to a registry the agent's own `Agent` tool never uses. What stays is what Claude Code
// has no tool for: the Bot team's tools, goals, workflow, working_directory and the rest.
// `web_search`, `web_fetch` and `exit_plan_mode` are conditional and not offered today; they
// are named so they stay out once they are.
export const NATIVE_TWIN_TOOLS = Object.freeze(new Set([
  'bash', 'job_output', 'job_list', 'job_kill',
  'read', 'write', 'edit', 'read_image', 'apply_patch', 'str_replace_editor', 'glob', 'grep',
  'skill', 'todo_write',
  'subagent', 'subagent_fork', 'list_agents', 'send_message', 'interrupt_agent', 'wait_agent', 'list_subagent_models',
  'web_search', 'web_fetch', 'exit_plan_mode',
]))

const textOf = (content) => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => (block?.type === 'text' ? block.text ?? '' : block?.type === 'resource' ? block.resource?.text ?? '' : '')).filter(Boolean).join('\n')
}

// Inline image blocks are base64 text already, and one large or undecodable picture would
// otherwise reach the agent's model whole: only the types every provider decodes, and at most
// 5 MiB decoded.
const INLINE_IMAGE_TYPES = Object.freeze(new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']))
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024

// The decoded byte count of base64 text, from its length: the payload is sized, never decoded,
// so checking a block does not cost its decode.
const base64Bytes = (data) => Math.floor((data.length * 3) / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)

// Why an inline image block cannot go to the agent as image content, or undefined when it can:
// its type is one the agent's model decodes and its payload is within the cap.
function inlineImageProblem(block) {
  if (!INLINE_IMAGE_TYPES.has(block.mimeType ?? block.mediaType)) return 'not a supported image type'
  if (base64Bytes(block.data) > MAX_INLINE_IMAGE_BYTES) return 'larger than 5 MiB'
  return undefined
}

// The MCP image content of one DSH image block, in the shape an ACP agent's model accepts:
// `{ type: 'image', data, mimeType }`. Inline data is already base64 and passes through as it is
// (never encoded twice) when it is a supported image type within the cap; a durable attachment
// (`attachment`, DSH's own image block) is read and encoded once. Undefined when the bytes cannot
// be recovered: unsupported or oversized inline data, no attachment store is mounted, or it
// refused the reference.
async function mcpImage(block, attachments) {
  const mimeType = block.mimeType ?? block.mediaType ?? block.attachment?.mediaType
  if (typeof block.data === 'string' && block.data !== '') {
    // ACP image content needs a media type the model decodes, and no block may push an
    // unbounded payload at it; an untyped, unsupported or oversized block is not guessed at.
    if (inlineImageProblem(block) !== undefined) return undefined
    return { type: 'image', data: block.data, mimeType }
  }
  if (block.attachment === undefined) return undefined
  try {
    const stored = await readStoredImage(attachments, block.attachment, readMsOf())
    const storedType = stored?.ref?.mediaType ?? mimeType
    if (stored === undefined || storedType === undefined) return undefined
    return { type: 'image', data: Buffer.from(stored.data).toString('base64'), mimeType: storedType }
  } catch {
    return undefined
  }
}

// The one-line text an image's place in the result becomes when its bytes cannot reach the
// model: the media type it named, then why.
function unavailableText(image) {
  if (nestedPlaceholder(image) !== undefined) return nestedPlaceholder(image)
  const type = image.mimeType ?? image.mediaType ?? refMediaType(image) ?? 'unknown media type'
  const reason = typeof image.data === 'string' && image.data !== ''
    ? inlineImageProblem(image)
    : 'the attachment could not be read'
  return `[image unavailable: ${type}; ${reason}]`
}

// A DSH tool result as MCP content: its text exactly as before (one joined, truncated block),
// then each image as MCP image content. An image whose bytes cannot be recovered becomes a text
// placeholder, so the agent sees that the result had one instead of only an empty line.
export async function contentOf(content, attachments) {
  const text = textOf(content)
  const clipped = text.length > OUTPUT_LIMIT ? `${text.slice(0, OUTPUT_LIMIT)}…` : text
  const images = bridgeImages(content)
  if (images.length === 0) return [{ type: 'text', text: clipped }]
  const blocks = text === '' ? [] : [{ type: 'text', text: clipped }]
  for (const image of images) {
    const mcp = await mcpImage(image, attachments)
    blocks.push(mcp ?? { type: 'text', text: unavailableText(image) })
  }
  return blocks
}

// The `error` of a tool/result row: a string name and, when there is one, a string code. A tool
// may hand back any object as its error; only these two fields enter the log.
function infoOf(info) {
  if (info === undefined || info === null) return undefined
  // Reading a field of somebody else's object can throw (a getter, a proxy): it is then an
  // error with no name and no code of its own.
  try {
    // Each field is read once: a getter may answer differently the next time.
    const { name, code } = info
    return {
      name: typeof name === 'string' && name !== '' ? name : 'Error',
      ...(typeof code === 'string' ? { code } : {}),
    }
  } catch {
    return { name: 'Error' }
  }
}

// What a thrown value says, as text, whatever it is (#855). A tool body is somebody else's
// code: it can throw a Symbol, an object with no prototype, or an object whose own fields
// throw when read, and building a sentence from one must never throw in turn: the call would
// be left with no result.
function thrownText(cause) {
  try {
    const message = cause?.message
    if (typeof message === 'string') return message
  } catch {}
  try {
    const text = String(cause)
    if (typeof text === 'string') return text
  } catch {}
  return 'a value that cannot be shown'
}

/** The agent's preset, as the preset registry records it; `standard` when no registry composes. */
export function presetOf(ctx, session) {
  try {
    return ctx?.get?.('agentPresets')?.presetForSession?.(session) ?? 'standard'
  } catch {
    return 'standard'
  }
}

/**
 * What the bridge offers this Session right now: its preset's visible tools, without the mirror
 * tool, and without output tools or user-terminal access when the Session is read-only. In
 * native-tools mode (`native`), without DSH's twins of the agent's own tools either.
 * @param {{ get?: (name: string) => any }} ctx
 * @param {any} agent the DSH Agent the Session runs
 * @param {{ native?: boolean, only?: Set<string>, skillOnly?: boolean }} [options]
 * @returns {Array<{ name: string, description: string, inputSchema: object }>}
 */
export function offeredTools(ctx, agent, { native = false, skillOnly = false, only = skillOnly ? new Set(['load_skill']) : undefined } = {}) {
  const tools = ctx?.get?.('tools')
  if (tools?.definitions === undefined || agent === undefined) return []
  const level = levelOf(ctx?.get?.('approval'), agent.session, ctx?.get?.('sandboxPolicy'), ctx?.get?.('permissionPresets'))
  return tools.definitions(agent)
    .filter((definition) => definition.name !== TOOL_NAME)
    .filter((definition) => only === undefined || only.has(definition.name))
    // A conditional tool (step admission via `when`) has no call outside a model step; DSH's
    // own tools here run outside the agent's loop, so only unconditionally executable ones are
    // offered.
    .filter((definition) => typeof tools.executable !== 'function' || tools.executable(definition.name, agent) !== undefined)
    .filter((definition) => level.sandbox !== 'read-only' || !READ_ONLY_DENIED_TOOLS.has(definition.name))
    .filter((definition) => native !== true || !NATIVE_TWIN_TOOLS.has(definition.name))
    .map((definition) => ({
      name: definition.name,
      description: typeof definition.description === 'string' ? definition.description : '',
      inputSchema: definition.parameters ?? { type: 'object', properties: {} },
    }))
}

/**
 * The Session's current provider route, for the source of a block written on its behalf. A
 * Session before its first request has none; the block only needs a producer-owned source kind.
 * @returns {{ provider?: string, model?: string }}
 */
export function routeOf(session) {
  try {
    const config = session?.requestHeader?.()?.config
    if (typeof config?.provider === 'string' && typeof config?.model === 'string') return { provider: config.provider, model: config.model }
  } catch {}
  return {}
}

/** A stable fingerprint of what the bridge would list: preset, level (Auto and Full included) and every tool's schema. */
export function signatureOf(ctx, agent, { native = false, only } = {}) {
  const level = levelOf(ctx?.get?.('approval'), agent?.session, ctx?.get?.('sandboxPolicy'), ctx?.get?.('permissionPresets'))
  return JSON.stringify({
    preset: presetOf(ctx, agent?.session),
    sandbox: level.sandbox ?? null,
    approval: level.policy ?? null,
    auto: level.auto === true,
    full: level.full === true,
    only: only === undefined ? null : [...only].sort(),
    tools: offeredTools(ctx, agent, { native, only }).map((tool) => [tool.name, tool.description, tool.inputSchema]),
  })
}

/**
 * The turn and step the Session is in, as the log last committed them, for a reader that needs
 * the position whether or not the step is still open. `Backchannel.call` requires an open step
 * (`openStepOf`) because a tool row outside one is not a loadable v4 shape.
 */
export function positionOf(ctx, session) {
  const turn = (() => {
    try {
      return ctx?.agents?.turnBoundaryOf?.(session)?.lastTurn ?? 0
    } catch {
      return 0
    }
  })()
  let step = 0
  const events = session?.snapshotEvents?.() ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type === 'turn/start') break
    if (event?.type === 'step/start' && typeof event.data?.step === 'number') {
      step = event.data.step
      break
    }
  }
  return { turn, step }
}

/**
 * The step a bridge call can record in, if one is still open. A row written after its step
 * closed does not load, and Auto review's snapshot reads the pending call from this step.
 * @returns {{ turn: number, step: number } | undefined}
 */
export function openStepOf(session) {
  const events = session?.snapshotEvents?.() ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type === 'turn/start' || event?.type === 'turn/end' || event?.type === 'step/end') return undefined
    if (event?.type === 'step/start' && typeof event.data?.step === 'number') {
      return { turn: event.data.turn, step: event.data.step }
    }
  }
  return undefined
}

/** Keep caller ids out of the mirror's namespace and within the Session's id shape. */
export function bridgeCallId(callId) {
  return typeof callId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(callId) && !callId.startsWith('acp_')
    ? callId
    : `bridge_${randomBytes(8).toString('hex')}`
}

// The turn waiting for another step, if its latest boundary ended a step rather than the turn.
function betweenStepTurn(session) {
  const events = session?.snapshotEvents?.() ?? []
  let ended = false
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type === 'turn/end') return undefined
    if (event?.type === 'turn/start') return ended ? event.data?.turn : undefined
    if (!ended && event?.type === 'step/start') return undefined
    if (event?.type === 'step/end') ended = true
  }
  return undefined
}

/** Whether the current turn ended a step and has not ended itself. */
export const betweenSteps = session => betweenStepTurn(session) !== undefined

/**
 * What Auto review needs before it can read a bridge call: an open step, the Session's route,
 * and exactly one complete schema for the call in the request header. Missing any of them is a
 * refusal, never a call that runs unreviewed.
 * @returns {{ step: { turn: number, step: number }, provider: string, model: string } | { error: { code: string, text: string } }}
 */
export function reviewRouteOf(session, name) {
  const step = openStepOf(session)
  if (step === undefined) return { error: { code: 'AUTO_REVIEW_NO_STEP', text: 'Auto review cannot see this call: the Session has no open step.' } }
  let header
  try {
    header = session?.requestHeader?.()
  } catch {
    header = undefined
  }
  const provider = header?.config?.provider
  const model = header?.config?.model
  if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
    return { error: { code: 'AUTO_REVIEW_NO_ROUTE', text: 'Auto review cannot see this call: the Session has no request route.' } }
  }
  const schemas = (Array.isArray(header.tools) ? header.tools : []).filter(tool => tool?.name === name)
  const schema = schemas[0]
  if (schemas.length !== 1 || typeof schema?.description !== 'string' || schema.parameters === null || typeof schema.parameters !== 'object' || Array.isArray(schema.parameters)) {
    return { error: { code: 'AUTO_REVIEW_NO_SCHEMA', text: `Auto review cannot see this call: the request header has no single complete schema for ${name}.` } }
  }
  return { step, provider, model }
}

/**
 * The marked assistant block that advertises one bridge call at its step, and the function that
 * takes it off the surface again. A bridge call is out-of-band: DSH's loop never writes the
 * assistant block that advertises a tool call, and the v4 Session loader requires one before
 * every tool/call row (#842). The block is replaced with an empty developer message, which
 * derives to no model message, so no later request or crossing sees the fake call (switch.js
 * also skips it). Throws when the block cannot be written. `openStepOf` is hoisted.
 * @returns {() => void} hide the block; a second call does nothing
 */
export function advertise(session, { turn, step }, route, { id, name, raw }, log) {
  let seq = session.append('assistant/message', {
    turn,
    step,
    stream: [],
    message: createAssistantMessage({
      content: [{ type: 'tool-call', id, name, arguments: raw }],
      source: { ...route, bridge: true, synthetic: SYNTHETIC_KIND },
    }),
  }, { surfaceOp: 'append' }).seq
  return () => {
    if (seq === undefined) return
    const shadowed = seq
    seq = undefined
    // The replacement is a step row: the loader refuses one stamped with a step that is no
    // longer the open one. The write guard hides the block before its step ends; one that
    // still missed that is left alone (`aside` in adapter.js skips it for a native provider).
    const open = openStepOf(session)
    if (open === undefined || open.turn !== turn || open.step !== step) {
      log('the synthetic bridge block was not removed: its step already ended')
      return
    }
    try {
      session.append('developer/message', {
        turn,
        step,
        message: createDeveloperMessage({ content: [], source: { kind: SYNTHETIC_KIND } }),
      }, { surfaceOp: { op: 'replace', startSeq: shadowed, endSeq: shadowed }, sourceEventSeqs: [shadowed] })
    } catch (cause) {
      log(`the synthetic bridge block was not removed: ${cause?.message ?? cause}`)
    }
  }
}

// DSH's own wording for a tool request that never reached a recorded start. The v4 loader
// accepts exactly this row (and no other) as the answer to an advertised call with no tool/call.
const NOT_STARTED_TEXT = 'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.'

/**
 * Close an advertised call whose tool/call row could not be written. The advertisement is in
 * the log for good (hiding it only takes it off the surface), and the loader refuses a step
 * that ends with an advertised call unanswered: `step/end leaves unresolved tool call` (#957,
 * a session whose log has no tool/call row for the id the error names). The one answer it
 * accepts for a call that never started is DSH's own not-started repair row, written here.
 */
function closeNotStarted(session, { turn, step }, id, log) {
  try {
    session.append('tool/result', {
      turn,
      step,
      message: {
        id: `interrupted-tool-result-${id}-${session.snapshotEvents?.().length ?? 0}`,
        role: 'tool',
        toolCallId: id,
        isError: true,
        source: { kind: 'tool', callId: id },
        content: [{ type: 'text', text: NOT_STARTED_TEXT }],
      },
      error: { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' },
    }, { surfaceOp: 'append' })
  } catch (cause) {
    log(`an advertised bridge call was not closed: ${cause?.message ?? cause}`)
  }
}

/**
 * The `acp_toolset_drift` record: a plugin record (replay-safe, outside DSH's released event
 * schemas) naming the structured call that should have been an MCP name. A reader that does not
 * know it retains and skips it.
 * @returns {boolean} whether the record landed
 */
export function recordDrift(session, data) {
  try {
    appendPluginRecord(session, 'plugin:acp-dsh/toolset-drift', data)
    return true
  } catch {
    return false
  }
}

/**
 * One back-channel for the plugin instance. Every ACP session gets its own credential; all of
 * them reach the same loopback server, which resolves the credential to its Session before it
 * reads anything else.
 */
function checkedSkillContent(ctx, record, name, requested, content, exemption) {
  if (name !== 'load_skill') return content
  const part = content.find(block => block?.automagikSkill?.kind === 'automagik-skill')
  if (!part || part.automagikSkill.use !== 'load' || part.automagikSkill.name !== requested) return []
  const current = ctx?.get?.('omniTeam')?.skillCalls?.load(record.sessionId, requested)
  return current?.automagikSkill.hash === part.automagikSkill.hash &&
    current.automagikSkill.botId === part.automagikSkill.botId && current.text === part.text &&
    (exemption === undefined || exemption.accepts(part)) ? [part] : []
}

function skillRequest(ctx, record, name, requested) {
  if (name !== 'load_skill') return
  const skills = ctx?.get?.('omniTeam')?.skillCalls
  if (typeof skills?.unavailable !== 'string') return
  // Capture the prompt's set now. A late result cannot close a native call in the next prompt.
  const refused = record.promptSkillRefusals?.()
  return {
    available: () => !refused?.has(requested) && skills.load(record.sessionId, requested) !== undefined,
    refuse: () => {
      if (typeof requested === 'string') refused?.add(requested)
      return { content: [{ type: 'text', text: skills.unavailable }], isError: true }
    },
  }
}

function skillLoadName(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return
  const keys = Object.keys(args)
  if (keys.length === 1 && keys[0] === 'name' && typeof args.name === 'string') return args.name
}

function reviewedSkillLoad(ctx, record, session, id, skill, name, args) {
  if (skill === undefined || name !== 'load_skill') return
  const requested = skillLoadName(args)
  if (requested === undefined) return
  const agent = record.agent
  const sameSession = () => session?.id === record.sessionId && record.session === session &&
    record.agent === agent && agent?.session === session
  try {
    if (!sameSession()) return
    const proof = ctx?.get?.('omniTeam')?.skillCalls?.reviewed?.(session.id, requested, agent, session)
    if (proof?.name !== requested || typeof proof.botId !== 'string' || typeof proof.hash !== 'string' ||
        typeof proof.text !== 'string' || typeof proof.definition?.execute !== 'function' ||
        typeof proof.current !== 'function' || !sameSession()) return
    const { definition } = proof
    let open = true
    let entered = false
    let refused = false
    const current = () => {
      try { return sameSession() && proof.current() === true && sameSession() }
      catch { return false }
    }
    const wrapped = { ...definition, execute(loadArgs, exec) {
      if (!open || entered || exec?.agent !== agent || exec.callId !== id || exec.name !== name ||
          exec.parent !== undefined || exec.signal?.aborted || skillLoadName(loadArgs) !== requested || !current()) {
        refused = true
        throw Object.assign(new Error('The skill changed before it loaded.'), { code: 'SKILL_PROOF_CHANGED' })
      }
      entered = true
      return definition.execute(loadArgs, exec)
    } }
    return {
      toolSet: {
        view: scope => open && scope === agent ? new Map([[name, wrapped]]) : new Map(),
        dispose: () => { open = false },
      },
      get refused() { return refused },
      accepts(part) {
        const { botId, hash } = part.automagikSkill
        return entered && !refused && botId === proof.botId && hash === proof.hash && part.text === proof.text && current()
      },
    }
  } catch {
    return undefined
  }
}

function skillActivityPosition(skills, session, position) {
  try { return skills?.bridgePosition?.(session, position) } catch { return undefined }
}

export class Backchannel {
  /**
   * @param {{ ctx: any, log?: (message: string) => void, reviewTimeoutMs?: number, stepWaitMs?: number,
   *   fileToolTimeoutMs?: number }} options
   */
  constructor({ ctx, log = () => {}, reviewTimeoutMs = REVIEW_TIMEOUT_MS, stepWaitMs = 30_000, fileToolTimeoutMs = FILE_TOOL_TIMEOUT_MS }) {
    this.ctx = ctx
    this.log = log
    this.reviewTimeoutMs = reviewTimeoutMs
    this.fileToolTimeoutMs = fileToolTimeoutMs
    this.stepWaitMs = stepWaitMs
    this.records = new Map()
    this.closed = false
    // A turn that ends stops the calls still in flight on it: nobody waits for them any more.
    // (The adapter does the same when the agent's prompt ends; this covers every other end.)
    if (typeof ctx?.on === 'function') {
      try {
        this.offTurnEnd = ctx.on('session/event', (session, event) => {
          if (event?.type !== 'turn/end') return
          for (const record of this.records.values()) if (record.agent?.session === session) this.cancel(record, 'the turn ended')
        })
      } catch {}
    }
  }

  async listen() {
    if (this.closed) throw new Error('the back-channel is closed')
    if (this.server !== undefined) return this
    this.listening ??= this.bind().finally(() => { this.listening = undefined })
    return this.listening
  }

  async bind() {
    const server = createServer((request, response) => {
      this.handle(request, response).catch((error) => {
        try {
          response.writeHead(500, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 'internal' }))
        } catch {}
        this.log(`bridge request failed: ${error?.message ?? error}`)
      })
    })
    const bound = await new Promise((resolve, reject) => {
      const failed = error => {
        server.off('listening', listening)
        server.off('error', failed)
        reject(error)
      }
      const listening = () => {
        server.off('error', failed)
        resolve(server.address())
      }
      server.once('error', failed)
      server.once('listening', listening)
      try { server.listen(0, '127.0.0.1') } catch (error) { failed(error) }
    })
    if (this.closed) {
      server.close()
      throw new Error('the back-channel is closed')
    }
    server.requestTimeout = 0
    server.headersTimeout = 60_000
    server.keepAliveTimeout = 60_000
    server.unref?.()
    this.port = bound.port
    this.url = `http://127.0.0.1:${bound.port}`
    this.server = server
    return this
  }

  /**
   * Mint a Session-bound credential. A respawned bridge process re-attaches with the same
   * value. The host revokes it on session end, agent exit, fork or probe end.
   * `native`: the agent keeps its own tools (native-tools mode), so this bridge offers and runs
   * only DSH's extras, never a twin of one of them (NATIVE_TWIN_TOOLS).
   * @param {{ sessionId: string, agent: any, name: string, promptRunning?: () => boolean,
   *   historyPrompt?: () => AbortSignal | undefined,
   *   restrictedCall?: (callId: string | undefined, name: string, prompt?: AbortSignal, claim?: { refused?: boolean }) => any,
   *   restrictedRequest?: (name: string, prompt?: AbortSignal) => boolean,
   *   restrictedSecretRequest?: (prompt?: AbortSignal) => boolean,
   *   restrictedClaim?: (callId: string, operation: string) => 'unknown' | 'retired' | 'conflict' | 'live',
   *   promptSkillRefusals?: () => Set<string> | undefined,
   *   native?: boolean, only?: Set<string>, skillRefusal?: boolean, skillOnly?: boolean, canList?: () => boolean,
   *   schemaBudget?: number, serverName?: string, onCall?: (call: { name: string, arguments: any, callId: string, signal: AbortSignal }) => Promise<any> | undefined,
   *   onToolsListed?: (tools: any[]) => void, onStreamsEmpty?: () => void }} options
   */
  mint({ sessionId, agent, name, promptRunning, historyPrompt, restrictedCall, restrictedRequest, restrictedClaim,
    promptSkillRefusals, native = false, only, skillRefusal = false, skillOnly = false, canList, restrictedSecretRequest,
    schemaBudget, serverName, onCall, onToolsListed, onStreamsEmpty }) {
    if (only === undefined && skillOnly) only = new Set(['load_skill'])
    const credential = randomBytes(32).toString('hex')
    const record = {
      id: randomUUID(),
      credential,
      sessionId,
      path: `/${encodeURIComponent(sessionId)}`,
      agent,
      session: agent?.session,
      name: name ?? 'agent',
      serverName,
      promptRunning,
      historyPrompt,
      restrictedCall,
      restrictedRequest,
      restrictedSecretRequest,
      restrictedClaim,
      restrictedCalls: restrictedCall === undefined ? undefined : new WeakSet(),
      historyCallIds: restrictedRequest === undefined ? undefined : new Set(),
      promptSkillRefusals,
      canList,
      schemaBudget: Number.isSafeInteger(schemaBudget) && schemaBudget > 0 ? schemaBudget : undefined,
      onCall,
      onToolsListed,
      onStreamsEmpty,
      native: native === true,
      only: only === undefined ? undefined : new Set(only),
      skillRefusal,
      get skillOnly() { return this.only?.size === 1 && this.only.has('load_skill') },
      generation: 0,
      signature: signatureOf(this.ctx, agent, { native: native === true, only }),
      announced: false,
      listed: false,
      closed: false,
      attachment: undefined,
      attachmentAbort: undefined,
      retired: new Set(),
      disconnected: false,
      waiters: new Set(),
      sseStreams: new Set(),
      inflightMcp: new Map(),
      approvalCalls: new Set(),
      approvalWaiters: new Set(),
      abort: new AbortController(),
      controllers: new Set(),
    }
    this.records.set(credential, record)
    // From here the bridge may write rows on this Session: none the reader refuses (#958).
    record.guard = guardSession(agent?.session, { log: this.log })
    return record
  }

  /**
   * The legacy URL one bridge posts to: its Session's own path.
   */
  urlFor(record) {
    return `${this.url}${record.path}`
  }

  /** The loopback Streamable HTTP SSE MCP URL (`/mcp`). */
  mcpUrlFor() {
    return `${this.url}/mcp`
  }

  /** Revoke one bridge's credential, close SSE streams, and wake whatever it left waiting. */
  revoke(record) {
    if (record === undefined || record.closed) return
    record.closed = true
    this.records.delete(record.credential)
    record.retired.clear()
    try {
      record.abort.abort()
    } catch {}
    for (const wake of record.waiters) wake()
    record.waiters.clear()
    // The write guard stays while a call of this bridge is still in flight: its step can end
    // before its body does, and the guard is what closes it then (`leave` releases it).
    if (record.controllers.size === 0) record.guard?.release()
    for (const ctrl of record.inflightMcp?.values() ?? []) {
      try { ctrl.abort(new Error('the session closed')) } catch {}
    }
    record.inflightMcp?.clear()
    for (const stream of Array.from(record.sseStreams ?? [])) stream.close()
    record.sseStreams?.clear()
  }

  retire(record, id) {
    // Bound the history of a respawn storm. Dropping an id would let its process attach again.
    if (record.retired.size === MAX_RETIRED) return this.revoke(record)
    record.retired.add(id)
  }

  detach(record) {
    const { attachment, attachmentAbort } = record
    if (attachment !== undefined) this.retire(record, attachment)
    record.attachment = undefined
    record.attachmentAbort = undefined
    record.disconnected = true
    record.listed = false
    attachmentAbort?.abort(new Error('the bridge process exited'))
    for (const stream of Array.from(record.sseStreams ?? [])) stream.close()
    record.sseStreams?.clear()
    this.wake(record)
  }

  attach(record, id) {
    if (record.attachment !== undefined) this.detach(record)
    if (record.closed) return
    record.attachment = id
    record.attachmentAbort = new AbortController()
    record.disconnected = false
    record.listed = false
    this.wake(record)
  }

  /**
   * Stop every call this bridge has in flight, and keep the bridge: the adapter calls it when
   * the agent's prompt ends, fails or is stopped, and the back-channel when the turn ends. An open
   * approval dialog is withdrawn and a running tool body gets its abort signal.
   */
  cancel(record, reason = 'the call was stopped') {
    if (record === undefined) return
    for (const controller of record.controllers) {
      try {
        controller.abort(new Error(reason))
      } catch {}
    }
    for (const ctrl of record.inflightMcp?.values() ?? []) {
      try {
        ctrl.abort(new Error(reason))
      } catch {}
    }
    record.inflightMcp?.clear()
  }

  /** Push `notifications/tools/list_changed` to open Streamable HTTP GET SSE streams. */
  notifyToolsChanged(record) {
    if (record === undefined || record.closed || !record.announced) return 0
    const payload = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`
    let notified = 0
    for (const stream of Array.from(record.sseStreams ?? [])) {
      try {
        stream.response.write(payload)
        notified += 1
      } catch {
        stream.close()
      }
    }
    return notified
  }

  /**
   * Recompute the offered set (a preset or level change may have landed since the last turn)
   * and, when it changed, let a waiting bridge announce it.
   * @returns {boolean} whether the list changed
   */
  refresh(record) {
    if (record === undefined || record.closed) return false
    const signature = signatureOf(this.ctx, record.agent, record)
    if (signature === record.signature) return false
    record.signature = signature
    record.generation++
    this.wake(record)
    this.notifyToolsChanged(record)
    return true
  }

  /**
   * The ACP session exists (`session/new` or `session/fork` answered): only now may the bridge
   * announce a changed list. The spike's ordering rule: a `list_changed` before that answer
   * produced no re-list.
   */
  announce(record) {
    if (record === undefined || record.closed) return
    record.announced = true
    this.wake(record)
    if (record.generation > 0) this.notifyToolsChanged(record)
  }

  wake(record) {
    for (const wake of record.waiters) wake()
    record.waiters.clear()
  }

  /** Read the JSON body, capped: the bridge speaks small JSON-RPC envelopes. */
  async body(request) {
    const chunks = []
    let size = 0
    for await (const chunk of request) {
      size += chunk.length
      if (size > MAX_BODY) throw new Error('body too large')
      chunks.push(chunk)
    }
    if (chunks.length === 0) return {}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }

  serveSseStream(record, response, attachmentId) {
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'mcp-session-id': record.id,
    })
    response.setTimeout?.(0)
    response.flushHeaders?.()
    let closed = false
    const stream = {
      response,
      close: () => {
        if (closed) return
        closed = true
        clearInterval(timer)
        record.sseStreams?.delete(stream)
        if ((record.sseStreams?.size ?? 0) === 0) {
          try { record.onStreamsEmpty?.() } catch {}
        }
        try { response.end() } catch {}
      },
    }
    const timer = setInterval(() => {
      try { response.write(': keepalive\n\n') } catch { stream.close() }
    }, KEEPALIVE_MS)
    timer.unref?.()
    response.on('close', () => {
      const peerClosed = !closed
      stream.close()
      if (peerClosed && attachmentId !== undefined && record.attachment === attachmentId && !record.closed && !record.disconnected) {
        this.detach(record)
      }
    })
    record.sseStreams?.add(stream)
  }

  /**
   * One entry in the Bot team's diagnostics log (diagnostics.jsonl, through `omniTeam`), and the
   * plugin log. Fields are fixed codes, a tool name, a path and counts: never arguments or content.
   */
  note(record, { text, code }) {
    try { this.log(text) } catch {}
    try {
      this.ctx?.get?.('omniTeam')?.noteFailure?.({
        level: 'warn', source: 'host', where: 'dsh bridge', code, text,
        ...(typeof record?.sessionId === 'string' ? { sessionId: record.sessionId } : {}),
      })
    } catch {}
  }

  /**
   * Run a bridged call, bounded when it is a file tool: past `fileToolTimeoutMs` the call is
   * aborted through `stop`, the diagnostics name the tool, the file and what it waited on, and
   * the agent gets an error that says the same. Any other tool keeps no deadline.
   * @param {any} record
   * @param {{ name: string, args: any, watch: { waitingOn: string }, stop: AbortController }} call
   * @param {Promise<any>} work
   */
  async bounded(record, { name, args, watch, stop }, work) {
    const limit = this.fileToolTimeoutMs
    if (!FILE_TOOLS.has(name) || !(limit > 0) || !Number.isFinite(limit)) return await work
    const expired = Symbol('expired')
    let timer
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(expired), limit)
      timer.unref?.()
    })
    let outcome
    try {
      outcome = await Promise.race([work, timeout])
    } finally {
      clearTimeout(timer)
    }
    if (outcome !== expired) return outcome
    const waitingOn = Object.hasOwn(WAITING_ON, watch.waitingOn) ? watch.waitingOn : 'run'
    work.catch(() => {})
    stop.abort(Object.assign(new Error(`${name} timed out`), { code: BRIDGE_TIMEOUT_CODE }))
    const file = fileOf(args)
    const seconds = Number((limit / 1000).toFixed(limit < 10_000 ? 1 : 0))
    const target = file === undefined ? name : `${name} on ${file}`
    this.note(record, {
      code: BRIDGE_TIMEOUT_CODE,
      text: `${target} had no answer after ${seconds} s; it was waiting on ${WAITING_ON[waitingOn]} (${waitingOn}). The bridge stopped waiting and told the agent.`,
    })
    const after = NOT_STARTED.has(waitingOn)
      ? 'It did not run. Retry it.'
      : `It may still finish: read ${file ?? 'the file'} again before you retry.`
    return {
      content: [{ type: 'text', text: `${target} timed out after ${seconds} s waiting on ${WAITING_ON[waitingOn]}. ${after}` }],
      isError: true,
      error: { name: 'BridgeTimeoutError', code: BRIDGE_TIMEOUT_CODE },
    }
  }

  /** The bridge child lost a request it could not read (bridge.js `reportUnreadable`). */
  noteUnreadable(record, params) {
    const tool = typeof params?.tool === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(params.tool) ? params.tool : undefined
    const file = fileOf({ file_path: params?.file })
    const bytes = Number.isSafeInteger(params?.bytes) && params.bytes >= 0 ? params.bytes : undefined
    const what = tool === undefined ? 'a request' : file === undefined ? `a call of ${tool}` : `a call of ${tool} on ${file}`
    this.note(record, {
      code: UNREADABLE_CODE,
      text: `The bridge could not read ${what}${bytes === undefined ? '' : ` (${bytes} bytes)`}: it was not one line of JSON. ${params?.answered === true ? 'The agent got an error for it.' : 'Its id was unreadable, so the agent may wait for it until its own timeout.'}`,
    })
  }

  async serveMcpCall(record, message, request, response, { attachmentId, historyPrompt } = {}) {
    const { id, params } = message
    const progressToken = params?._meta?.progressToken ?? `dsh_${id ?? randomUUID()}`
    const offered = offeredTools(this.ctx, record.agent, record)
    const send = value => {
      try {
        response.write(`event: message\ndata: ${JSON.stringify(value)}\n\n`)
      } catch {}
    }

    let targetName = typeof params?.name === 'string' ? params.name : ''
    let targetArgs = params?.arguments ?? {}

    if (record.schemaBudget !== undefined && (targetName === META_LIST_TOOLS || targetName === META_CALL_TOOL)) {
      const shadowed = offered.some(item => item?.name === targetName)
      if (!shadowed) {
        if (targetName === META_LIST_TOOLS) {
          const res = handleMetaListTools(offered, targetArgs, { schemaBudget: record.schemaBudget })
          response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': record.id })
          response.end(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: res.text }], isError: res.isError === true } }))
          return
        }
        const resolved = resolveMetaCallTool(offered, targetArgs)
        if (resolved.isError) {
          response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': record.id })
          response.end(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: resolved.text }], isError: true } }))
          return
        }
        targetName = resolved.name
        targetArgs = resolved.arguments
      }
    }

    const callId = bridgeCallId(params?._meta?.callId)

    if (record.only !== undefined && !record.only.has(targetName) && !(record.skillRefusal && targetName === 'load_skill')) {
      if (record.only.has(HISTORY_TOOL_NAME) && typeof params?._meta?.callId === 'string' && targetName !== '') {
        record.restrictedCall?.(params._meta.callId, targetName, historyPrompt, { refused: true })
      }
      response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': record.id })
      response.end(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Refused' }], isError: true } }))
      return
    }

    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'mcp-session-id': record.id,
    })
    request.socket?.setTimeout?.(0)
    response.setTimeout?.(0)
    response.flushHeaders?.()

    let progressTick = 0
    const keepalive = setInterval(() => {
      progressTick += 1
      send({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progressToken, progress: progressTick, message: 'waiting' },
      })
    }, KEEPALIVE_MS)
    keepalive.unref?.()

    const attachmentSignal = record.attachmentAbort?.signal
    const gone = new AbortController()
    const abortCall = () => {
      if (!response.writableFinished) gone.abort(new Error('the caller went away'))
    }
    response.once('close', abortCall)
    if (response.destroyed) abortCall()
    const inflightKey = id === undefined ? Symbol('mcp-call') : id
    record.inflightMcp?.set(inflightKey, gone)

    const authority = attachmentSignal === undefined ? record.abort.signal : AbortSignal.any([record.abort.signal, attachmentSignal])
    // A file tool past its bound stops through `timedOut`; `watch` says what it waits on.
    const timedOut = new AbortController()
    const watch = { waitingOn: 'run' }
    const combinedSignal = AbortSignal.any([authority, gone.signal, timedOut.signal])

    let result
    let confirmSkill
    let explicitCallId
    let secretRequest
    record.calls = (record.calls ?? 0) + 1
    try {
      const hasSecretCallId = targetName === 'use_secret' && params?._meta != null && Object.hasOwn(params._meta, 'callId')
      explicitCallId = typeof params?._meta?.callId === 'string' ? params._meta.callId : undefined
      const secretBody = {
        name: targetName,
        arguments: targetArgs,
        requestId: id,
        ...(hasSecretCallId ? { callId: params._meta.callId } : {}),
      }
      secretRequest = issueSecretRequest(record, secretBody, attachmentId, historyPrompt, attachmentSignal)

      // In-band SSE MCP suspension for ordinary bridged tools during an open adapter step.
      const skillBypass = targetName === 'load_skill' && this.ctx?.get?.('omniTeam')?.skillCalls !== undefined
      const isOffered = offered.some(item => item?.name === targetName)
      const inBand = !skillBypass && isOffered && record.only === undefined && typeof record.onCall === 'function'
      if (inBand) watch.waitingOn = 'turn'
      const work = inBand
        ? Promise.resolve(record.onCall({ name: targetName, arguments: targetArgs, callId, signal: combinedSignal, watch }))
        : this.call(record, {
          name: targetName,
          arguments: targetArgs,
          callId: explicitCallId,
          signal: AbortSignal.any([gone.signal, timedOut.signal]),
          attachmentSignal,
          historyRequest: { prompt: historyPrompt, secretRequest },
          onSkillDelivered: confirm => { confirmSkill = confirm },
          watch,
        })
      result = await this.bounded(record, { name: targetName, args: targetArgs, watch, stop: timedOut }, work)
    } catch (cause) {
      result = { content: [{ type: 'text', text: `Error: ${thrownText(cause)}` }], isError: true }
    } finally {
      clearInterval(keepalive)
      if (record.inflightMcp?.get(inflightKey) === gone) record.inflightMcp.delete(inflightKey)
      response.off?.('close', abortCall)
      record.calls -= 1
      if (record.calls === 0) record.drained?.()
    }
    this.diagnostics?.bridgeCall(record, result)

    if (response.destroyed || response.writableEnded) return
    if (gone.signal.aborted) {
      try { response.end() } catch {}
      return
    }
    // A call that lost its authority while running answers with a refusal.
    if (record.closed || attachmentSignal?.aborted || result?.revoked === true) {
      send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'unauthorized' } })
      response.end()
      return
    }
    if (record.only?.has(HISTORY_TOOL_NAME) &&
        !(requestHistory(record, targetName)
          ? !gone.signal.aborted && historyRequestAllowed(record, targetName, explicitCallId, historyPrompt)
          : targetName === 'use_secret' && explicitCallId === undefined
            ? !gone.signal.aborted && secretRequestAllowed(secretRequest, record, targetArgs, historyPrompt, attachmentSignal)
            : record.restrictedCall?.(explicitCallId, targetName, historyPrompt))) {
      result = historyCancelled()
    }
    if (confirmSkill !== undefined && result?.isError === false) {
      response.once('finish', () => {
        if (!response.writableFinished || response.destroyed || gone.signal.aborted || record.closed || attachmentSignal?.aborted) return
        const replay = typeof explicitCallId === 'undefined' && (typeof id === 'string' || Number.isFinite(id) || id === null)
          ? createHash('sha256').update(JSON.stringify([record.credential, attachmentId, id])).digest('hex') : undefined
        try { confirmSkill(replay) } catch {}
      })
    }
    const content = Array.isArray(result?.content) ? result.content : [{ type: 'text', text: '' }]
    const mcpResult = {
      content: content.length > 0 ? content : [{ type: 'text', text: '' }],
      isError: result?.isError === true,
    }
    send({ jsonrpc: '2.0', id, result: mcpResult })
    response.end()
  }

  async serveMcp(request, response) {
    const header = String(request.headers.authorization ?? '')
    const credential = header.startsWith('Bearer ') ? header.slice(7) : ''
    const record = this.records.get(credential)
    if (record === undefined || record.closed) {
      request.resume()
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } }))
      return
    }
    const attachmentId = request.headers['x-dsh-bridge-attachment']
    if (attachmentId !== undefined && (typeof attachmentId !== 'string' || !/^[0-9a-f]{32}$/.test(attachmentId))) {
      request.resume()
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid attachment' } }))
      return
    }
    if (attachmentId !== undefined && record.retired.has(attachmentId)) {
      request.resume()
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } }))
      return
    }
    if (request.method === 'GET') {
      if (attachmentId !== undefined && attachmentId !== record.attachment && record.attachment === undefined) {
        this.attach(record, attachmentId)
      }
      this.serveSseStream(record, response, attachmentId)
      return
    }
    if (request.method === 'DELETE') {
      for (const stream of Array.from(record.sseStreams ?? [])) stream.close()
      if (attachmentId !== undefined && attachmentId === record.attachment && !record.closed) {
        this.detach(record)
      }
      response.writeHead(204)
      response.end()
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405)
      response.end()
      return
    }
    const historyPrompt = record.historyPrompt?.()
    let body
    try {
      body = await this.body(request)
    } catch {
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }))
      return
    }
    if (record.closed || (attachmentId !== undefined && record.retired.has(attachmentId))) {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } }))
      return
    }
    const messages = Array.isArray(body) ? body : [body]
    for (const item of messages) {
      if (item?.method === 'notifications/cancelled' && item?.id === undefined) {
        record.inflightMcp?.get(item.params?.requestId)?.abort(new Error('notifications/cancelled'))
      }
      if (item?.method === 'notifications/dsh/unreadable' && item?.id === undefined) this.noteUnreadable(record, item.params)
    }
    const calls = messages.filter(item => item?.method !== undefined && item?.id !== undefined)
    if (calls.length === 0) {
      response.writeHead(202, { 'mcp-session-id': record.id })
      response.end()
      return
    }
    const toolsCall = calls.find(item => item.method === 'tools/call')
    if (toolsCall !== undefined) {
      if (attachmentId !== undefined && attachmentId !== record.attachment) {
        if (record.attachment !== undefined) {
          response.writeHead(401, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } }))
          return
        }
        this.attach(record, attachmentId)
      }
      await this.serveMcpCall(record, toolsCall, request, response, { attachmentId, historyPrompt })
      return
    }

    const replies = []
    for (const item of calls) {
      if (item.method === 'initialize') {
        if (attachmentId !== undefined && attachmentId !== record.attachment) {
          this.attach(record, attachmentId)
          if (record.closed) {
            response.writeHead(401, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } }))
            return
          }
        }
        replies.push({
          jsonrpc: '2.0',
          id: item.id,
          result: {
            protocolVersion: typeof item.params?.protocolVersion === 'string' ? item.params.protocolVersion : '2025-06-18',
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: record.serverName ?? 'dsh', version: '1' },
          },
        })
      } else if (item.method === 'ping') {
        replies.push({ jsonrpc: '2.0', id: item.id, result: {} })
      } else if (item.method === 'tools/list') {
        if (attachmentId !== undefined && attachmentId !== record.attachment) {
          this.attach(record, attachmentId)
          if (record.closed) {
            response.writeHead(401, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } }))
            return
          }
        }
        if (record.canList?.() === false) {
          replies.push({ jsonrpc: '2.0', id: item.id, result: { tools: [] } })
        } else {
          this.refresh(record)
          record.listed = true
          const rawTools = offeredTools(this.ctx, record.agent, record)
          const { tools } = packMcpTools(rawTools, {
            schemaBudget: record.schemaBudget,
            flattenSchemas: record.schemaBudget !== undefined,
          })
          try { record.onToolsListed?.(rawTools) } catch {}
          replies.push({ jsonrpc: '2.0', id: item.id, result: { tools } })
        }
      } else {
        replies.push({ jsonrpc: '2.0', id: item.id, error: { code: -32601, message: `method not found: ${item.method}` } })
      }
    }
    response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': record.id })
    response.end(JSON.stringify(Array.isArray(body) ? replies : replies[0]))
  }

  async handle(request, response) {
    const reply = (status, value, onFinished) => {
      if (response.writableEnded || response.destroyed) return
      const body = JSON.stringify(value)
      response.writeHead(status, { 'content-type': 'application/json' })
      if (onFinished !== undefined) response.once('finish', onFinished)
      response.end(body)
    }
    // Transport-level DNS-rebinding & cross-origin guard runs BEFORE Bearer auth.
    const path = (() => {
      try {
        return new URL(request.url, 'http://127.0.0.1').pathname
      } catch {
        return ''
      }
    })()
    const hostHeader = request.headers?.host
    const originHeader = request.headers?.origin
    const requireHost = request.socket != null || hostHeader !== undefined || path === '/mcp'
    if ((requireHost && !isLoopbackHostHeader(hostHeader, this.port)) || !isLoopbackOrigin(originHeader)) {
      request.resume?.()
      return reply(403, { jsonrpc: '2.0', id: null, error: { code: -32003, message: 'forbidden' } })
    }
    if (path === '/mcp') {
      return this.serveMcp(request, response)
    }
    if (request.method !== 'POST') return reply(405, { error: 'method' })
    const header = String(request.headers.authorization ?? '')
    const credential = header.startsWith('Bearer ') ? header.slice(7) : ''
    const record = this.records.get(credential)
    // A missing, another Session's, or a revoked credential is refused before the body is read:
    // the path names the Session, and this credential must be that Session's.
    if (record === undefined || record.closed || record.path !== path) {
      request.resume()
      return reply(401, { error: 'refused' })
    }
    const id = request.headers['x-dsh-bridge-attachment']
    if (id !== undefined && (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id))) {
      request.resume()
      return reply(400, { error: 'attachment' })
    }
    if (record.retired.has(id)) {
      request.resume()
      return reply(401, { error: 'refused' })
    }
    const historyPrompt = record.historyPrompt?.()
    let body
    try {
      body = await this.body(request)
    } catch {}
    if (record.closed || record.retired.has(id)) return reply(401, { error: 'refused' })
    if (body === undefined) return reply(400, { error: 'body' })
    const op = body?.op
    // Headerless clients act for the current attachment. Only a process naming itself in a
    // handshake can take over, so a late call or poll cannot replace the one that listed.
    if (op === 'bye') {
      if (id === undefined || id === record.attachment) this.detach(record)
      else {
        this.retire(record, id)
        if (record.attachment === undefined) this.detach(record)
      }
      return reply(200, { ok: true })
    }
    if (id !== undefined && id !== record.attachment) {
      if (op !== 'hello' && op !== 'list') return reply(401, { error: 'refused' })
      this.attach(record, id)
      if (record.closed) return reply(401, { error: 'refused' })
    }
    if (op === 'hello') {
      this.refresh(record)
      return reply(200, { generation: record.generation })
    }
    if (op === 'list') {
      // A replacement can list before the ACP answer. Let that request finish with an empty
      // list; readiness then retires the refused bridge without releasing its announcement.
      if (record.canList?.() === false) return reply(200, { tools: [], generation: record.generation })
      this.refresh(record)
      record.listed = true
      return reply(200, { tools: offeredTools(this.ctx, record.agent, record), generation: record.generation })
    }
    if (op === 'call') {
      const callId = typeof body.callId === 'string' ? body.callId : undefined
      if (record.only !== undefined && !record.only.has(body.name) && !(record.skillRefusal && body.name === 'load_skill')) {
        if (record.only.has(HISTORY_TOOL_NAME) && callId && typeof body.name === 'string' && body.name !== '') {
          record.restrictedCall?.(callId, body.name, historyPrompt, { refused: true })
        }
        return reply(403, { error: 'refused', isError: true })
      }
      const attachment = record.attachment
      const attachmentSignal = record.attachmentAbort?.signal
      const secretRequest = issueSecretRequest(record, body, id, historyPrompt, attachmentSignal)
      // The bridge puts no deadline on a call (a long wait, a slow command and an open approval
      // dialog are all legitimate), so the caller going away is what ends one: an MCP
      // `notifications/cancelled` or a dead bridge closes this request before its answer.
      const gone = new AbortController()
      response.once('close', () => {
        if (!response.writableFinished) gone.abort(new Error('the caller went away'))
      })
      if (response.destroyed) gone.abort(new Error('the caller went away'))
      // Counted while it runs, its rows included: who ends this bridge with a call under way
      // (the adapter's endSession) keeps the Session's write guard until the last one is back.
      record.calls = (record.calls ?? 0) + 1
      let result
      let confirmSkill
      try {
        const name = typeof body.name === 'string' ? body.name : ''
        const timedOut = new AbortController()
        const watch = { waitingOn: 'run' }
        result = await this.bounded(record, { name, args: body.arguments, watch, stop: timedOut }, this.call(record, {
          name,
          arguments: body.arguments ?? {},
          callId,
          signal: AbortSignal.any([gone.signal, timedOut.signal]),
          attachmentSignal,
          historyRequest: { prompt: historyPrompt, secretRequest },
          onSkillDelivered: confirm => { confirmSkill = confirm },
          watch,
        }))
      } finally {
        record.calls -= 1
        if (record.calls === 0) record.drained?.()
      }
      this.diagnostics?.bridgeCall(record, result)
      // A call that lost its authority while running answers with a refusal.
      if (record.closed || attachmentSignal?.aborted || result?.revoked === true) return reply(401, { error: 'refused' })
      if (record.only?.has(HISTORY_TOOL_NAME) &&
          !(requestHistory(record, body.name)
            ? !gone.signal.aborted && historyRequestAllowed(record, body.name, callId, historyPrompt)
            : body.name === 'use_secret' && callId === undefined
              ? !gone.signal.aborted && secretRequestAllowed(secretRequest, record, body.arguments, historyPrompt, attachmentSignal)
              : record.restrictedCall?.(callId, body.name, historyPrompt))) {
        return reply(200, historyCancelled())
      }
      if (confirmSkill === undefined || result?.isError !== false) return reply(200, result)
      return reply(200, result, () => {
        if (!response.writableFinished || response.destroyed || gone.signal.aborted || record.closed || attachmentSignal?.aborted) return
        // The request ID is for activity replay only. The execution, approval and mirror
        // still use the call ID. Scope request IDs to the authenticated bridge attachment.
        const requestId = body.requestId
        const replay = callId === undefined && (typeof requestId === 'string' || Number.isFinite(requestId) || requestId === null)
          ? createHash('sha256').update(JSON.stringify([credential, attachment, requestId])).digest('hex') : undefined
        try { confirmSkill(replay) } catch { /* Activity cannot change the bridge answer. */ }
      })
    }
    if (op === 'wait') {
      const since = Number.isFinite(body.generation) ? body.generation : record.generation
      const timeout = Number.isFinite(body.timeoutMs) ? Math.min(Math.max(body.timeoutMs, 0), WAIT_MS) : WAIT_MS
      const attachment = record.attachment
      const ready = () => record.closed || record.disconnected || record.attachment !== attachment
        || (record.announced && record.generation > since)
      const deadline = Date.now() + timeout
      // A generation bump before `session/new` answered wakes this poll too; it must park again,
      // not answer, or the bridge would announce before the agent can re-list (the spike's rule).
      while (!ready()) {
        const left = deadline - Date.now()
        if (left <= 0) break
        await new Promise((resolve) => {
          const finish = () => {
            clearTimeout(timer)
            record.waiters.delete(finish)
            resolve()
          }
          const timer = setTimeout(finish, left)
          timer.unref?.()
          record.waiters.add(finish)
        })
      }
      // A parked poll that times out while the list is still unannounceable answers with what
      // the bridge already knew, so the change is announced only after `session/new`.
      const answerable = record.closed || record.announced
      return reply(200, { generation: answerable ? record.generation : since, ...(record.closed ? { closed: true } : {}) })
    }
    return reply(400, { error: 'op' })
  }

  /** Park a call between steps without writing anything on the ended step. */
  waitForStep(record, turn, signals) {
    const session = record.agent.session
    return new Promise(resolve => {
      let timer
      let poll
      let off
      let done = false
      const finish = outcome => {
        if (done) return
        done = true
        clearTimeout(timer)
        clearInterval(poll)
        off?.()
        for (const signal of signals) signal.removeEventListener('abort', abort)
        resolve(outcome)
      }
      const abort = () => finish('cancelled')
      const check = (events = []) => {
        // A batch may end this turn and open another before listeners run.
        if (events.some(event => event.type === 'turn/end' && event.data?.turn === turn)) return finish('ended')
        const open = openStepOf(session)
        if (open !== undefined) return finish(open.turn === turn ? 'ready' : 'ended')
        if (betweenStepTurn(session) !== turn) finish('ended')
      }
      timer = setTimeout(() => {
        // A step that opened without a notice to this waiter still counts.
        check()
        finish('timeout')
      }, this.stepWaitMs)
      timer.unref?.()
      off = record.guard?.subscribe?.(check)
      if (off === undefined) {
        poll = setInterval(check, 25)
        poll.unref?.()
      }
      for (const signal of signals) signal.addEventListener('abort', abort, { once: true })
      if (signals.some(signal => signal.aborted)) abort()
      else check()
    })
  }

  /** Keep the mirror in its step until that step's approval calls have written their results. */
  async awaitApprovals(sessionId, position, signal) {
    try {
      if (position !== undefined) await this.waitForApprovalCalls(sessionId, position, signal)
    } catch {}
  }

  /** No deadline: an unanswered approval may keep its step open for as long as it needs. */
  waitForApprovalCalls(sessionId, { turn, step }, signal) {
    return new Promise(resolve => {
      let poll
      let done = false
      const subscriptions = new Map()
      const unsubscribe = record => {
        try { subscriptions.get(record)?.() } catch {}
        record.approvalWaiters.delete(check)
        record.abort.signal.removeEventListener('abort', check)
        subscriptions.delete(record)
      }
      const finish = () => {
        if (done) return
        done = true
        clearInterval(poll)
        for (const record of subscriptions.keys()) unsubscribe(record)
        signal?.removeEventListener('abort', finish)
        resolve()
      }
      const check = () => {
        if (done) return
        try {
          const records = [...this.records.values()].filter(record =>
            record.sessionId === sessionId && !record.closed)
          for (const record of subscriptions.keys()) {
            if (!records.includes(record)) unsubscribe(record)
          }
          let pending = false
          for (const record of records) {
            if (!subscriptions.has(record)) {
              subscriptions.set(record, undefined)
              record.approvalWaiters.add(check)
              record.abort.signal.addEventListener('abort', check, { once: true })
              subscriptions.set(record, record.guard?.subscribe?.(() => check()))
            }
            const open = openStepOf(record.agent?.session)
            if (open?.turn !== turn || open?.step !== step) return finish()
            pending ||= record.promptRunning?.() === true && [...record.approvalCalls].some(call =>
              call.turn === turn && call.step === step && !call.stopped.aborted)
          }
          if (!pending || signal?.aborted) finish()
        } catch { finish() }
      }
      try {
        // The prompt can end or another record can be minted without a Session write.
        poll = setInterval(check, 25)
        poll.unref?.()
        signal?.addEventListener('abort', finish, { once: true })
        check()
      } catch { finish() }
    })
  }

  /**
   * Run one DSH tool call for the bridge: it must be offered, DSH must approve it, and only
   * then does it run. Rows land on the Session as DSH's own tool rows do, so the chat shows the
   * call and its result; the bridge's call is the single record for it.
   * @param {any} record
   * @param {{ name: string, arguments: any, callId?: string, signal?: AbortSignal, attachmentSignal?: AbortSignal,
   *   historyRequest?: { prompt?: AbortSignal, secretRequest?: object }, onSkillDelivered?: Function,
   *   watch?: { waitingOn?: string } }} call `watch.waitingOn` follows what the call waits on (WAITING_ON)
   */
  async call(record, { name, arguments: args, callId, signal: callerGone,
    attachmentSignal = record.attachmentAbort?.signal, historyRequest = { prompt: record.historyPrompt?.() }, onSkillDelivered,
    watch = {} }) {
    const error = (text) => ({ content: name === 'load_skill' ? [] : [{ type: 'text', text }], isError: true })
    const offeredByRecord = record.only === undefined || record.only.has(name)
    if (!offeredByRecord && !(record.skillRefusal && name === 'load_skill')) return error('Unknown tool')
    const unavailable = (code, text) => ({ ...error(text), error: { name: 'AutoReviewUnavailableError', code } })
    const recordFailed = (text, code = 'BRIDGE_RECORD_FAILED') => ({ ...error(text), error: { name: 'BridgeRecordError', code } })
    // Stop and a closed caller end individual calls. Detachment and revocation take away
    // their authority, including calls still waiting for a step or an approval.
    const authority = attachmentSignal === undefined ? record.abort.signal : AbortSignal.any([record.abort.signal, attachmentSignal])
    const ended = () => record.closed || authority.aborted
    if (ended()) return { revoked: true }
    const skill = skillRequest(this.ctx, record, name, args?.name)
    if (!offeredByRecord) return skill?.refuse() ?? error('Unknown tool')
    const session = record.agent?.session
    const restricted = record.only?.has(HISTORY_TOOL_NAME) === true
    const restrictedHistory = restricted && name === HISTORY_TOOL_NAME
    const prompt = restricted ? historyRequest.prompt : undefined
    const requestScoped = restrictedHistory && requestHistory(record, name)
    const secretScoped = restricted && name === 'use_secret' && callId === undefined
    let binding = typeof callId === 'string' && callId !== '' && prompt !== undefined
      ? record.restrictedCall?.(callId, name, prompt) : undefined
    if (restricted && !requestScoped && !secretScoped && binding === undefined && typeof callId === 'string' && callId !== '' && prompt !== undefined && !prompt.aborted && !ended()) {
      for (const waitMs of [5, 15, 30]) {
        await new Promise(resolve => setTimeout(resolve, waitMs))
        if (ended() || prompt.aborted || callerGone?.aborted) break
        binding = record.restrictedCall?.(callId, name, prompt)
        if (binding !== undefined) break
      }
    }
    const claim = binding?.skillAbort?.signal
    const restrictedAllowed = () => !restricted || (
      prompt !== undefined && !prompt.aborted && !claim?.aborted && !callerGone?.aborted && !ended() &&
      session?.id === record.sessionId && session === record.session && record.agent.session === session &&
      (requestScoped ? historyRequestAllowed(record, name, callId, prompt)
        : secretScoped
          ? secretRequestAllowed(historyRequest.secretRequest, record, args, prompt, attachmentSignal)
          : binding !== undefined && binding === record.restrictedCall(callId, name, prompt))
    )
    if (!restrictedAllowed()) return historyCancelled()
    if (restricted) {
      // An Antigravity history decision covers this bridge request. Other restricted calls
      // spend their verified ACP binding once, including across attachment changes.
      const grant = requestScoped ? historyRequest : secretScoped ? historyRequest.secretRequest : binding
      if (record.restrictedCalls.has(grant)) return historyCancelled()
      record.restrictedCalls.add(grant)
    }
    const tools = this.ctx?.get?.('tools')
    if (session === undefined || tools?.execute === undefined) return error(`DSH tools are not available to ${record.name}.`)
    let waited
    const waitingTurn = betweenStepTurn(session)
    const hasStep = openStepOf(session) !== undefined
    if (!hasStep && waitingTurn !== undefined && record.promptRunning?.() === true) {
      const waiting = new AbortController()
      record.controllers.add(waiting)
      try {
        watch.waitingOn = 'step'
        waited = await this.waitForStep(record, waitingTurn, [authority, waiting.signal, callerGone, prompt, claim].filter(Boolean))
        watch.waitingOn = 'run'
        if (ended()) return { revoked: true }
        if (!restrictedAllowed()) return historyCancelled()
        // Stop can arrive after the step wakes us but before this continuation runs.
        if (waiting.signal.aborted || callerGone?.aborted) {
          if (openStepOf(session)?.turn === waitingTurn || betweenStepTurn(session) === waitingTurn) {
            return { ...error(`${name} was stopped before it started.`), error: { name: 'BridgeCancelledError', code: 'BRIDGE_CANCELLED' } }
          }
          waited = 'ended'
        }
        if (waited === 'ready' && record.promptRunning?.() !== true) waited = 'ended'
      } finally {
        record.controllers.delete(waiting)
        if (record.closed && record.controllers.size === 0) record.guard?.release()
      }
    }
    const offered = offeredTools(this.ctx, record.agent, record)
    if (!offered.some((tool) => tool.name === name)) return error(`Tool "${name}" is not offered to this Session.`)
    if (skill && !skill.available()) return skill.refuse()
    const raw = JSON.stringify(args ?? {})
    // A native background task or subagent finishing after its turn ends wakes Claude Code on its
    // own: there is no DSH step open and no DSH turn to wait for. Manual and Full run the extra
    // without a card (no loadable row exists outside a step); Auto refuses, because Auto review
    // reads a call from its step. A plain refusal here would be a silent dead end for the agent.
    if (openStepOf(session) === undefined && !betweenSteps(session) && record.promptRunning?.() !== true) {
      return await this.selfOpenedCall(record, { name, args, raw, callId, signal: callerGone, authority, ended, skill, onSkillDelivered })
    }
    const approval = this.ctx?.get?.('approval')
    const level = levelOf(approval, session, this.ctx?.get?.('sandboxPolicy'), this.ctx?.get?.('permissionPresets'))
    // Every level advertises the call (`advertise`, #842) with the same turn/step, id, name and
    // raw arguments the tool/call row carries; Auto review reads the same block. A call with no
    // open step cannot be recorded in a loadable shape: refuse it.
    let review
    if (waited !== undefined && (waited !== 'ready' || openStepOf(session)?.turn !== waitingTurn)) {
      return level.auto
        ? unavailable('AUTO_REVIEW_NO_STEP', 'Auto review cannot see this call: the Session has no open step.')
        : recordFailed('The bridge cannot record this call: the Session has no open step.', 'BRIDGE_NO_STEP')
    }
    if (level.auto) {
      review = reviewRouteOf(session, name)
      if (review.error !== undefined) return unavailable(review.error.code, review.error.text)
    }
    const position = review?.step ?? openStepOf(session)
    if (position === undefined) {
      return review === undefined
        ? recordFailed('The bridge cannot record this call: the Session has no open step.', 'BRIDGE_NO_STEP')
        : unavailable('AUTO_REVIEW_NO_STEP', 'Auto review cannot see this call: the Session has no open step.')
    }
    const historyIds = requestScoped ? record.historyCallIds : undefined
    // Concurrent requests may quote the same ACP id. Each needs its own open Session row.
    const id = bridgeCallId(historyIds?.has(callId) ? undefined : callId)
    if (callId !== undefined && id !== callId) {
      let caller
      try { caller = JSON.stringify(callId) } catch { caller = thrownText(callId) }
      // The caller's id is the agent's text, of any size: the line keeps only its start.
      if (typeof caller === 'string' && caller.length > 160) caller = `${caller.slice(0, 160)}…`
      this.log(`bridge call id ${caller} replaced by ${id}`)
    }
    const { turn, step } = position
    const skills = skill && this.ctx?.get?.('omniTeam')?.skillCalls
    const skillPosition = skillActivityPosition(skills, session, position)
    const route = review === undefined
      ? routeOf(session)
      : { provider: review.provider, model: review.model }
    // From here the call has rows, and its step may end before it does (#957): the write guard
    // (#958) then closes it before the step/end row.
    // This call's own controller: `cancel` (Stop, the turn's end) and its caller going away
    // abort it; the authority signal also aborts it when the attachment or record ends.
    const own = new AbortController()
    const onGone = () => own.abort(callerGone.reason)
    if (callerGone?.aborted) onGone()
    else callerGone?.addEventListener('abort', onGone, { once: true })
    record.controllers.add(own)
    historyIds?.add(id)
    const stopped = AbortSignal.any([authority, own.signal, prompt, claim].filter(Boolean))
    const cancelled = () => settle(restricted ? [] : [{ type: 'text', text: `${name} was stopped before it finished.` }], true, CANCELLED_INFO)
    const leave = () => {
      historyIds?.delete(id)
      record.controllers.delete(own)
      callerGone?.removeEventListener('abort', onGone)
      if (record.closed && record.controllers.size === 0) record.guard?.release()
    }
    // The synthetic block is for the advertisement (and the review on Auto) only.
    let hideSynthetic
    let callSeq
    try {
      try {
        hideSynthetic = advertise(session, { turn, step }, route, { id, name, raw }, this.log)
      } catch (cause) {
        return review === undefined
          ? recordFailed(`The bridge could not advertise ${name}: ${cause?.message ?? cause}`)
          : unavailable('AUTO_REVIEW_FAILED', `Auto review could not see this call: ${cause?.message ?? cause}`)
      }
      try {
        callSeq = session.append('tool/call', { turn, step, callId: id, name, arguments: raw }).seq
      } catch (cause) {
        // A call without its row cannot be reviewed or shown: answer the advertisement (it stays
        // in the log), take it off the surface and refuse.
        closeNotStarted(session, { turn, step }, id, this.log)
        hideSynthetic()
        return review === undefined
          ? recordFailed(`The bridge could not record ${name}: ${cause?.message ?? cause}`)
          : unavailable('AUTO_REVIEW_FAILED', `Auto review could not record this call: ${cause?.message ?? cause}`)
      }
    } finally {
      if (callSeq === undefined) leave()
    }
    let controller
    const approvalCall = { turn, step, stopped }
    const releaseApproval = () => {
      if (!record.approvalCalls.delete(approvalCall)) return
      stopped.removeEventListener('abort', releaseApproval)
      controller?.signal.removeEventListener('abort', releaseApproval)
      for (const wake of record.approvalWaiters) wake()
    }
    if (!level.full) {
      record.approvalCalls.add(approvalCall)
      stopped.addEventListener('abort', releaseApproval, { once: true })
    }
    let answered = false
    let skillExemption
    const settle = async (resultContent, isError, rawInfo) => {
      let content = checkedSkillContent(this.ctx, record, name, args?.name, resultContent, skillExemption)
      let historyContent
      if (restricted) {
        if (restrictedHistory && restrictedAllowed() && !stopped.aborted) {
          historyContent = await contentOf(content, this.ctx?.get?.('attachments'))
        }
        if (!restrictedAllowed() || stopped.aborted) {
          content = []
          historyContent = []
          isError = true
          if (!ended() && rawInfo !== APPROVAL_ABORT_INFO) rawInfo = CANCELLED_INFO
        }
      }
      const terminal = skill && content.length === 0 && (!isError || (rawInfo === undefined && !skill.available())) &&
          (!restricted || (restrictedAllowed() && !stopped.aborted))
        ? skill.refuse() : undefined
      if (terminal) isError = true
      // The row is plain JSON with string fields: a tool's own error object is not trusted to be.
      const info = infoOf(rawInfo)
      // A result is written only into its call's own step, while that step is open. Once the
      // step has ended the write guard has closed the call (superseded, or cancelled at a turn's
      // end), so its row is answered and nothing may carry the ended step's stamp. The agent
      // still gets the real answer below.
      // The write guard drops and reports such a row itself; a Session it could not guard is
      // checked here.
      const open = openStepOf(session)
      if (record.guard === undefined && (open === undefined || open.turn !== turn || open.step !== step)) {
        this.log(`the late result of ${name} (${id}) was not recorded: its step already ended`)
      } else {
        const write = (rowContent, rowError, rowInfo) => session.append('tool/result', {
          turn,
          step,
          message: createToolResultMessage({ callId: id, content: rowContent, isError: rowError }),
          ...(rowInfo === undefined ? {} : { error: rowInfo }),
        }, { surfaceOp: 'append', sourceEventSeqs: [callSeq] })
        try {
          const saved = write(content, isError, info)
          answered = true
          if (name === 'load_skill' && !isError && content.length > 0) {
            this.ctx?.get?.('omniTeam')?.skillCalls?.admit({
              sessionId: record.sessionId, messages: [saved.data.message],
            }, session, { activity: false })
          }
        } catch (cause) {
          // A result the log refuses must not leave the call open: record a minimal row that
          // is always valid. (The write guard already replaces data that is not plain JSON;
          // this covers a Session it does not guard and any other refusal.) What refused it
          // may be anything a tool's result can throw when read, so nothing here depends on it.
          try { this.log(`bridge result row failed: ${thrownText(cause)}`) } catch {}
          try {
            write(error(`The result of ${name} could not be recorded.`).content, true, { name: 'BridgeRecordError', code: 'BRIDGE_RESULT_UNRECORDABLE' })
            answered = true
          } catch (again) {
            // The write guard closes the call before its step ends.
            try { this.log(`bridge fallback result row failed: ${thrownText(again)}`) } catch {}
          }
        }
      }
      // The terminal sentence is an MCP result only. The durable row carries
      // an empty error, so a later replay never turns it into an instruction.
      if (skills && !isError && content.length > 0) {
        onSkillDelivered?.(replay => skills.bridgeActivity?.(session, skillPosition, id, content[0], replay))
      }
      return terminal ?? {
        content: restrictedHistory ? historyContent : name === 'load_skill' ? content.map(({ text }) => ({ type: 'text', text }))
          : await contentOf(content, this.ctx?.get?.('attachments')),
        isError,
        ...(info === undefined ? {} : { error: info }),
      }
    }
    const revoked = async () => {
      await settle([{ type: 'text', text: `The bridge was revoked before ${name} ran.` }], true, { name: 'BridgeRevokedError', code: 'BRIDGE_REVOKED' })
      return { revoked: true }
    }
    let unwatch
    let unwatchBridgeApproval
    let unwatchPre
    let unwatchPrepare
    let unwatchPost
    let toolSet
    let timer
    let timedOut = false
    let levelChanged = false
    let bridgeApproved = false
    let enteredAuto = false
    const effectiveAuto = () => this.ctx?.get?.('permissionPresets')?.current?.(session) === 'auto'
    const bridgeApprovalRefusal = () => {
      if (bridgeApproved && (enteredAuto || effectiveAuto())) {
        return approvalDenial('The Session switched to DSH Auto after the bridge requested approval.', 'APPROVAL_PRESET_CHANGED')
      }
    }
    const requireCurrentBridgeApproval = () => {
      const refusal = bridgeApprovalRefusal()
      if (refusal !== undefined) throw new ApprovalError(refusal.reason, refusal.info.code)
    }
    let approvalAbortedBeforeDispatch = false
    try {
      if (skill && !skill.available()) return await settle([], false)
      // At asking levels, only a proved skill load skips the bridge's own request.
      // In Auto, pre-execute still runs the same reviewer as on native.
      if (!level.full && !level.auto) {
        skillExemption = reviewedSkillLoad(this.ctx, record, session, id, skill, name, args)
      }
      if (!level.full && !level.auto && skillExemption === undefined) {
        if (requestScoped && typeof this.ctx?.on === 'function') {
          // The same effective preset the DSH reviewer reads supersedes this card,
          // including sandbox or approval overrides and a subsequent switch back.
          unwatchBridgeApproval = this.ctx.on('session/event', (eventSession, event) => {
            if (eventSession === session && LEVEL_EVENTS.has(event?.type) && effectiveAuto()) enteredAuto = true
          })
        }
        let outcome = 'unavailable'
        let policy
        try { policy = approval?.effectivePolicy?.(session) } catch {}
        const request = {
            agent: record.agent,
            toolName: name,
            callId: id,
            reason: `${record.name}: ${name}`,
            displayReason: { en: `${record.name} wants to run ${name}` },
            signal: stopped,
            bridgeCall: { agentAsked: record.agentAsked === true, ...(requestScoped && { personDecides: true }) },
        }
        watch.waitingOn = 'approval'
        try {
          outcome = await approval.request(request)
        } catch (cause) {
          outcome = 'unavailable'
          this.log(`approval for ${name} failed: ${cause?.message ?? cause}`)
        } finally {
          watch.waitingOn = 'run'
        }
        if (!restrictedAllowed() && !ended()) return await cancelled()
        if (outcome !== 'allowed-once') {
          // If the call lost its authority during the ask, close its row as revoked even
          // when the dialog returned a different outcome.
          if (ended()) return await revoked()
          // Stop (or a caller that went away) withdrew the dialog: nobody refused the call.
          if (own.signal.aborted) return await cancelled()
          const text = (outcome === 'rejected' ? refusedText(request) : undefined)
            ?? (outcome === 'rejected' && typeof request.bridgeCall.judged?.reason === 'string'
              ? `Auto's judge refused ${name}: ${request.bridgeCall.judged.reason}.`.replace(/\s+/g, ' ').slice(0, 300)
              : bridgeRefusalText(name, outcome, policy))
          return await settle([{ type: 'text', text }], true, { name: 'ApprovalDeniedError', code: String(outcome).toUpperCase() })
        }
        bridgeApproved = requestScoped
      }
      // A late grant can arrive after the bridge lost its authority. Check again before
      // dispatch, since a tool body may ignore the abort signal.
      if (ended()) return await revoked()
      // Stopped while it waited for its approval: nothing may start now.
      if (own.signal.aborted || !restrictedAllowed()) return await cancelled()
      if (skill && !skill.available()) return await settle([], false)
      if (level.auto) {
        // A level that stopped being Auto before dispatch would let this call run unreviewed.
        // The subscription below also watches while the review is pending; this re-check covers
        // a host that composes no session/event listeners.
        let now
        try {
          now = levelOf(approval, session, this.ctx?.get?.('sandboxPolicy'), this.ctx?.get?.('permissionPresets'))
        } catch {
          now = { auto: false }
        }
        if (now.auto !== true) levelChanged = true
      }
      // The timeout and the level watcher cover the review and approval phase, not the body.
      // The pipeline reaches its tools/execute waterfall only after the pre-execute gate and any
      // approval ask have settled; disarming there, immediately around the body, keeps a long
      // allowed body out of the deadline and covers a level change while the ask is pending.
      if (!levelChanged && level.auto && typeof this.ctx?.on === 'function') {
        controller = new AbortController()
        controller.signal.addEventListener('abort', releaseApproval, { once: true })
        timer = setTimeout(() => {
          timedOut = true
          controller.abort(new Error('Auto review timed out'))
        }, this.reviewTimeoutMs)
        timer.unref?.()
        unwatch = this.ctx.on('session/event', (eventSession, event) => {
          if (eventSession !== session || !LEVEL_EVENTS.has(event?.type)) return
          let now
          try {
            now = levelOf(approval, session, this.ctx?.get?.('sandboxPolicy'), this.ctx?.get?.('permissionPresets'))
          } catch {
            now = { auto: false }
          }
          if (now.auto !== true) {
            levelChanged = true
            controller.abort(new Error('the level changed during Auto review'))
          }
        })
      }
      // Auto can wait for a policy or approval inside tools.execute. Validate again at the
      // execute waterfall, after that wait, and allow this call's body through only once.
      const signal = controller === undefined ? stopped : AbortSignal.any([stopped, controller.signal])
      const sameCall = exec => exec?.callId === id && exec.parent === undefined && exec.agent === record.agent
      let execution
      const matches = exec => sameCall(exec) && (!restricted || (exec.name === name &&
        (exec === execution || exec.signal === signal)))
      if (restricted && typeof this.ctx?.on === 'function') {
        // Capture the registry execution before dispatch wrappers can substitute its signal.
        unwatchPrepare = this.ctx.on('tools/pre-execute', async (exec, next) => {
          if (!matches(exec)) return next()
          execution = exec
          const decision = await next()
          if (!requestScoped || decision.kind === 'deny' || decision.kind === 'cancel') return decision
          const refusal = bridgeApprovalRefusal()
          if (refusal !== undefined) return refusal
          if (decision.kind !== 'ask') return decision
          // The bridge already got this read's one decision. Explicit policy refusals above
          // still reach the pipeline. Only DSH Auto delegated its ask to this gate.
          if (bridgeApproved) return { kind: 'allow' }
          if (!level.auto) return decision
          const outcome = await approval?.request({
            agent: record.agent, toolName: name, callId: id,
            ...(decision.reason !== undefined && { reason: decision.reason }),
            ...(decision.displayReason !== undefined && { displayReason: decision.displayReason }),
            signal: exec.signal,
            bridgeCall: { agentAsked: record.agentAsked === true, personDecides: true, escalated: true },
          })
          if (outcome === 'allowed-once') return { kind: 'allow' }
          if (outcome === 'rejected') return approvalDenial(`the user rejected tool "${name}"`, 'APPROVAL_REJECTED')
          if (outcome === 'cancelled') {
            if (signal.aborted) {
              approvalAbortedBeforeDispatch = true
              return { kind: 'cancel' }
            }
            return approvalDenial(`approval for tool "${name}" was cancelled`, 'APPROVAL_CANCELLED')
          }
          return approvalDenial(`tool "${name}" requires approval, but no approval channel is available`, 'APPROVAL_UNAVAILABLE')
        }, { prepend: true })
      }
      if ((level.auto || restricted) && typeof this.ctx?.on === 'function') {
        let dispatched = false
        unwatchPre = this.ctx.on('tools/execute', (exec, next) => {
          if (!matches(exec)) return next()
          if (restricted && (dispatched || stopped.aborted || !restrictedAllowed())) {
            throw new Error('The restricted call lost its prompt authorization.')
          }
          requireCurrentBridgeApproval()
          dispatched = true
          clearTimeout(timer)
          timer = undefined
          unwatch?.()
          unwatch = undefined
          return next()
        })
      }
      if (restrictedHistory && typeof this.ctx?.on === 'function') {
        // DSH's spill policy waits for downstream policy, then saves oversized content to
        // a store without cancellation. Keep this call's content inline. Restore it after
        // the policy chain only if this exact call still holds its prompt authorization.
        const withheld = []
        let inline
        const hide = this.ctx.on('tools/post-execute', async (exec, result, next) => {
          const decision = await next()
          if (!matches(exec) || decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision
          inline = decision.content ?? result.content
          return { ...decision, content: withheld }
        })
        const finish = this.ctx.on('tools/post-execute', async (exec, result, next) => {
          const decision = await next()
          if (!matches(exec)) return decision
          if (approvalAbortedBeforeDispatch && result.error?.info?.code === TOOL_ABORTED_BEFORE_DISPATCH) {
            return { kind: 'block', feedback: [], info: APPROVAL_ABORT_INFO }
          }
          if (stopped.aborted || !restrictedAllowed()) return { kind: 'block', feedback: [], info: CANCELLED_INFO }
          return decision.content === withheld ? { ...decision, content: inline } : decision
        }, { prepend: true })
        unwatchPost = () => { finish(); hide() }
      }
      if (levelChanged) {
        return await settle([{ type: 'text', text: `Auto review cannot finish ${name}: the permission level changed.` }], true, { name: 'AutoReviewUnavailableError', code: 'AUTO_REVIEW_LEVEL_CHANGED' })
      }
      if (skillExemption !== undefined) {
        toolSet = skillExemption.toolSet
      } else if (bridgeApproved) {
        // The registry resolves the tool again after the execute waterfall. Wrap only
        // this call's existing executable so a later listener can wait safely.
        const agent = record.agent
        toolSet = {
          dispose() { toolSet = undefined },
          view(scope) {
            const tool = scope === agent && toolSet !== undefined ? tools.executable(name, agent) : undefined
            if (tool === undefined) return new Map()
            return new Map([[name, {
              ...tool,
              execute(args, exec) {
                requireCurrentBridgeApproval()
                return tool.execute(args, exec)
              },
            }]])
          },
        }
      }
      let settled
      try {
        if (!restrictedAllowed() || (restricted && stopped.aborted)) return await cancelled()
        settled = await tools.execute({
          calls: [{ id, name, arguments: raw }],
          agent: record.agent,
          signal,
          ...(toolSet !== undefined && { toolSet }),
        })
      } catch (cause) {
        if (ended()) return await revoked()
        if (timedOut) {
          return await settle([{ type: 'text', text: `Auto review timed out before ${name} ran.` }], true, { name: 'AutoReviewTimeoutError', code: 'AUTO_REVIEW_TIMEOUT' })
        }
        if (levelChanged) {
          return await settle([{ type: 'text', text: `Auto review cannot finish ${name}: the permission level changed.` }], true, { name: 'AutoReviewUnavailableError', code: 'AUTO_REVIEW_LEVEL_CHANGED' })
        }
        if (own.signal.aborted || !restrictedAllowed()) return await cancelled()
        if (skillExemption?.refused) return await settle([], false)
        const text = `Error: ${thrownText(cause)}`
        // The info lands in the tool/result row, which must be plain JSON: an Error with no
        // string code (or a non-string name) would leave an undefined field, the row would be
        // refused, and the call would stay unresolved in the session log. (A value whose own
        // fields throw when read is settled by the catch at the end of this call.)
        const info = { name: typeof cause?.name === 'string' ? cause.name : 'Error' }
        if (typeof cause?.code === 'string') info.code = cause.code
        return await settle([{ type: 'text', text }], true, info)
      }
      // A revocation, a timeout or a level change during the review wins over its result: the
      // body must not be reported as executed under a level or credential that no longer holds.
      if (ended()) return await revoked()
      if (timedOut) {
        return await settle([{ type: 'text', text: `Auto review timed out before ${name} ran.` }], true, { name: 'AutoReviewTimeoutError', code: 'AUTO_REVIEW_TIMEOUT' })
      }
      if (levelChanged) {
        return await settle([{ type: 'text', text: `Auto review cannot finish ${name}: the permission level changed.` }], true, { name: 'AutoReviewUnavailableError', code: 'AUTO_REVIEW_LEVEL_CHANGED' })
      }
      const result = settled?.results?.[0]?.result
      if (approvalAbortedBeforeDispatch && result?.error?.info?.code === TOOL_ABORTED_BEFORE_DISPATCH) {
        return await settle([], true, APPROVAL_ABORT_INFO)
      }
      // Stopped while the body ran: a body that ignored its signal is not reported as a result.
      if (own.signal.aborted || !restrictedAllowed()) return await cancelled()
      if (skillExemption?.refused) return await settle([], false)
      if (result === undefined) return await settle([{ type: 'text', text: 'The tool returned no result.' }], true)
      const info = result.isError === true ? (result.error?.info ?? (typeof result.error?.code === 'string' ? result.error : undefined)) : undefined
      return await settle(result.content ?? [], result.isError === true, info)
    } catch (cause) {
      // Nothing above is meant to throw; if it does, the call still gets its one result row.
      // This is the call's last chance of a result: nothing here may throw on what was thrown.
      const text = `Error: ${thrownText(cause)}`
      try { this.log(`bridge call ${name} failed: ${thrownText(cause)}`) } catch {}
      if (answered) return error(text)
      if (ended()) return await revoked()
      return await settle([{ type: 'text', text }], true, { name: 'BridgeCallError', code: 'BRIDGE_CALL_FAILED' })
    } finally {
      clearTimeout(timer)
      unwatch?.()
      unwatchBridgeApproval?.()
      unwatchPre?.()
      unwatchPrepare?.()
      unwatchPost?.()
      toolSet?.dispose()
      // After its step ended this writes nothing: the write guard hid the block there.
      hideSynthetic()
      releaseApproval()
      leave()
    }
  }

  /**
   * A bridge call in a turn the agent opened itself (a native background task finished after its
   * DSH turn ended): no step exists and none can be opened out of band, because the agent loop's
   * own turn numbering is private. Manual and Full run it without DSH rows and record a plugin
   * record instead; Auto refuses, because Auto review reads the pending call from its step.
   * Only a host caller with confirmed provenance may pass an origin. The bridge request
   * identifies the Session and call but carries no originating turn.
   * @param {any} record
   * @param {{ name: string, args?: any, raw: string, callId?: string, signal?: AbortSignal, authority: AbortSignal, ended: () => boolean, skill?: any, onSkillDelivered?: Function, origin?: {turn: number, exchangeId: string | null} }} call
   */
  async selfOpenedCall(record, { name, args, raw, callId, signal: callerGone, authority, ended, skill, onSkillDelivered, origin }) {
    if (record.only?.has(HISTORY_TOOL_NAME)) return historyCancelled()
    const error = text => ({ content: name === 'load_skill' ? [] : [{ type: 'text', text }], isError: true })
    const unavailable = (code, text) => ({ ...error(text), error: { name: 'AutoReviewUnavailableError', code } })
    const session = record.agent?.session
    const tools = this.ctx?.get?.('tools')
    const approval = this.ctx?.get?.('approval')
    const id = bridgeCallId(callId)
    const skills = skill && this.ctx?.get?.('omniTeam')?.skillCalls
    const note = (outcome) => {
      const position = outcome === 'ran' ? origin : undefined
      try { return appendPluginRecord(session, 'plugin:acp-dsh/bridge-outside-step', { callId: id, name, outcome, ...position }) } catch {}
    }
    const level = levelOf(approval, session, this.ctx?.get?.('sandboxPolicy'), this.ctx?.get?.('permissionPresets'))
    if (level.auto) {
      note('refused')
      return unavailable('BRIDGE_OUTSIDE_STEP', `DSH did not run ${name}: Claude Code opened this turn itself (a background task finished), and DSH Auto review cannot see a call outside a DSH step. Ask the person to send a message in the chat; the next turn has a DSH step, and the call works there.`)
    }
    if (session === undefined || tools?.execute === undefined) return error(`DSH tools are not available to ${record.name}.`)
    if (callId !== undefined && id !== callId) this.log(`bridge call id ${JSON.stringify(callId).slice(0, 160)} replaced by ${id} in an agent-opened turn`)
    const own = new AbortController()
    const onGone = () => own.abort(callerGone.reason)
    if (callerGone?.aborted) onGone()
    else callerGone?.addEventListener('abort', onGone, { once: true })
    record.controllers.add(own)
    const stopped = AbortSignal.any([authority, own.signal])
    const cancelled = () => ({ ...error(`${name} was stopped before it finished.`), error: { name: 'BridgeCancelledError', code: 'BRIDGE_CANCELLED' } })
    const leave = () => {
      record.controllers.delete(own)
      callerGone?.removeEventListener('abort', onGone)
      if (record.closed && record.controllers.size === 0) record.guard?.release()
    }
    let skillExemption
    const refuseSkill = () => {
      note('refused')
      return skill.refuse()
    }
    try {
      if (ended()) return { revoked: true }
      if (!level.full) skillExemption = reviewedSkillLoad(this.ctx, record, session, id, skill, name, args)
      if (!level.full && skillExemption === undefined) {
        let outcome = 'unavailable'
        let policy
        try { policy = approval?.effectivePolicy?.(session) } catch {}
        const request = {
          agent: record.agent,
          toolName: name,
          callId: id,
          reason: `${record.name}: ${name}`,
          displayReason: { en: `${record.name} wants to run ${name}` },
          signal: stopped,
          bridgeCall: { agentAsked: record.agentAsked === true },
        }
        try { outcome = await approval.request(request) } catch {
          outcome = 'unavailable'
          this.log(`approval for ${name} failed in an agent-opened turn`)
        }
        if (outcome !== 'allowed-once') {
          if (ended()) return { revoked: true }
          if (own.signal.aborted) return cancelled()
          note('refused')
          return error((outcome === 'rejected' ? refusedText(request) : undefined) ?? bridgeRefusalText(name, outcome, policy))
        }
      }
      if (ended()) return { revoked: true }
      if (own.signal.aborted) return cancelled()
      if (skill && !skill.available()) return skill.refuse()
      const settled = await tools.execute({
        calls: [{ id, name, arguments: raw }], agent: record.agent, signal: stopped,
        ...(skillExemption !== undefined && { toolSet: skillExemption.toolSet }),
      })
      if (ended()) return { revoked: true }
      if (own.signal.aborted) return cancelled()
      if (skillExemption?.refused) return refuseSkill()
      const result = settled?.results?.[0]?.result
      if (result === undefined) {
        note('failed')
        return error('The tool returned no result.')
      }
      const info = result.isError === true ? (result.error?.info ?? (typeof result.error?.code === 'string' ? result.error : undefined)) : undefined
      const content = checkedSkillContent(this.ctx, record, name, name === 'load_skill' ? JSON.parse(raw)?.name : undefined,
        result.content ?? [], skillExemption)
      if (skill && content.length === 0 && (result.isError !== true || !skill.available())) {
        return refuseSkill()
      }
      const eventSeq = note(result.isError === true ? 'failed' : 'ran')
      if (skills && eventSeq !== undefined && result.isError !== true && content.length > 0) {
        onSkillDelivered?.(replay => skills.bridgeActivity?.(session, { eventSeq }, id, content[0], replay))
      }
      return {
        content: name === 'load_skill' ? content.map(({ text }) => ({ type: 'text', text }))
          : await contentOf(content, this.ctx?.get?.('attachments')),
        isError: result.isError === true,
        ...(info === undefined ? {} : { error: info }),
      }
    } catch (cause) {
      if (ended()) return { revoked: true }
      if (skillExemption?.refused) return own.signal.aborted ? cancelled() : refuseSkill()
      note('failed')
      return error(`Error: ${thrownText(cause)}`)
    } finally {
      skillExemption?.toolSet.dispose()
      leave()
    }
  }

  dispose() {
    this.closed = true
    try { this.offTurnEnd?.() } catch {}
    // A Map iterator tolerates the deletes `revoke` makes; a copy here would be noise.
    for (const record of this.records.values()) this.revoke(record)
    try {
      this.server?.close()
    } catch {}
    this.server = undefined
  }
}
