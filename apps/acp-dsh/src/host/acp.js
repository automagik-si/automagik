// One agent process over ACP (Agent Client Protocol): spawned once per DSH Session, one ACP
// session inside it, prompted once per DSH turn. What the agent streams lands in a queue the
// adapter drains step by step; its tool calls are kept by id so the mirror tool (tool.js) can
// wait on each one and answer its permission request through DSH.
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { Readable, Writable } from 'node:stream'
// The `/unstable` entry: stable ACP v1 plus `session/fork` (how acp-codex's tool set follows a
// preset change) and the session updates newer adapters send (a stable-only parser refuses an
// update it does not know, and the whole notification with it).
import { PROTOCOL_VERSION, client, methods, ndJsonStream } from '@agentclientprotocol/sdk/unstable'
import { batchSafe } from './batch-spawn.js'
import { HermesReply } from './hermes-reply.js'
import { launchCommand, probeEnv, runProbeCommand } from './discover.js'
import { HOME_ENV, releaseRun, trackRun } from './cli-homes.js'
import { grokSavedPath } from './grok-image.js'
import { agyBridgeName, BRIDGE_NAME, HISTORY_TOOL_NAME, isBridgeName, mcpName, ompBridgeName } from './names.js'
import { processBirth } from './process-identity.js'
import { descendants, signalTree, snapshotBudget, supportsTree, treeStates }
  from './process-tree.js'
import { usageLimitOf } from './usage-limit.js'
import { reasonOf, saidOf } from './agent-reason.js'
import { pinOf, pinWire } from './model-identity.js'
import { observeTerminal, vetoClaudeTerminalIdentity } from './terminal-evidence.js'
import { CLIENT_CAPABILITIES, Plans, SessionRows, contextOf, planOf, promptUsageOf, reattachMethodOf } from './features.js'

const STDERR_KEEP = 4000
// How long a closed connection waits for the agent's exit, which says why (start()).
const EXIT_GRACE_MS = 500
const TERMINAL = new Set(['completed', 'failed'])
const isToolId = id => typeof id === 'string' && id !== ''
// Keep recent call identities without retaining every turn's payloads for the session.
export const RETIRED_MAX = 1024
// SDK 2.x refuses an incoming message over 32 MiB by default and closes the connection on it.
// An image call carries its picture twice (content and rawOutput), base64: one a little over the
// 12 MiB this plugin keeps (image.js) would end the turn as a dead agent instead of the "too
// large" answer. The cap stays, four times wider.
const MAX_MESSAGE_BYTES = 128 * 1024 * 1024

export function clientCapabilitiesFor(provider) {
  return provider === 'acp-claude' ? { _meta: { terminal_output: true } } : {}
}

/**
 * The structured tool name a call carries, when the adapter sends one: Claude Code puts it at
 * the update's root and in `_meta.claudeCode.toolName` (the spike's wire). codex-acp sends none
 * for an MCP call, so matching there stays unsupported until a name is proven.
 */
export function structuredNameOf(update) {
  if (typeof update?.name === 'string' && update.name !== '') return update.name
  const meta = update?._meta?.claudeCode
  if (typeof meta?.toolName === 'string' && meta.toolName !== '') return meta.toolName
  return undefined
}

const SKILL_OPERATIONS = ['load_skill', HISTORY_TOOL_NAME, 'use_secret']

function skillIdentity(spec, tool, update) {
  if (!spec.skillBridge) return undefined
  const { provider, skillTools } = spec
  const agy = provider === 'acp-antigravity'
  const bridge = spec.agyServer ?? BRIDGE_NAME
  const exact = (name, op) => name === mcpName(bridge, op) ||
    (agy && name === agyBridgeName(op, bridge)) || (provider === 'acp-omp' && name === ompBridgeName(op))
  const names = [update?.name, update?._meta?.claudeCode?.toolName]
    .filter(name => typeof name === 'string' && name !== '')
  const { server, serverName, tool: rawTool, toolName } = update?.rawInput ?? {}
  const pair = op => server === bridge && rawTool === op
  const agyPair = op => pair(op) || (serverName === bridge && toolName === op)
  const op = tool.skillOperation ?? SKILL_OPERATIONS.find(op =>
    (op !== 'use_secret' || (skillTools?.has('use_secret') && skillTools.has(HISTORY_TOOL_NAME))) &&
    (names.some(name => exact(name, op)) || pair(op) || (agy && agyPair(op))))
  // History on a full bridge has the same routing as other ordinary DSH tools.
  if (op === undefined || (op === HISTORY_TOOL_NAME && skillTools === undefined)) return undefined
  const disagrees = !names.every(name => exact(name, op)) ||
    (tool.skillOperation === undefined && tool.structuredName !== undefined && !exact(tool.structuredName, op)) ||
    (server !== undefined && server !== bridge) ||
    (serverName !== undefined && serverName !== bridge) ||
    (rawTool !== undefined && rawTool !== op) ||
    (toolName !== undefined && toolName !== op)
  const refusal = op === 'load_skill' && spec.skillRefusal === true
  if (disagrees || (skillTools !== undefined && !skillTools.has(op) && !refusal)) return 'conflict'
  // Codex's MCP updates omit the name. Its adapter labels this RPC as MCP and
  // supplies the server and operation outside the tool's own arguments.
  // Antigravity's flat MCP name can collide with a different server/tool pair.
  // Require the exact pair alongside that spelling, or a previously verified call.
  if (tool.skillOperation !== undefined || names.includes(mcpName(bridge, op)) ||
      (provider === 'acp-omp' && names.includes(ompBridgeName(op))) ||
      (agy && names.includes(agyBridgeName(op, bridge)) && agyPair(op)) ||
      (op === 'load_skill' && pair(op) && update?._meta?.is_mcp_tool_call === true)) return op
}

const verifiedSkill = identity => identity !== undefined && identity !== 'conflict'

const agyHistoryName = spec => agyBridgeName(HISTORY_TOOL_NAME, spec.agyServer)
const agyHistoryTitle = spec => `Run ${agyHistoryName(spec)}`

function agyHistoryClaim(spec, tool, update, title = update.title) {
  const { agyServer } = spec
  if (agyServer === undefined || spec.agyHistoryRequest !== true || !spec.skillTools?.has(HISTORY_TOOL_NAME) ||
      title !== agyHistoryTitle(spec)) return
  const historyName = agyHistoryName(spec)
  const names = [update.name, update._meta?.claudeCode?.toolName, tool.structuredName]
  const conflicts = raw => (raw?.server !== undefined && raw.server !== agyServer) ||
    (raw?.serverName !== undefined && raw.serverName !== agyServer) ||
    (raw?.tool !== undefined && raw.tool !== HISTORY_TOOL_NAME) ||
    (raw?.toolName !== undefined && raw.toolName !== HISTORY_TOOL_NAME)
  if (names.some(name => name !== undefined && name !== historyName) ||
      conflicts(update.rawInput) || conflicts(tool.rawInput) || skillIdentity(spec, tool, update) === 'conflict') return 'conflict'
  return HISTORY_TOOL_NAME
}

/**
 * The Agent/Task call a call ran inside, when the agent says so: Claude Code's adapter stamps
 * every call a native subagent makes, and its result, with `_meta.claudeCode.parentToolUseId`,
 * the subagent's own Agent/Task call id. Undefined for a call the main agent made.
 */
export function parentToolOf(update) {
  const parent = update?._meta?.claudeCode?.parentToolUseId
  return isToolId(parent) ? parent : undefined
}

// Claude Code's subagent tool: `Agent`, `Task` on older CLIs (the adapter's agent reporter).
export const WORKER_TOOLS = new Set(['Agent', 'Task'])
export const WORKERS_MAX = 12
export const WORKER_STEPS_MAX = 40
const WORKER_TEXT_MAX = 160
// A call DSH closed itself (`ended`: endPrompt, when the turn was stopped or the agent went
// away) did not finish, whatever status it was closed with: it failed, it was never done.
const workerStatus = tool => (tool.ended === true ? 'failed' : tool.status === 'completed' ? 'done' : tool.status === 'failed' ? 'failed' : 'running')
const shortLine = text => String(text ?? '').slice(0, 4096).split('\n').map(line => line.trim()).find(Boolean)?.slice(0, WORKER_TEXT_MAX) ?? ''
// The ending a worker reports: its stripped report, else the raw result less the adapter's
// `<usage>` block and `agentId:` line, which only the raw text still carries for this client.
// One DSH stopped reports only that (`Stopped`, with `stopped`): what it had said is partial.
const workerResult = (tool) => {
  if (tool.ended === true) return 'Stopped'
  if (workerStatus(tool) === 'running') return ''
  const text = contentText(tool.content) || (typeof tool.rawOutput === 'string' ? tool.rawOutput : '')
  return shortLine(text.replace(/<usage>[\s\S]*?<\/usage>/g, '').replace(/^agentId:.*$/gm, ''))
}

/**
 * The native subagents of one prompt, as workers: each Agent/Task call in `ids` (the prompt's
 * calls, in the order they came) with its title, its state, the line its result opens with and
 * the calls stamped with its id as its steps. Newest workers last; bounded, never the payloads.
 * One DSH closed when its turn ended (`ended`) is failed, `stopped`, and its result `Stopped`.
 * @param {Map<string, any>} tools
 * @param {Iterable<string>} ids
 */
export function workersOf(tools, ids) {
  const calls = [...ids].map(id => tools.get(id)).filter(tool => tool !== undefined && tool.retired !== true)
  const workers = calls.filter(tool => WORKER_TOOLS.has(tool.structuredName)).slice(-WORKERS_MAX)
  return workers.map((worker) => {
    const steps = calls.filter(tool => tool.parent === worker.id)
    const shown = steps.slice(-WORKER_STEPS_MAX)
    const result = workerResult(worker)
    return {
      id: worker.id,
      title: shortLine(worker.title) || worker.structuredName,
      state: workerStatus(worker),
      ...(result ? { result } : {}),
      ...(worker.ended === true ? { stopped: true } : {}),
      ...(worker.seenAt === undefined ? {} : { at: worker.seenAt }),
      steps: shown.map(step => ({
        id: step.id,
        title: shortLine(step.title) || step.structuredName || 'Tool',
        ...(step.structuredName === undefined ? {} : { tool: String(step.structuredName).slice(0, 80) }),
        state: workerStatus(step),
      })),
      ...(steps.length > shown.length ? { more: steps.length - shown.length } : {}),
    }
  })
}

// The text of ACP content: a content block, or a tool call's content items.
export function contentText(content) {
  if (content == null) return ''
  if (Array.isArray(content)) return content.map(contentText).filter(Boolean).join('\n')
  if (content.type === 'content') return contentText(content.content)
  if (content.type === 'text') return content.text ?? ''
  if (content.type === 'resource_link') return content.uri ?? ''
  if (content.type === 'resource') return content.resource?.text ?? content.resource?.uri ?? ''
  return ''
}

// The image blocks of ACP content: a content block, or a tool call's content items. An image is
// `{ type: 'image', data, mimeType }`, inside a `content` wrapper or not. The block is returned
// as the agent sent it, so its base64 data is never decoded and encoded again; a durable DSH
// image block (`attachment`) is returned too, for a tool result that already carries one.
export function contentImages(content) {
  if (content == null) return []
  if (Array.isArray(content)) return content.flatMap(contentImages)
  if (content.type === 'content') return contentImages(content.content)
  return content.type === 'image' ? [content] : []
}

// Saved image paths still scrub later replies; the image bytes and other output can go.
function retiredTool(tool) {
  const record = { id: tool.id, retired: true, unanswerable: true }
  for (const key of ['title', 'kind', 'status', 'structuredName', 'mcp', 'bridge', 'skillOperation', 'skillBridge', 'skillConflict', 'restrictedIdentity', 'drift', 'refused', 'mirrored', 'imageTool']) {
    if (tool[key] !== undefined) record[key] = tool[key]
  }
  record.listeners = new Set()
  record.content = []
  for (const item of Array.isArray(tool.content) ? tool.content : []) {
    const block = item?.type === 'content' ? item.content : item
    if (block?.type !== 'image' || typeof block.uri !== 'string') continue
    const image = { type: 'image', uri: block.uri }
    record.content.push(item.type === 'content' ? { type: 'content', content: image } : image)
  }
  for (const key of ['savedPath', 'saved_path']) {
    if (typeof tool.rawOutput?.[key] === 'string') {
      record.rawOutput ??= {}
      record.rawOutput[key] = tool.rawOutput[key]
    }
  }
  const savedPath = grokSavedPath(tool)
  if (savedPath !== undefined) {
    record.rawOutput ??= {}
    record.rawOutput.savedPath = savedPath
  }
  return record
}

// How long the agent has to answer. A CLI that waits on a first-run question, a keychain dialog
// or an update starts and then never answers, and the chat must not wait with it: the whole
// start (initialize, session/new, the bridge's first list) has START_MS, and every request sent
// after it and before a prompt (a model, an effort, a mode, a fork, a close) has REQUEST_MS.
export const START_MS = 60_000
export const REQUEST_MS = 15_000
// How long the agent's processes have to end once asked to (SIGTERM) before they are killed.
export const KILL_AFTER_MS = 3000
const UNANSWERED = 'acp_unanswered'
// The answer to a permission question that is withdrawn, or that nobody is left to answer.
const CANCELLED = Object.freeze({ outcome: Object.freeze({ outcome: 'cancelled' }) })
const STOPPED = 'acp_stopped'

/** A wait as the person reads it: whole seconds (under one second, as a test sets it, in ms). */
export const waited = ms => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`)
/** The agent did not answer a request before its deadline (`error.ms`). */
export const isUnanswered = error => error?.code === UNANSWERED
/** The turn's Stop ended the wait for a request. */
export const isStopped = error => error?.code === STOPPED

function unanswered(what, ms) {
  const error = new Error(`it did not answer${what ? ` while ${what}` : ''} (${waited(ms)})`)
  return Object.assign(error, { code: UNANSWERED, ms })
}

function stopped(what) {
  const error = new Error(`it was stopped${what ? ` while ${what}` : ''}`)
  return Object.assign(error, { code: STOPPED })
}

// Retain only the account claims the per-turn gate needs. Team names and other
// account details from the authenticate reply never need to live on the run.
function grokAuthMeta(meta) {
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) return undefined
  const { team_name, is_team_principal, backend_billed, auth_mode } = meta
  if ((team_name != null && typeof team_name !== 'string')
    || (is_team_principal !== undefined && typeof is_team_principal !== 'boolean')
    || (backend_billed !== undefined && typeof backend_billed !== 'boolean')
    || (auth_mode !== undefined && typeof auth_mode !== 'string')) return undefined
  return {
    team_name: team_name ? 'team' : '', is_team_principal: is_team_principal === true,
    backend_billed: backend_billed === true, auth_mode: auth_mode === 'ApiKey' ? 'ApiKey' : undefined,
  }
}

// The updates after which Hermes text held back is passed on (hermes-reply.js).
const HERMES_BOUNDARY = new Set(['agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan', 'plan_update', 'plan_removed'])

export class AgentRun {
  /**
   * @param {{ command: string, args?: string[], env?: Record<string, string>, cwd: string,
   *   name: string, provider?: string, onIgnored?: (message: string) => void, onRejected?: (what: string) => void,
   *   onWarn?: (message: string) => void, refuseTools?: boolean, onForbiddenTool?: (tool: any) => void,
   *   startMs?: number, requestMs?: number, authenticate?: string, sessionAuth?: string, logout?: boolean,
   *   modesOptional?: boolean,
   *   timers?: { setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout } }} spec
   *   startMs, requestMs: the deadlines, START_MS and REQUEST_MS unless a test sets shorter ones.
   *   authenticate: a sign-in run, the id of the ACP auth method to ask for instead of a session.
   *   sessionAuth: the sole headless auth method allowed before opening a session.
   *   logout: a sign-out run, ACP `logout` when the agent offers it, instead of a session.
   *   modesOptional: allow a session with no advertised ACP modes when launch sets its permissions.
   *   timers: the clock the deadlines run on, for a test that moves it by hand.
   */
  constructor(spec) {
    this.spec = spec
    this.startMs = spec.startMs ?? START_MS
    this.requestMs = spec.requestMs ?? REQUEST_MS
    this.timers = spec.timers ?? globalThis
    this.queue = []
    this.waiters = []
    this.tools = new Map()
    // Told of each question stored for a call (onPermission): a mirror body that waits on
    // another call hears of it (tool.js, native-tools mode: a subagent's nested calls).
    this.askListeners = new Set()
    this.turn = new Set()
    this.retired = new Set()
    this.didIgnore = false
    // How many questions this turnless run answered cancelled itself (onPermission): the catalog
    // probe reads it around a model switch to tell its own cancel from the agent's refusal.
    this.turnlessCancels = 0
    this.stderr = ''
    this.prompting = undefined
    this.exited = undefined
    // Whether this prompt was cancelled by the app (a Stop, a reap, an ended session), so a
    // cancel the app did not ask for is told apart: it comes from the host stopping.
    this.cancelled = false
    // The agent's plans (features.js), the context it last reported holding, and how many
    // prompts this run sent: a prompt's usage is told once, by this ordinal.
    this.plans = new Plans()
    // The chat rows of updates beyond words and tools (features.js SessionRows): the latest per
    // key, kept until the adapter takes them as a prompt settles (`takeRows`), so a row sent
    // between prompts (commands right after session/new) waits for the next one.
    this.sessionRows = new SessionRows()
    this.rows = new Map()
    this.availableCommands = []
    this.nextConfigSeq = 0
    this.configWholeGen = 0
    this.configCatGens = new Map()
    this.configThoughtModelGens = new Map()
    this.context = undefined
    this.prompts = 0
    this.runId = randomUUID()
  }

  captureConfigOrder() {
    const startWhole = this.configWholeGen
    const startCats = new Map(this.configCatGens)
    const startThoughts = new Map(this.configThoughtModelGens)
    const startModel = optionOf(this.options, 'model')?.currentValue
    return () => {
      const currentModel = optionOf(this.options, 'model')?.currentValue
      return {
        wholeStale: this.configWholeGen > startWhole,
        isCategoryStale: category => (this.configCatGens.get(category) ?? 0) > (startCats.get(category) ?? 0),
        modelChangedSinceSend: currentModel !== startModel,
        isThoughtStaleForModel: model => (this.configThoughtModelGens.get(model ?? '') ?? 0) > (startThoughts.get(model ?? '') ?? 0),
      }
    }
  }

  spawnChild(command, spawnArgs, { env = this.spec.env, cwd = this.spec.cwd } = {}) {
    const spawnOpts = {
      cwd, env: env?.[HOME_ENV] ? env : { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      detached: process.platform !== 'win32',
    }
    const launch = process.platform === 'win32'
      ? launchCommand(command, spawnArgs, { platform: process.platform })
      : undefined
    const [spawnFile, resolvedArgs, resolvedOpts] = launch === undefined
      ? [command, spawnArgs, spawnOpts]
      : launch.options?.windowsVerbatimArguments
        ? batchSafe(command, spawnArgs, spawnOpts)
        : [launch.file, launch.args, spawnOpts]
    const child = spawn(spawnFile, resolvedArgs, resolvedOpts)
    this.child = child
    this.ending = false
    this.exited = undefined
    this.childError = undefined
    this.chatStopSnapshot = undefined
    this.grouped = process.platform !== 'win32'
    if (supportsTree(process.platform)) this.birth = processBirth(child.pid)
    // An idle agent never keeps DSH running: only a prompt in flight holds the event loop.
    child.unref()
    for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.unref?.()
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      if (this.child !== child || this.spec.privateStderr === true) return
      this.stderr = (this.stderr + chunk).slice(-STDERR_KEEP)
      // A sign-in run reads what the agent prints there (a sign-in link, index.js signInNative).
      try { this.spec.onStderr?.(chunk) } catch {}
    })
    const gone = new Promise((_, fail) => {
      child.on('error', error => {
        if (this.child !== child) return
        this.childError = error
        fail(error)
      })
      child.once('exit', (code, signal) => {
        if (this.child !== child) return
        this.exited = { code, signal }
        // Whatever it left running goes too, however it ended: nothing reports to it any more.
        this.endTree()
        const error = new Error(`${this.spec.name} exited (${signal ?? code})${this.stderr ? `: ${this.stderr.trim().split('\n').slice(-3).join(' ')}` : ''}`)
        // Keep the import origin for repair detection without changing the displayed tail.
        const missing = /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find module|Cannot find package/.exec(this.stderr)
        if (missing !== null) error.missingModule = this.stderr.slice(missing.index, missing.index + 2000)
        fail(error)
      })
    })
    gone.catch(() => {})
    this.gone = gone
    child.stdin.on('error', () => {})
    return { child, gone }
  }

  clearChild() {
    const old = this.child
    const grouped = this.grouped
    this.child = undefined
    this.gone = undefined
    this.exited = undefined
    if (!old) return
    try { old.stdin.end() } catch {}
    const running = old.exitCode === null && old.signalCode === null && Number.isInteger(old.pid) && old.pid > 1
    if (!running) return
    if (!grouped && process.platform === 'win32') {
      try {
        execFile('taskkill', ['/T', '/F', '/PID', String(old.pid)], { windowsHide: true }, (error) => {
          if (error) try { old.kill('SIGKILL') } catch {}
        }).unref?.()
      } catch {
        try { old.kill('SIGKILL') } catch {}
      }
      return
    }
    const signal = (name) => {
      if (!grouped || !Number.isInteger(old.pid) || old.pid <= 1) return false
      try {
        process.kill(-old.pid, name)
        return true
      } catch (error) {
        return error?.code === 'EPERM'
      }
    }
    if (!signal('SIGTERM')) {
      try { old.kill('SIGTERM') } catch {}
    }
    const timer = this.timers.setTimeout(() => {
      if (grouped) {
        if (!signal('SIGKILL') && old.exitCode === null && old.signalCode === null) {
          try { old.kill('SIGKILL') } catch {}
        }
      } else if (old.exitCode === null && old.signalCode === null) {
        try { old.kill('SIGKILL') } catch {}
      }
    }, KILL_AFTER_MS)
    timer.unref?.()
    old.once('exit', () => {
      if (!grouped || !signal(0)) this.timers.clearTimeout(timer)
    })
  }

  /**
   * Spawn the agent, initialize ACP and normally open its session. It ends early, with the process disposed, when the
   * agent exits, when `signal` aborts (the person's Stop) or after `startMs` with no session.
   * @param {{ signal?: AbortSignal, initializeOnly?: boolean }} [options]
   */
  async start({ signal, initializeOnly = false } = {}) {
    trackRun(this)
    const { command, args = [], env, cwd, mcpServers = [], sessionMeta, extraDirs = [], extraDirsFlag, driver } = this.spec
    this.holdOn()
    if (driver === 'claude-native' || driver === 'codex-native') {
      const mod = driver === 'claude-native'
        ? await import('./claude-native.js')
        : await import('./codex-native.js')
      this.conn = driver === 'claude-native'
        ? mod.attachClaudeDriver(this)
        : mod.attachCodexDriver(this)
    } else {
      const extraDirArgs = Array.isArray(extraDirs) && extraDirs.length > 0 && typeof extraDirsFlag === 'string' && extraDirsFlag !== ''
        ? extraDirs.flatMap(dir => [extraDirsFlag, dir])
        : []
      const spawnArgs = [...args, ...extraDirArgs]
      const { child } = this.spawnChild(command, spawnArgs, { env, cwd })
      const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout), { maxMessageBytes: MAX_MESSAGE_BYTES })
      this.conn = connect(this, stream)
    }
    const ready = (async () => {
      this.init = await this.conn.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { ...CLIENT_CAPABILITIES, ...clientCapabilitiesFor(this.spec.provider) },
      })
      // The agent answers the version it will speak: the one asked for, or its own latest when
      // it does not support that one. Going on over another version would read its messages
      // with the wrong shapes, so the session stops here with what to do about it.
      const answered = this.init?.protocolVersion
      if (answered !== PROTOCOL_VERSION) {
        const error = new Error(answered > PROTOCOL_VERSION
          ? `its connector speaks a newer ACP protocol (version ${answered}) than this app (version ${PROTOCOL_VERSION}): update Automagik`
          : `its connector speaks ACP protocol version ${answered ?? 'unknown'}, and this app speaks version ${PROTOCOL_VERSION}: update the connector`)
        error.code = 'acp_protocol_mismatch'
        throw error
      }
      if (this.spec.sessionAuth !== undefined) {
        const offered = Array.isArray(this.init?.authMethods) ? this.init.authMethods : []
        if (!offered.some(method => method?.id === this.spec.sessionAuth)) {
          throw Object.assign(new Error('Authentication required'), { code: -32000 })
        }
        const reply = await this.conn.authenticate({ methodId: this.spec.sessionAuth, _meta: { headless: true } })
        this.grokAuthMeta = grokAuthMeta(reply?._meta)
        if (this.grokAuthMeta && this.spec.onGrokAccount) {
          const { auth_mode, team_name, subscription_tier, email } = reply._meta
          this.spec.onGrokAccount({ auth_mode, team_name, subscription_tier, email })
        }
      }
      if (initializeOnly) return
      // A sign-in run (`authenticate`, a method id the agent offers) or a sign-out run
      // (`logout`) opens no session: it asks that one thing of the agent and ends.
      if (this.spec.authenticate !== undefined) {
        const offered = Array.isArray(this.init?.authMethods) ? this.init.authMethods : []
        if (!offered.some(method => method?.id === this.spec.authenticate)) {
          throw Object.assign(new Error(`${this.spec.name} did not offer that sign-in`), { code: 'acp-sign-in/unsupported' })
        }
        // The sign-in run's own clock starts here (index.js signInNative, the 15 s rule).
        try { this.spec.onAuthenticate?.() } catch {}
        await this.conn.authenticate({ methodId: this.spec.authenticate })
        this.authenticated = true
        return
      }
      if (this.spec.logout === true) {
        // Only an agent that says it can sign out over ACP is asked to.
        if (this.init?.agentCapabilities?.auth?.logout) {
          await this.conn.logout({})
          this.loggedOut = true
        }
        return
      }
      if (this.spec.beforeSession !== undefined) await this.spec.beforeSession(this)
      const identity = this.spec.botIdentity?.()
      this.spec.botIdentity = undefined
      this.identityDelivery = identity
        ? this.init.agentCapabilities?.sessionCapabilities?.systemPrompt != null
          ? 'systemPrompt' : 'preamble'
        : 'none'
      if (this.identityDelivery === 'systemPrompt') {
        this.systemPrompt = { mode: 'append', content: [{ type: 'text', text: identity }] }
      } else if (this.identityDelivery === 'preamble') {
        this.sessionPreamble = this.identityPreamble = identity
      }
      this.spec.onIdentity?.(this.identityDelivery)
      const resolvedServers = serversFor(this.init, mcpServers)
      const reattached = await this.reattach({ cwd, mcpServers: resolvedServers })
      if (reattached === undefined) {
        const readOrder = this.captureConfigOrder()
        const configSeq = ++this.nextConfigSeq
        const session = await this.conn.newSession({
          cwd,
          mcpServers: resolvedServers,
          ...(sessionMeta === undefined ? {} : { _meta: sessionMeta }),
          ...(this.systemPrompt === undefined ? {} : { systemPrompt: this.systemPrompt }),
        })
        this.sessionId = session.sessionId
        this.modelProof = undefined
        this.modes = session.modes
        const order = readOrder()
        const rawConfig = session.configOptions ?? []
        const applied = rawConfig.length > 0 ? applyReplyConfig(this.options, rawConfig, order) : undefined
        const effectiveConfig = applied !== undefined ? applied.sessionConfig : rawConfig
        this.takeOptions(effectiveConfig, session.models, undefined, { configSeq, configStale: order.wholeStale, mergedReply: true })
        // The model the agent started on: DSH's `default` model goes back to it.
        this.startModel = optionOf(this.options, 'model')?.currentValue
      } else {
        this.modes = reattached.modes ?? undefined
        this.takeOptions(reattached.configOptions ?? [], reattached.models)
        // What a reattached session runs on is the person's last choice, not where this
        // process started: DSH's `default` is not read from it.
        this.startModel = undefined
        // The native session already holds the Bot's identity: no preamble is sent again, and
        // the permission mode is asked for again however it reports it.
        this.identityPreamble = this.sessionPreamble = undefined
        this.forceMode = true
      }
      // The session exists (the spike's ordering rule for the bridge's first announcement) and
      // a bridge that never listed its tools fails the turn here, before the prompt.
      await this.spec.onReady?.(this)
    })()
    ready.catch(() => {})
    try {
      await this.held(() => ready, { ms: this.startMs, signal, what: 'starting' })
    } catch (error) {
      // The request nobody answered, for the log: the person is told only that it did not start.
      if (isUnanswered(error)) error.step = this.init === undefined ? 'initialize' : this.sessionId === undefined ? 'session/new' : 'its DSH tools'
      // An agent that dies at its start closes its output a moment before its exit is
      // reported, and the closed connection says nothing of why. Its exit does (the code and
      // what it wrote), so that is the failure when it follows at once. A deadline or a Stop
      // is its own reason and waits for nothing.
      let reason = error
      if (!isUnanswered(error) && !isStopped(error) && this.exited === undefined && (this.child?.stdout?.readableEnded || this.child?.stdout?.destroyed)) {
        let timer
        const exit = await Promise.race([this.gone?.catch(left => left), new Promise((resolve) => { timer = setTimeout(resolve, EXIT_GRACE_MS) })].filter(Boolean))
        clearTimeout(timer)
        if (exit !== undefined) reason = exit
      }
      this.dispose()
      throw reason
    } finally {
      this.letGo()
    }
    return this
  }

  /**
   * Bring back the native session `spec.continuity` names, the way the agent advertised and the
   * route allows (`continuity.methods`): `session/resume` restores its context with no replay;
   * `session/load` replays its history, which is quarantined here: no replayed text, call or
   * plan reaches DSH, a replayed call's id is retired, and a permission asked meanwhile is
   * cancelled unseen. Answers the agent's answer, or undefined to open a new session: when
   * nothing fits or the agent refused with a JSON-RPC error. A request it never answers, or an
   * exit, is thrown: the caller ends this process and starts a fresh one (`held`'s rule).
   * `this.continuity` says what happened, for the log and the chat's binding (and keeps the
   * agent's own refusal text in memory for diagnostics; do not log `message` raw without redaction).
   */
  async reattach({ cwd, mcpServers }) {
    const want = this.spec.continuity
    if (want === undefined) return undefined
    const method = reattachMethodOf(this.init?.agentCapabilities, want.methods)
    if (method === undefined) {
      this.continuity = { outcome: 'fresh', reason: 'not-advertised' }
      return undefined
    }
    this.sessionId = want.sessionId
    if (method === 'load') this.quarantine = { sessionId: want.sessionId, updates: 0, permissions: 0, tools: new Set() }
    // The same session switches as `session/new` sends (`sessionMeta`: Claude Code's
    // `disableBuiltInTools`): a session taken back without them offers the CLI's own tools
    // beside the bridge (measured on claude-agent-acp 0.113.0, test/real-backend.test.js).
    const { sessionMeta } = this.spec
    const params = { sessionId: want.sessionId, cwd, mcpServers, ...(this.systemPrompt === undefined ? {} : { systemPrompt: this.systemPrompt }), ...(sessionMeta === undefined ? {} : { _meta: sessionMeta }) }
    try {
      const answer = await (method === 'load' ? this.conn.loadSession(params) : this.conn.resumeSession(params))
      // The session's plans as the chat last showed them (the adapter reads them from the chat's
      // records of this native session), so a later update or removal of one finds it. A loaded
      // session's replayed plans stay quarantined: these come from the chat, not the replay.
      for (const plan of want.plans ?? []) this.plans.take(plan)
      this.continuity = { outcome: method === 'load' ? 'loaded' : 'resumed', method, ...(method === 'load' ? { replayed: this.quarantine.updates, permissions: this.quarantine.permissions } : {}) }
      return answer ?? {}
    } catch (error) {
      this.sessionId = undefined
      if (Number.isInteger(error?.code)) {
        this.continuity = {
          outcome: 'fresh',
          reason: 'refused',
          method,
          code: error.code,
          ...(typeof error?.message === 'string' && error.message !== ''
            ? { message: error.message.slice(0, 300) }
            : {}),
        }
        return undefined
      }
      this.continuity = { outcome: 'failed', method, reason: 'no-answer' }
      throw error
    } finally {
      const quarantine = this.quarantine
      this.quarantine = undefined
      for (const id of quarantine?.tools ?? []) {
        this.tools.set(id, retiredTool({ id, status: 'completed', listeners: new Set() }))
        this.retired.add(id)
      }
    }
  }

  /**
   * Replace this ACP session with a fork that carries the same conversation and the new server
   * set, then close the source session: `acp-codex` ignores `tools/list_changed` and a new server
   * list on resume, so this is how its tool set follows a preset or level change. Both bridges
   * are the plugin's to end; the source's credential is revoked by the caller. Each request
   * has its deadline, and a close nobody answers is left like one that fails. The turn's Stop
   * comes from the caller, which holds the whole fork (`held` with the signal and no deadline).
   * @param {{ cwd: string, mcpServers: any[] }} options
   * @returns {Promise<string>} the forked session id
   */
  async fork({ cwd, mcpServers }) {
    if (typeof this.conn.forkSession !== 'function') throw new Error('it cannot fork its session')
    const source = this.sessionId
    const resolvedServers = serversFor(this.init, mcpServers)
    const answer = await this.held(() => this.conn.forkSession({
      sessionId: source, cwd, mcpServers: resolvedServers,
      ...(this.systemPrompt === undefined ? {} : { systemPrompt: this.systemPrompt }),
    }))
    this.sessionId = answer.sessionId
    this.modelProof = undefined
    this.reportedModel = undefined
    if (answer.modes !== undefined && answer.modes !== null) this.modes = answer.modes
    if (Array.isArray(answer.configOptions) || answer.models) {
      this.takeOptions(answer.configOptions ?? [], answer.models, modelStateOf(this.options))
    }
    await this.closeReplacedSession(source)
    await this.spec.onReady?.(this)
    return this.sessionId
  }

  // A fork retains provider context. A fresh session can take the conversation
  // back from DSH without carrying discovery data from the retired session.
  async renew({ cwd, mcpServers }) {
    const source = this.sessionId
    const { sessionMeta } = this.spec
    const resolvedServers = serversFor(this.init, mcpServers)
    const answer = await this.held(() => this.conn.newSession({
      cwd, mcpServers: resolvedServers,
      ...(sessionMeta === undefined ? {} : { _meta: sessionMeta }),
      ...(this.systemPrompt === undefined ? {} : { systemPrompt: this.systemPrompt }),
    }))
    this.sessionId = answer.sessionId
    this.modelProof = undefined
    this.modes = answer.modes
    this.takeOptions(answer.configOptions ?? [], answer.models)
    this.startModel = optionOf(this.options, 'model')?.currentValue
    this.identityPreamble = this.sessionPreamble
    this.preambleOutcome = undefined
    this.promptEnded = undefined
    await this.closeReplacedSession(source)
    await this.spec.onReady?.(this)
    return this.sessionId
  }

  async closeReplacedSession(source) {
    for (const tool of this.tools.values()) tool.permission?.answer(CANCELLED)
    this.tools.clear()
    this.turn.clear()
    this.retired.clear()
    // The fork's source is closed by us: the spike did not show the fork closing it, and a
    // Session must never hold two bridges.
    try {
      if (typeof this.conn.closeSession === 'function') {
        await this.held(() => this.conn.closeSession({ sessionId: source }))
      }
    } catch {
      // A source session that will not close still ends with this process, which is disposed
      // with the fork's Session.
    }
  }

  // Each request the agent has yet to answer holds the event loop; the last answer lets it go.
  holdOn() {
    this.holds = (this.holds ?? 0) + 1
    this.hold ??= setInterval(() => {}, 1 << 30)
  }
  letGo(all = false) {
    this.holds = all ? 0 : Math.max(0, (this.holds ?? 0) - 1)
    if (this.holds > 0) return
    clearInterval(this.hold)
    this.hold = undefined
  }
  /**
   * One request to the agent, or a few of them as one piece of work. It is never waited for
   * longer than the agent's process lives (`gone`), than the turn it is for (`signal`, the
   * person's Stop) or than its deadline (`ms`, REQUEST_MS unless said; 0 for work whose own
   * requests each have one). The wait that ends first is the error: `isUnanswered`, `isStopped`
   * or the exit. A request cannot be taken back and the agent may still act on it, so a caller
   * that gets one of the first two ends the run (`dispose`) rather than ask it anything else.
   * @param {() => Promise<any>} work
   * @param {{ ms?: number, signal?: AbortSignal, what?: string }} [options]
   */
  async held(work, { ms = this.requestMs, signal, what } = {}) {
    this.holdOn()
    let timer
    let onAbort
    try {
      if (signal?.aborted) throw stopped(what)
      const waits = [work()]
      if (this.gone !== undefined) waits.push(this.gone)
      if (ms > 0) {
        waits.push(new Promise((_, fail) => {
          // The hold above keeps the event loop for it; a run disposed meanwhile does not.
          timer = this.timers.setTimeout(() => fail(unanswered(what, ms)), ms)
          timer.unref?.()
        }))
      }
      if (signal !== undefined) {
        waits.push(new Promise((_, fail) => {
          onAbort = () => fail(stopped(what))
          signal.addEventListener('abort', onAbort, { once: true })
        }))
      }
      return await Promise.race(waits)
    } finally {
      this.timers.clearTimeout(timer)
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
      this.letGo()
    }
  }

  // A disposed run is over at once, though its process may take a moment to exit.
  get alive() { return this.child !== undefined && this.exited === undefined && this.disposed !== true }
  // Whether it can still be asked anything: alive, and neither its output, its connection nor
  // the process itself ('error') has failed. Those come a moment before its exit is reported.
  get reachable() {
    if (!this.alive || this.childError !== undefined) return false
    const output = this.child.stdout
    if (output?.readableEnded || output?.destroyed) return false
    return this.conn?.connection?.signal?.aborted !== true
  }
  get busy() { return this.prompting !== undefined }

  push(event) {
    const waiter = this.waiters.shift()
    if (waiter) waiter(event)
    else this.queue.push(event)
  }

  /** The next event the agent sent: text, thought, tool (first sight of a call), end, error. */
  next(signal) {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift())
    return new Promise((resolve) => {
      const onAbort = () => {
        this.waiters = this.waiters.filter(waiter => waiter !== take)
        resolve({ type: 'aborted' })
      }
      const take = (event) => {
        signal?.removeEventListener('abort', onAbort)
        resolve(event)
      }
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(take)
    })
  }

  prompt(prompt, onDelivered, signal) {
    if (this.busy) throw new Error(`${this.spec.name} is still answering`)
    this.queue = []
    // Suggestions sent after the last prompt ended were for the message the person has now
    // written: they are not shown after this one.
    this.rows.delete('suggestions')
    this.promptSkillRefusals = new Set()
    this.reviews = { denied: 0, inRow: 0, last: undefined, after: false }
    // Stopgap for Hermes' repeated body and status footer (hermes-reply.js).
    this.hermesReply = this.spec.provider === 'acp-hermes' ? new HermesReply(this.spec.cwd) : undefined
    this.promptEnded = false
    this.forbiddenToolSeen = false
    this.cancelled = false
    this.historyPrompt = this.spec.skillTools?.has(HISTORY_TOOL_NAME) ? new AbortController() : undefined
    const history = this.historyPrompt?.signal
    this.historySignal = history && signal ? AbortSignal.any([history, signal]) : history
    this.onPromptDelivered = onDelivered
    // The calls of the prompts before this one are over for DSH too: their cards ran in turns
    // that have ended, and a call already known never gets a second card. A question for one
    // has nobody left to answer it (onPermission); one still stored is withdrawn here.
    for (const id of this.turn) {
      const tool = this.tools.get(id)
      if (tool === undefined) continue
      tool.unanswerable = true
      tool.permission?.answer(CANCELLED)
      // A mirror body may still hold the old object while it saves its result.
      this.tools.set(id, retiredTool(tool))
      this.retired.add(id)
    }
    this.turn = new Set()
    // An update for an ordinary call more than 1024 calls old is treated as new.
    while (this.retired.size > RETIRED_MAX) {
      const id = this.retired.values().next().value
      this.retired.delete(id)
      // A restricted call ID must not regain authority when its ordinary history ages out.
      if (!this.tools.get(id)?.restrictedIdentity) this.tools.delete(id)
    }
    this.holdOn()
    const carried = this.identityPreamble !== undefined
    if (carried) {
      prompt = [{ type: 'text', text: this.identityPreamble }, ...prompt]
      this.identityPreamble = undefined
    }
    this.promptUsage = undefined
    const ordinal = ++this.prompts
    const nativeSessionId = this.sessionId
    // What the adapter says of this prompt for its usage record (the model it runs on), kept with
    // it whatever the next prompt says.
    const meta = this.promptMeta ?? {}
    const sink = this.promptSink
    this.promptMeta = undefined
    this.promptSink = undefined
    const run = this.conn.prompt({ sessionId: this.sessionId, prompt })
    this.prompting = Promise.race([run, ...(this.gone ? [this.gone] : [])]).then(
      result => {
        if (result?.stopReason !== 'cancelled' && !this.cancelled) this.confirmPromptDelivery()
        if (carried) {
          this.preambleOutcome = result?.stopReason !== 'cancelled' && !this.cancelled
            ? 'delivered' : 'unsure'
        }
        // Read by the adapter at this end, once per prompt: its native session and ordinal are
        // the key a replay or a reconnect cannot repeat.
        try { this.spec.onPromptSettled?.(ordinal, result?.stopReason !== 'cancelled' || this.cancelled) } catch {}
        const reported = promptUsageOf(result?.usage, this.spec.provider)
        // Recorded as it settles, whether or not DSH reads this end (a Stop, a held or archived
        // chat, a mirror DSH never continues): a prompt the agent got, or one it reported counts
        // for. A bare cancellation the agent answered nothing else to is no sign it got one, and
        // has no usage, not even for the chat's notice.
        if (this.deliveredOrdinal === ordinal || reported.completeness !== 'absent') {
          this.promptUsage = { nativeSessionId, ordinal, ...meta, ...reported, ...(this.context === undefined ? {} : { context: this.context }) }
          this.recordUsage(this.promptUsage, sink)
        }
        return this.endPrompt({ type: 'end', stopReason: result?.stopReason ?? 'end_turn' })
      },
      error => {
        if (carried) this.preambleOutcome = 'unsure'
        // An error the agent answered ends its prompt; an exit leaves it unknown (continuity.js).
        try { this.spec.onPromptSettled?.(ordinal, Number.isInteger(error?.code)) } catch {}
        // A prompt the agent got before it failed (or exited) is recorded too, with no counts.
        if (this.deliveredOrdinal === ordinal) this.recordUsage({ nativeSessionId, ordinal, ...meta, ...promptUsageOf(undefined, this.spec.provider) }, sink)
        return this.endPrompt({
          type: 'error', message: error?.message ?? String(error),
          ...(error?.code === undefined ? {} : { code: error.code }),
          ...(this.exited === undefined && usageLimitOf(this.spec.provider, error)
            ? { usageLimit: true } : {}),
        })
      },
    )
    return this.prompting
  }

  endPrompt(event) {
    this.historyPrompt?.abort()
    this.historySignal = undefined
    this.onPromptDelivered = undefined
    this.prompting = undefined
    // From here to the next prompt, a call seen for the first time gets no card (seeTool).
    this.promptEnded = true
    this.letGo()
    // A call the agent never closed is over with its turn; a question it never got an answer to is withdrawn.
    for (const id of this.turn) {
      const tool = this.tools.get(id)
      if (tool === undefined) continue
      tool.permission?.answer({ outcome: { outcome: 'cancelled' } })
      if (!TERMINAL.has(tool.status)) this.changeTool(tool, { status: tool.status === 'pending' ? 'failed' : 'completed', ended: true })
    }
    // Hermes' held repeated body and footer: dropped at a normal end; at a failure or exit only
    // the footer goes.
    const hermes = this.hermesReply
    this.hermesReply = undefined
    for (const held of (event.type === 'end' ? hermes?.end() : hermes?.stop()) ?? []) this.push(held)
    this.push(event)
  }

  // One usage record per prompt the agent got (#2229), written by the adapter (`onPromptUsage`).
  // `sink` is the chat the prompt was sent in, which may have been replaced since.
  recordUsage(usage, sink) {
    try { this.spec.onPromptUsage?.(usage, sink) } catch {}
  }

  confirmPromptDelivery() {
    // The agent answered the open prompt (text, a thought, a tool call, or a result that is not
    // a cancellation): it got it, so it has a usage record, with counts or none.
    if (this.prompting !== undefined) this.deliveredOrdinal = this.prompts
    const delivered = this.onPromptDelivered
    this.onPromptDelivered = undefined
    delivered?.()
  }

  /**
   * Switch the agent's own permission mode to the first of `modeIds` it offers (most wanted
   * first, the strict one last). One it lacks falls back to the next; when it offers none of
   * them, not even the strict one, the turn fails rather than run in whatever mode the agent
   * started in (the person's own default, which may let calls through unasked).
   * A launch with `modesOptional` can proceed when the session advertises no modes at all.
   * @param {string | string[] | undefined} modeIds
   * @param {{ signal?: AbortSignal }} [options] the turn's Stop
   */
  async setMode(modeIds, { signal, force = false } = {}) {
    if (modeIds === undefined) return
    const wanted = [modeIds].flat()
    const offered = new Set((this.modes?.availableModes ?? []).map(mode => mode.id))
    const modeId = wanted.find(id => offered.has(id))
    try { this.spec.onMode?.({ wanted, offered: [...offered], chosen: modeId }) } catch {}
    if (modeId === undefined && offered.size === 0 && this.spec.modesOptional === true) return
    if (modeId === undefined) throw new Error(`it offers none of the modes ${wanted.join(', ')} (it offers ${[...offered].join(', ') || 'no modes'})`)
    if (!force && this.forceMode !== true && this.modes?.currentModeId === modeId) return
    const answer = await this.held(() => this.conn.setSessionMode({ sessionId: this.sessionId, modeId }), { signal, what: 'taking its permission mode' })
    const reattached = this.continuity?.outcome === 'resumed' || this.continuity?.outcome === 'loaded'
    if (typeof answer?.sessionId === 'string' && answer.sessionId !== '' && !reattached) {
      this.sessionId = answer.sessionId
    }
    this.modes = { ...this.modes, currentModeId: modeId }
    this.forceMode = false
  }

  takeOptions(options, models, fallback, { configSeq, configStale = false, mergedReply = false } = {}) {
    if (configStale) return
    if (!mergedReply && configSeq !== undefined && this.lastAppliedConfigSeq !== undefined && configSeq < this.lastAppliedConfigSeq) {
      return
    }
    if (configSeq !== undefined) {
      this.lastAppliedConfigSeq = Math.max(this.lastAppliedConfigSeq ?? 0, configSeq)
    }
    const incoming = Array.isArray(options) ? options : []
    const nextOptions = incoming.length > 0 && Array.isArray(this.options) && !isCompleteConfigSnapshot(incoming)
      ? mergeConfigOptions(this.options, incoming, { complete: false })
      : incoming
    const option = optionOf(nextOptions, 'model')
    const reported = option ?? optionOf(withModels([], models), 'model')
    // The legacy session model list can be separate from an effort option update.
    if (reported || models !== undefined || !fallback || this.reportedModel?.id !== MODEL_STATE) {
      this.reportedModel = reported
    }
    this.options = withModels(nextOptions, models ?? fallback)
    if (this.modelProof && !this.confirmsModel(this.modelProof)) this.modelProof = undefined
  }

  confirmsModel({ wire, pin }) {
    const pinned = pinOf(pin)
    const confirms = option => option?.currentValue === wire && (pinned
      ? pinWire(valuesOf(option), pinned) === wire
      : valuesOf(option).filter(choice => choice.value === wire).length === 1)
    return confirms(this.reportedModel) && confirms(this.option('model'))
  }

  bindModel(model, wire, pin) {
    const proof = { session: this.sessionId, model, wire, pin }
    if (wire !== undefined && this.confirmsModel(proof)) this.modelProof = proof
  }

  acknowledgedModel() {
    const proof = this.modelProof
    if (!proof || proof.session !== this.sessionId || !this.confirmsModel(proof)) return undefined
    return proof.model
  }

  /** The agent's own option of `category` (`model`, `thought_level`), as it last said. */
  option(category) {
    return optionOf(this.options, category)
  }

  /**
   * Set the agent's option of `category` to `value`, one of the values it offers. One it does
   * not offer fails, naming those it does: the turn then fails rather than run on another model
   * or effort than the person chose.
   * @param {string} category
   * @param {string} value
   * @param {{ signal?: AbortSignal, requireReported?: boolean }} [options]
   */
  async setOption(category, value, { signal, requireReported = false } = {}) {
    const option = this.option(category)
    if (option === undefined) throw new Error(`it has no ${category} setting`)
    const values = valuesOf(option)
    if (!values.some(choice => choice.value === value)) throw new Error(`it offers no ${category} ${value} (it offers ${values.map(choice => choice.value).join(', ') || 'none'})`)
    if (option.currentValue === value && (!requireReported || this.reportedModel?.currentValue === value)) return
    if (category === 'model') {
      this.reportedModel = undefined
      this.modelProof = undefined
    }
    if (option.id === MODEL_STATE) {
      // The session's own model list (`session/set_model`), for an agent with no model option.
      const params = { sessionId: this.sessionId, modelId: value }
      let answer
      try {
        answer = await this.held(() => this.conn.setSessionModel(params), { signal, what: `taking its ${category}` })
      } catch (error) {
        // A request nobody answered, or one the turn's Stop ended, goes up as it is: the turn
        // ends the session on it (adapter.js `abandoned`), which a wrapped error would hide.
        if (isUnanswered(error) || isStopped(error)) throw error
        // An agent can list a model it then cannot resolve (seen with Hermes: "Internal error",
        // the reason only in the error's data). Say which model and why.
        throw this.optionRefusal(category, value, error, `it could not switch to ${value}: ${saidOf(error)}`)
      }
      if (Array.isArray(answer?.configOptions) || answer?.models) {
        this.takeOptions(answer.configOptions ?? [], answer.models, modelStateOf(this.options))
      } else if (!this.reportedModel) {
        this.options = this.options.map(other => (other.id === MODEL_STATE ? { ...other, currentValue: value } : other))
      }
      return
    }
    const readOrder = this.captureConfigOrder()
    const configSeq = ++this.nextConfigSeq
    let answer
    try {
      answer = await this.held(() => this.conn.setSessionConfigOption({ sessionId: this.sessionId, configId: option.id, value }), { signal, what: `taking its ${category}` })
    } catch (error) {
      if (isUnanswered(error) || isStopped(error)) throw error
      // claude-agent-acp rethrows Claude Code's own refusal (a used-up quota among them), which
      // the SDK answers as a bare "Internal error" with the words only in the error's data.
      throw this.optionRefusal(category, value, error, saidOf(error))
    }
    // The answer is the whole set: a new model may bring other efforts.
    if (Array.isArray(answer?.configOptions) || answer?.models) {
      const order = readOrder()
      const rawConfig = answer.configOptions ?? []
      const applied = rawConfig.length > 0 ? applyReplyConfig(this.options, rawConfig, order) : undefined
      const effectiveConfig = applied !== undefined ? applied.sessionConfig : rawConfig
      this.takeOptions(effectiveConfig, answer.models, modelStateOf(this.options), { configSeq, configStale: order.wholeStale, mergedReply: true })
    } else if (category !== 'model' || !this.reportedModel) {
      this.options = this.options.map(other => (other.id === option.id ? { ...other, currentValue: value } : other))
    }
  }

  /**
   * The error for an option the agent refused: what it said (agent-reason.js: cleaned, its raw data
   * kept only as the cause), the setting and value it refused, and, when it was the account's quota
   * (usage-limit.js), `usageLimit` with the agent's own words as `reason`.
   */
  optionRefusal(category, value, error, message) {
    const usageLimit = this.exited === undefined && usageLimitOf(this.spec.provider, error)
    return Object.assign(new Error(message, { cause: error }), {
      category, value,
      ...(error?.code === undefined ? {} : { code: error.code }),
      // The Claude SDK's own `rate_limit: ` label is no part of what Claude Code said.
      ...(usageLimit ? { usageLimit: true, reason: reasonOf(error)?.replace(/^rate_limit(?:_error)?: /, '') } : {}),
    })
  }

  canSteer() {
    return this.alive && this.busy && typeof this.conn?.steer === 'function'
  }

  async steer(prompt) {
    if (!this.canSteer()) return false
    return this.held(() => this.conn.steer({ sessionId: this.sessionId, prompt }), { what: 'steering' })
  }

  /**
   * Compact conversation history on the live ACP session when supported (`/compact` slash command
   * or `agy conversations compact <sessionId>`). Returns `true` if compaction started/succeeded.
   */
  async compact(signal) {
    if (!this.alive || this.sessionId === undefined || this.busy) return false
    if (typeof this.conn?.compact === 'function') {
      try {
        return await this.held(() => this.conn.compact({ sessionId: this.sessionId }), { signal, what: 'compacting conversation' })
      } catch {
        return false
      }
    }
    if (this.availableCommands.includes('compact')) {
      try {
        await this.held(() => this.conn.prompt({ sessionId: this.sessionId, prompt: [{ type: 'text', text: '/compact' }] }), { signal, what: 'compacting conversation' })
        return true
      } catch {
        return false
      }
    }
    if (this.spec.provider === 'acp-antigravity' || /(?:^|[/\\])agy(?:\.(?:exe|cmd|bat))?$/i.test(String(this.spec.command ?? ''))) {
      const args = ['conversations', 'compact', this.sessionId]
      const launch = process.platform === 'win32'
        ? launchCommand(this.spec.command, args, { platform: process.platform })
        : { file: this.spec.command, args }
      const result = await runProbeCommand(launch.file, launch.args, {
        signal,
        env: probeEnv(this.spec.env),
        cwd: this.spec.cwd,
        spawnOptions: launch.options,
      })
      return result.ok
    }
    return false
  }

  async cancel() {
    if (!this.busy || this.sessionId === undefined) return
    this.cancelled = true
    this.historyPrompt?.abort()
    await this.held(() => this.conn.cancel({ sessionId: this.sessionId })).catch(() => {})
  }

  stopTreeSnapshot() {
    const child = this.child
    const deps = snapshotBudget(this.treeDeps)
    if (!this.grouped || !supportsTree(deps.platform ?? process.platform)
      || child?.exitCode !== null || child?.signalCode !== null) return undefined
    if (!this.birth) this.birth = processBirth(child.pid, deps)
    return descendants(child.pid, this.birth, deps)
  }

  chatStopEvidence() {
    // The same tree snapshot will be used when adoption disposes this run. When the
    // platform cannot prove all survivors, only a completed live stop can clear it.
    const snapshot = this.chatStopSnapshot ??= this.stopTreeSnapshot()
    if (snapshot?.complete !== true) return undefined
    const group = this.child.pid
    return { group, detached: snapshot.records.filter(record => record.pgid !== group)
      .map(({ pid, birth }) => ({ pid, birth })) }
  }

  dispose() {
    if (this.disposed === true) return
    this.disposed = true
    this.historyPrompt?.abort()
    const child = this.child
    const snapshot = this.chatStopSnapshot ??= this.stopTreeSnapshot()
    if (snapshot) {
      this.detached = snapshot.records.filter(record => record.pgid !== child.pid)
      if (!snapshot.complete) {
        try {
          this.spec.onWarn?.('Could not read the whole Bot process tree; '
            + 'stopping known tools and checking the agent group for the rest.')
        } catch {}
      }
    }
    this.letGo(true)
    try { this.conn?.dispose?.() } catch {}
    for (const tool of this.tools.values()) tool.permission?.answer({ outcome: { outcome: 'cancelled' } })
    try { this.child?.stdin.end() } catch {}
    if (child && child.exitCode === null && child.signalCode === null) this.endTree()
    void releaseRun(this)
  }

  // Account changes wait for the group and the detached tools in the snapshot. Sending
  // SIGTERM alone is not proof that the old account stopped doing work.
  async stop() {
    this.dispose()
    const child = this.child
    if (!Number.isInteger(child?.pid) || child.pid <= 1) return
    const now = this.treeDeps?.now ?? Date.now
    const until = now() + 5000
    while (true) {
      let running = child.exitCode === null && child.signalCode === null
      if (this.grouped) {
        try { process.kill(-child.pid, 0); running = true } catch (error) {
          // Only ESRCH proves the group gone. EPERM means a member we may not signal (on macOS,
          // a zombie not yet reaped), so the wait goes on within the deadline.
          if (error.code === 'ESRCH') running = false
          else if (error.code === 'EPERM') running = true
          else throw new Error('The Bot process could not be stopped.')
        }
      }
      const states = this.grouped ? await treeStates(this.detached ?? [], this.treeDeps) : []
      const detachedGone = states.every(state => state === 'dead')
      if (!running && detachedGone) return
      if (now() >= until) throw new Error('The Bot process has not stopped. Try again.')
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }

  /**
   * End the agent and everything it started. A session that is over must leave nothing
   * running: an agent that ignored a cancel is usually stuck in a tool command, and that
   * command is its child or its child's child, which a signal to the agent alone would leave
   * working in the person's folder beside the next session. The whole process group is asked
   * to end, and what is left of it after KILL_AFTER_MS is killed; the agent's own exit does not
   * end that wait while any of the group is alive. Windows has no groups: the process tree is
   * killed there, at once. Detached tools found before disposal get the same signals, with
   * their births checked again. Tools reparented before that snapshot, including those left
   * by an agent that exits by itself, are not found. Birth checks cannot make a numeric kill
   * atomic against pid reuse; macOS births have only whole seconds.
   */
  endTree() {
    if (this.ending === true) return
    this.ending = true
    const child = this.child
    const running = child?.exitCode === null && child?.signalCode === null
    // No valid process id (never started, or 0/negative): never signal; before
    // nodejs/node#65054, child.kill() on a failed spawn calls kill(0, SIGTERM).
    if (!Number.isInteger(child?.pid) || child.pid <= 0) return
    // PID 1 must never be negated into -1 (all user processes).
    if (child.pid === 1) {
      try { child.kill?.('SIGTERM') } catch {}
      return
    }
    if (!this.grouped) {
      // taskkill walks the tree from the agent by parent id, so it runs only while the agent
      // is still there: Windows gives an ended process's id to the next one.
      if (!running) return
      try {
        execFile('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }, (error) => {
          if (error) try { child.kill('SIGKILL') } catch {}
        }).unref?.()
      } catch {
        try { child.kill('SIGKILL') } catch {}
      }
      return
    }
    // False once nobody is left in the group (the signal finds no process).
    const signal = (name) => {
      try {
        process.kill(-child.pid, name)
        return true
      } catch (error) {
        // EPERM means the group is still there; keep the SIGKILL timer.
        return error?.code === 'EPERM'
      }
    }
    if (!signal('SIGTERM')) {
      // No group to signal while the agent runs: it is ended alone rather than not at all.
      if (running) try { child.kill('SIGTERM') } catch {}
    } else {
      const timer = this.timers.setTimeout(() => signal('SIGKILL'), KILL_AFTER_MS)
      timer.unref?.()
      // Nothing left in the group: its id is free again.
      const settled = () => { if (!signal(0)) this.timers.clearTimeout(timer) }
      if (running) child.once('exit', settled)
    }
    // Each detached pass checks births asynchronously on macOS, with its own timeout.
    if (this.detached?.length) {
      const deps = { ...this.treeDeps, agentPgid: child.pid }
      const detachedTimer = this.timers.setTimeout(() => {
        void signalTree(this.detached, 'SIGKILL', deps)
      }, KILL_AFTER_MS)
      detachedTimer.unref?.()
      void signalTree(this.detached, 'SIGTERM', deps)
    }
  }

  // --- the agent's side of the conversation ---------------------------------------------

  /**
   * The native subagents this prompt started, as workers (workersOf): what the Bot team draws
   * under the Bot's row. The prompt's calls only, so a finished worker stays until the next
   * prompt. Read-only.
   */
  workers() {
    return workersOf(this.tools, this.turn)
  }

  ignored(what, payload) {
    // Rejected traffic still needs safety checks, without retaining it or making a card.
    try {
      if (payload !== undefined && this.tools.get(payload?.toolCallId)?.retired !== true) {
        this.markCall({ title: payload?.title ?? 'Tool', listeners: new Set() }, payload)
      }
    } catch {}
    try { this.spec.onRejected?.(what) } catch {}
    if (this.didIgnore) return
    this.didIgnore = true
    try { this.spec.onIgnored?.(`${this.spec.name} sent ${what} with no usable call id or for another session; such updates are ignored`) } catch {}
  }

  acceptsPermission(params) {
    if (!isToolId(params?.toolCall?.toolCallId)
      || (params.sessionId !== undefined && this.sessionId !== undefined && params.sessionId !== this.sessionId)) {
      this.ignored('a permission request', params?.toolCall)
      return false
    }
    return true
  }

  async onUpdate(update, sessionId) {
    const isTool = update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update'
    // A loaded session's history: counted, its calls retired, nothing shown or asked (reattach).
    if (this.quarantine !== undefined && (sessionId === undefined || sessionId === this.quarantine.sessionId)) {
      this.quarantine.updates += 1
      if (isTool && isToolId(update.toolCallId)) this.quarantine.tools.add(update.toolCallId)
      return
    }
    if (sessionId !== undefined && this.sessionId !== undefined && sessionId !== this.sessionId) {
      this.ignored('an update', isTool ? update : undefined)
      return
    }
    if (isTool) {
      if (!isToolId(update.toolCallId)) {
        this.ignored('a tool update', update)
        return
      }
      const known = this.tools.get(update.toolCallId)
      if (known?.retired === true) {
        if (this.checkSkillClaim(known, update) && known.skillOperation !== undefined && update.status !== undefined) {
          known.status = update.status
        }
        return
      }
    }
    const observedAt = isTool ? performance.now() : undefined
    let firstSight = false
    // Hermes text held back as a possible repeated body and footer is no footer when anything
    // shown comes after it (hermes-reply.js).
    if (this.hermesReply !== undefined && HERMES_BOUNDARY.has(update?.sessionUpdate)) {
      for (const event of this.hermesReply.flush({ toolCall: isTool })) this.push(event)
    }
    switch (update?.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = contentText(update.content)
        if (text) this.confirmPromptDelivery()
        if (text && this.reviews?.last) this.reviews.after = true
        if (text) {
          for (const event of this.hermesReply?.text(text) ?? [{ type: 'text', text }]) this.push(event)
        }
        break
      }
      case 'agent_thought_chunk': {
        const text = contentText(update.content)
        if (text) this.confirmPromptDelivery()
        if (text && this.reviews?.last) this.reviews.after = true
        if (text) this.hermesReply?.thought(text)
        if (text) this.push({ type: 'thought', text })
        break
      }
      case 'tool_call':
        firstSight = !this.tools.has(update.toolCallId)
        this.confirmPromptDelivery()
        if (this.seeTool(update, observedAt, sessionId) === undefined) return
        break
      case 'tool_call_update': {
        const known = this.tools.get(update.toolCallId)
        const tool = known ?? this.seeTool(update, observedAt, sessionId)
        // A call first seen in an update is the agent's answer, as a `tool_call` is.
        if (known === undefined && tool !== undefined) this.confirmPromptDelivery()
        if (tool !== undefined && !this.changeTool(tool, update, sessionId)) return
        break
      }
      case 'config_option_update':
        if (typeof sessionId === 'string' && sessionId === this.sessionId && (Array.isArray(update.configOptions) || update.models)) {
          const incoming = update.configOptions ?? []
          const complete = isCompleteConfigSnapshot(incoming)
          const seq = ++this.nextConfigSeq
          if (complete) this.configWholeGen = seq
          for (const opt of incoming) {
            const cat = configOptionKey(opt)
            if (cat !== undefined) this.configCatGens.set(cat, seq)
            if (cat === 'thought_level') {
              const model = currentModelOf(incoming) ?? optionOf(this.options, 'model')?.currentValue ?? ''
              this.configThoughtModelGens.set(model, seq)
            }
          }
          this.takeOptions(incoming, update.models, modelStateOf(this.options), { configSeq: seq })
        }
        break
      case 'current_mode_update':
        if (this.modes) this.modes = { ...this.modes, currentModeId: update.currentModeId }
        break
      case 'plan':
      case 'plan_update':
      case 'plan_removed': {
        if (typeof sessionId !== 'string' || sessionId !== this.sessionId) break
        const plan = planOf(update)
        if (plan === undefined) {
          try { this.spec.onUnreadPlan?.(update) } catch {}
          break
        }
        const change = this.plans.take(plan)
        // A plan the agent posts for the open prompt is its answer, as text or a tool call is, even
        // one the chat already shows (a replayed load's plans are quarantined before this); a
        // removal is one only when it removes a plan.
        if (update.sessionUpdate !== 'plan_removed' || change !== undefined) this.confirmPromptDelivery()
        if (change !== undefined) this.push({ type: 'plan', change, plans: this.plans.list() })
        break
      }
      case 'notice':
      case 'compaction_update':
      case 'compaction_summary_chunk':
      case 'session_message':
      case 'session_message_chunk':
      case 'available_commands_update':
        if (typeof sessionId === 'string' && sessionId === this.sessionId && Array.isArray(update.availableCommands)) {
          this.availableCommands = update.availableCommands.map(cmd => cmd?.name).filter(Boolean)
        }
        // fallthrough to record session row
      case 'prompt_suggestions_update':
      case 'subagent_update': {
        if (typeof sessionId !== 'string' || sessionId !== this.sessionId) break
        const row = this.sessionRows.take(update)
        if (row?.clear === true) this.rows.delete(row.key)
        else if (row !== undefined) {
          this.rows.delete(row.key)
          this.rows.set(row.key, row)
          while (this.rows.size > 50) this.rows.delete(this.rows.keys().next().value)
        }
        break
      }
      case 'usage_update': {
        if (typeof sessionId !== 'string' || sessionId !== this.sessionId) break
        const context = contextOf(update)
        if (context !== undefined) this.context = context
        // A context report for the open prompt is the agent at work on it: the prompt has a record
        // (and its notice), even when the agent is stopped before it says anything. Its occupancy
        // is never a token count.
        if (context !== undefined) this.confirmPromptDelivery()
        break
      }
      default:
        break
    }
    if (isTool && isToolId(sessionId) && sessionId === this.sessionId) {
      const tool = this.tools.get(update.toolCallId)
      if (tool !== undefined) observeTerminal(tool, update, sessionId, observedAt, {
        claude: this.spec.provider === 'acp-claude', firstSight,
      })
    }
  }

  /** The rows held since the last take, in the order they last changed. */
  takeRows() {
    const rows = [...this.rows.values()]
    this.rows.clear()
    return rows
  }

  /**
   * An agent's `elicitation/create`: asked of the person through the adapter (`onElicitation`,
   * DSH's question dialog), never answered for them. A loaded session's history, another
   * session's request, or nobody to ask is a cancel.
   */
  async onElicitation(params, signal) {
    if (this.quarantine !== undefined) return { action: 'cancel' }
    if (typeof params?.sessionId === 'string' && params.sessionId !== this.sessionId) return { action: 'cancel' }
    if (typeof this.spec.onElicitation !== 'function') return { action: 'cancel' }
    // A question the agent asks while its prompt is open is its answer, as text or a plan is.
    this.confirmPromptDelivery()
    try {
      const answer = await this.spec.onElicitation(params, signal)
      return answer?.action === 'accept' || answer?.action === 'decline' ? answer : { action: 'cancel' }
    } catch {
      return { action: 'cancel' }
    }
  }

  seeTool(update, observedAt = performance.now(), sessionId) {
    if (!isToolId(update?.toolCallId)) {
      this.ignored('a tool update', update)
      return undefined
    }
    const known = this.tools.get(update.toolCallId)
    if (known) return known.retired === true || this.changeTool(known, update, sessionId) ? known : undefined
    const identity = skillIdentity(this.spec, {}, update)
    if (this.spec.refuseTools === true && !verifiedSkill(identity)) {
      if (identity === 'conflict') this.retireRestrictedCall(update.toolCallId, update.status)
      this.forbidTool(update)
      return undefined
    }
    const agyClaim = this.currentHistoryPrompt(sessionId) ? agyHistoryClaim(this.spec, {}, update) : undefined
    if (agyClaim === 'conflict') {
      this.retireRestrictedCall(update.toolCallId, update.status)
      return undefined
    }
    if (this.reviews?.last) this.reviews.after = true
    const tool = { id: update.toolCallId, title: update.title ?? 'Tool', kind: update.kind ?? 'other', status: update.status ?? 'pending', content: update.content ?? [], locations: update.locations ?? [], rawInput: update.rawInput, rawOutput: update.rawOutput, listeners: new Set(), seenAt: Date.now(), observedAt }
    if (this.historySignal !== undefined && isToolId(sessionId) && sessionId === this.sessionId) {
      tool.originPrompt = this.historySignal
    }
    if (agyClaim === HISTORY_TOOL_NAME) {
      tool.agyHistoryClaim = true
      tool.restrictedIdentity = true
    }
    // A native subagent's call keeps the Agent/Task call it ran inside (workers()).
    const parent = parentToolOf(update)
    if (parent !== undefined && parent !== tool.id) tool.parent = parent
    // First seen after its prompt ended: its event lands behind the prompt's end, where no step
    // reads it, and the next prompt drops it. No card will ever ask its question.
    if (this.promptEnded === true) tool.unanswerable = true
    this.markCall(tool, update, sessionId)
    // Drift known at first sight, before its event is queued: the adapter reads the same mark
    // when it takes the event and makes no card for it. Drift found later is marked there
    // if the event is still queued; an existing card keeps its question for its body to ask.
    if (tool.drift === true) tool.unanswerable = true
    // Codex with its own tools off offers none, so a call that is not the bridge's (or one of
    // Codex's two MCP list readers) means the check missed one: it gets no card and no answer
    // but a refusal, and the adapter ends the session (codex-native.js).
    if (this.spec.nativeOff === true && !allowedOff(tool)) {
      tool.refused = 'rejected'
      tool.unanswerable = true
      try { this.spec.onNativeOffCall?.(tool) } catch {}
    }
    this.tools.set(tool.id, tool)
    this.turn.add(tool.id)
    this.push({ type: 'tool', id: tool.id })
    return tool
  }

  /** What an update says the call is: its structured name, whether it is MCP, the bridge's. */
  markCall(tool, update, sessionId) {
    if (this.spec.provider === 'acp-grok') {
      const meta = update?._meta?.['x.ai/tool']
      if (meta !== null && typeof meta === 'object') {
        tool.imageTool = meta.namespace === 'grok_build' && (meta.name === 'image_gen' || meta.name === 'image_edit')
      }
    }
    if (this.spec.skillBridge) {
      const identity = skillIdentity(this.spec, tool, update)
      tool.skillConflict ||= identity === 'conflict'
      tool.skillBridge = !tool.skillConflict && verifiedSkill(identity)
      if (this.spec.skillTools?.has(HISTORY_TOOL_NAME) && (tool.skillBridge || tool.skillConflict)) {
        tool.restrictedIdentity = true
      }
      if (tool.skillBridge && tool.skillOperation === undefined) {
        tool.skillOperation = identity
        if (tool.originPrompt !== undefined && tool.originPrompt === this.historySignal && sessionId === this.sessionId) {
          tool.skillPrompt = tool.originPrompt
          tool.skillSession = sessionId
          tool.skillAbort = new AbortController()
        }
      }
    }
    const name = structuredNameOf(update)
    if (name !== undefined) tool.structuredName = name
    const rawServer = typeof update?.rawInput?.server === 'string'
      ? update.rawInput.server
      : typeof update?.rawInput?.serverName === 'string'
        ? update.rawInput.serverName
        : undefined
    const server = this.spec.agyServer ?? BRIDGE_NAME
    if (update?._meta?.is_mcp_tool_call === true) {
      tool.mcp = true
      if (rawServer !== undefined) tool.mcpServer = rawServer
    }
    if (tool.structuredName !== undefined && (tool.structuredName.startsWith('mcp__')
      || (this.spec.provider === 'acp-antigravity' && tool.structuredName.startsWith(`mcp_${server}_`)))) {
      tool.mcp = true
    }
    const rawMismatch = rawServer !== undefined && rawServer !== server
    if (!rawMismatch && isBridgeName(tool.structuredName, { server, mcpServer: tool.mcpServer, provider: this.spec.provider })) {
      tool.bridge = true
    } else {
      delete tool.bridge
    }
    if (tool.noted !== true && (tool.structuredName !== undefined || tool.mcp === true)) {
      tool.noted = true
      try {
        this.spec.onToolCall?.(tool)
      } catch {
        // Drift handling is the plugin's, not the run's: a throw must not stop the agent's call.
      }
    }
  }

  forbidTool(update) {
    if (this.forbiddenToolSeen) return
    this.forbiddenToolSeen = true
    this.spec.onForbiddenTool?.(update)
  }

  retireRestrictedCall(id, status) {
    if (!this.spec.skillTools?.has(HISTORY_TOOL_NAME)) return
    const known = this.tools.get(id)
    if (known !== undefined) {
      known.restrictedIdentity = true
      known.unanswerable = true
      this.conflictSkill(known)
      return
    }
    this.tools.set(id, {
      id, skillConflict: true, skillBridge: false, restrictedIdentity: true, unanswerable: true,
      status: status ?? 'pending', listeners: new Set(),
    })
    this.turn.add(id)
  }

  restrictedCall(callId, operation, prompt, { refused = false } = {}) {
    if (!isToolId(callId) || prompt === undefined || prompt.aborted || prompt !== this.historySignal) return
    if (refused) {
      this.retireRestrictedCall(callId)
      return
    }
    const tool = this.tools.get(callId)
    if (tool?.skillPrompt !== prompt || tool.skillSession !== this.sessionId || tool.retired || tool.skillConflict) return
    if (tool.skillOperation !== operation) {
      this.conflictSkill(tool)
      return
    }
    return tool
  }

  restrictedClaim(callId, operation) {
    const tool = this.tools.get(callId)
    if (tool === undefined) return 'unknown'
    if (tool.retired === true) return 'retired'
    if (operation !== undefined && tool.skillOperation !== undefined && tool.skillOperation !== operation) {
      this.conflictSkill(tool)
    }
    return tool.skillConflict === true ? 'conflict' : 'live'
  }

  currentHistoryPrompt(sessionId) {
    return this.busy && !this.cancelled && !this.disposed && isToolId(sessionId) && sessionId === this.sessionId &&
      this.historySignal !== undefined && !this.historySignal.aborted
  }

  conflictSkill(tool) {
    tool.skillConflict = true
    tool.skillBridge = false
    tool.skillAbort?.abort()
  }

  checkSkillClaim(tool, update, notify = true) {
    const agyTitle = tool.agyHistoryClaim === true ? agyHistoryTitle(this.spec) : update.title ?? tool.title
    if (agyHistoryClaim(this.spec, tool, update, agyTitle) === 'conflict') {
      this.retireRestrictedCall(tool.id, update.status)
      return false
    }
    if (skillIdentity(this.spec, tool, update) !== 'conflict') return true
    this.conflictSkill(tool)
    if (notify && this.spec.refuseTools === true) this.forbidTool(update)
    return false
  }

  changeTool(tool, update, sessionId, permission) {
    if (!this.checkSkillClaim(tool, update) && (tool.skillOperation !== undefined || this.spec.refuseTools === true)) return false
    if (permission !== undefined) vetoClaudeTerminalIdentity(tool, update, permission)
    // A command's output, for a client with no terminal of its own (Zed's terminal_output
    // extension, which codex-acp sends): kept as the call's output.
    const chunk = update._meta?.terminal_output?.data
    if (typeof chunk === 'string') tool.output = (tool.output ?? '') + chunk
    for (const key of ['title', 'kind', 'status', 'content', 'locations', 'rawInput', 'rawOutput', 'ended']) {
      if (update[key] !== undefined && update[key] !== null) tool[key] = update[key]
    }
    // The link can come on a later update only (a streamed refinement or the result).
    const parent = parentToolOf(update)
    if (parent !== undefined && parent !== tool.id) {
      if (typeof tool.parent === 'string' && tool.parent !== parent) tool.parentConflict = true
      tool.parent = parent
    }
    const status = tool.rawOutput?.review?.status
    if (this.reviews && tool.id.startsWith('guardian_assessment:') && typeof status === 'string' && !tool.reviewed) {
      tool.reviewed = true
      if (status === 'denied') { this.reviews.denied++; this.reviews.inRow++ }
      if (status === 'approved') this.reviews.inRow = 0
      this.reviews.last = status
      this.reviews.after = false
    }
    this.markCall(tool, update, sessionId)
    for (const listener of tool.listeners) listener()
    return true
  }

  /**
   * DSH refused or cancelled the mirror call of the agent's tool `id` before its body ran, so
   * nothing there will answer the agent's question for it: answer it here, with the agent's own
   * reject option, or as cancelled when the call was stopped. A question that comes later gets
   * the same answer (onPermission). It only ever refuses.
   * @param {string} id
   * @param {boolean} cancelled
   */
  refuse(id, cancelled) {
    const tool = this.tools.get(id)
    if (tool === undefined) return
    tool.refused = cancelled ? 'cancelled' : 'rejected'
    const permission = tool.permission
    permission?.answer(refusal(tool.refused, permission.options))
  }

  refuseUnavailableSkill(tool) {
    if (this.spec.provider !== 'acp-claude' || tool.retired === true || tool.structuredName !== 'Skill' ||
        tool.mcp === true || tool.mcpServer !== undefined ||
        !this.promptSkillRefusals?.has(tool.rawInput?.skill)) return false
    this.refuse(tool.id, false)
    return true
  }

  /**
   * A skipped fork MCP call has no mirror to answer its question. An unanswerable question is
   * cancelled first. The bridge server's call gets `allow_once` when offered and is cancelled
   * otherwise. Answering `allow_always` would let the agent record a standing rule nobody
   * approved (RFC 0039). The bridge's own `approval/request` is the person's dialog. Other
   * servers get the agent's reject option, or are cancelled when none is offered.
   */
  answerSkippedMcp(tool, options) {
    if (tool.skillConflict || this.spec.dshTools !== true || this.spec.refresh !== 'fork' || tool.mcp !== true) return undefined
    const answerFor = (choices) => {
      if (tool.unanswerable === true) return CANCELLED
      if (tool.mcpServer !== BRIDGE_NAME) return refusal('rejected', choices)
      const once = choices.find(option => option.kind === 'allow_once')
      return once === undefined ? CANCELLED : { outcome: { outcome: 'selected', optionId: once.optionId } }
    }
    // A question already stored is answered from its own options, a new one (`options`) from its own.
    const stored = tool.permission
    if (stored !== undefined) stored.answer(answerFor(stored.options ?? []))
    const answer = answerFor(options ?? stored?.options ?? [])
    // Refused with no dialog: the log says so, once per question answered.
    if (tool.unanswerable !== true && tool.mcpServer !== BRIDGE_NAME && (stored !== undefined || options !== undefined)) {
      try { this.spec.onRefusedMcp?.(tool) } catch {}
    }
    return answer
  }

  /**
   * @param {any} params the agent's `session/request_permission`
   * @param {AbortSignal} [signal] aborts when the agent withdraws the request (`$/cancel_request`)
   */
  onPermission(params, signal) {
    if (this.quarantine !== undefined) {
      this.quarantine.permissions += 1
      return Promise.resolve(CANCELLED)
    }
    if (!this.acceptsPermission(params)) return Promise.resolve(CANCELLED)
    const { toolCall } = params
    const known = this.tools.get(toolCall.toolCallId)
    const identity = skillIdentity(this.spec, known ?? {}, toolCall)
    if (known) this.checkSkillClaim(known, toolCall, false)
    if (this.spec.refuseTools === true && (known?.skillConflict || !verifiedSkill(identity))) {
      // Status-only requests carry no new operation claim.
      const { server, serverName, tool, toolName } = toolCall.rawInput ?? {}
      const explicitOperation = structuredNameOf(toolCall) !== undefined ||
        (isToolId(server) && isToolId(tool)) || (isToolId(serverName) && isToolId(toolName))
      if ((!known && identity === 'conflict') ||
          (explicitOperation && this.sessionId !== undefined && params.sessionId === this.sessionId)) {
        this.retireRestrictedCall(toolCall.toolCallId, toolCall.status)
      }
      return Promise.resolve(refusal('rejected', params.options ?? []))
    }
    const agyClaim = this.currentHistoryPrompt(params.sessionId) ? agyHistoryClaim(this.spec, known ?? {}, toolCall) : undefined
    if (agyClaim === 'conflict') {
      this.retireRestrictedCall(toolCall.toolCallId, toolCall.status)
      return Promise.resolve(refusal('rejected', params.options ?? []))
    }
    const tool = known ?? this.seeTool({ status: 'pending', ...params.toolCall }, undefined, params.sessionId)
    if (tool === undefined) return Promise.resolve(CANCELLED)
    // A run that is never prompted (`spec.turnless`: the catalog probe) has no turn whose card
    // could ask this (Hermes asks before a guarded model pick): it is answered cancelled at
    // once, as a question nobody will answer is below, not left until a request wait ends it.
    if (this.spec.turnless === true && this.promptEnded === undefined) {
      tool.unanswerable = true
      this.turnlessCancels += 1
      return Promise.resolve(CANCELLED)
    }
    // A call first seen in its permission request is the agent's answer, as a `tool_call` is.
    if (known === undefined) this.confirmPromptDelivery()
    // The question's own title ("Run command?") names the question, not the call the card shows.
    const { title, ...details } = params.toolCall ?? {}
    if (tool.retired !== true && identity !== 'conflict') {
      this.changeTool(tool, { ...details, status: undefined }, params.sessionId, params)
    }
    const agyHistory = agyClaim === HISTORY_TOOL_NAME && tool.originPrompt === this.historySignal &&
      !tool.retired && !tool.skillConflict && !tool.unanswerable && !tool.mirrored && tool.refused === undefined
    if (agyHistory) {
      tool.agyHistoryClaim = true
      tool.restrictedIdentity = true
    }
    if (tool.restrictedIdentity && !agyHistory && (!this.busy || this.cancelled || this.disposed ||
        params.sessionId !== this.sessionId || !this.restrictedCall(tool.id, tool.skillOperation, this.historySignal))) {
      return Promise.resolve(CANCELLED)
    }
    // The queued tool event is read after this synchronous handler: mark standalone approvals
    // before the adapter can turn one into a mirror card.
    if (identity !== 'conflict' && params._meta?.is_mcp_tool_approval === true) {
      tool.mcp = true
      if (typeof params.toolCall?.rawInput?.serverName === 'string') tool.mcpServer = params.toolCall.rawInput.serverName
      else if (typeof params.toolCall?.rawInput?.server === 'string') tool.mcpServer = params.toolCall.rawInput.server
    }
    const permServer = this.spec.agyServer ?? BRIDGE_NAME
    const permRawServer = typeof params.toolCall?.rawInput?.server === 'string'
      ? params.toolCall.rawInput.server
      : typeof params.toolCall?.rawInput?.serverName === 'string'
        ? params.toolCall.rawInput.serverName
        : undefined
    if (tool.bridge === true && (
      (permRawServer !== undefined && permRawServer !== permServer)
      || !isBridgeName(tool.structuredName, {
        server: permServer, mcpServer: tool.mcpServer, provider: this.spec.provider,
      })
    )) {
      delete tool.bridge
    }
    if (this.refuseUnavailableSkill(tool)) return Promise.resolve(refusal('rejected', params.options ?? []))
    if (tool.retired !== true) {
      try { this.spec.onAsked?.(tool) } catch {}
    }
    // The bridge's call is not the mirror's: acp-dsh answers this ACP request itself with
    // `allow-once` or cancels a question that offers no `allow_once`: never `allow_always`,
    // which would let the agent record a standing rule nobody approved (RFC 0039). The ACP
    // request raises no DSH dialog. The bridge's own `approval/request` is the one dialog the
    // person sees (RFC 0003, amendment, "One dialog per call").
    // The per-registration name makes accidental flat-name matches improbable (#2125).
    // Antigravity sends no MCP call identity here. The actual bridge request is checked.
    if (agyHistory || tool.skillBridge === true || (!tool.skillConflict && this.spec.dshTools === true && tool.bridge === true)) {
      const once = (params.options ?? []).find(option => option.kind === 'allow_once')
      return Promise.resolve(once === undefined ? CANCELLED : { outcome: { outcome: 'selected', optionId: once.optionId } })
    }
    const skipped = this.answerSkippedMcp(tool, params.options ?? [])
    if (skipped !== undefined) return Promise.resolve(skipped)
    // Codex with its own tools off: a question for any call but the bridge's is refused at once.
    if (this.spec.nativeOff === true && !allowedOff(tool)) return Promise.resolve(refusal('rejected', params.options ?? []))
    // DSH already refused this call before the mirror's body could ask (refuse): no body is
    // left to answer the agent, so the refusal is its answer.
    if (tool.refused !== undefined) return Promise.resolve(refusal(tool.refused, params.options ?? []))
    // A question nobody will answer is answered here, at once, and only ever as cancelled: the
    // agent would otherwise wait on it until the next turn's end. That is a call that gets no
    // card (first seen after its prompt ended, left from an earlier prompt, or drift known at
    // first sight or when the adapter skips its event) and one whose card's body is over
    // (tool.js). Any other question waits for its card, including drift found after its card.
    if (tool.unanswerable === true || tool.mirrored === true) return Promise.resolve(CANCELLED)
    // A second question for the call while the first was not asked yet: the first is withdrawn,
    // or nothing would ever answer it. One already in its dialog keeps the dialog's answer.
    const earlier = tool.permission
    earlier?.invalidate?.()
    if (earlier !== undefined && earlier.asked !== true) earlier.answer({ outcome: { outcome: 'cancelled' } })
    return new Promise((resolve) => {
      let done = false
      const lifetime = new AbortController()
      const answered = new AbortController()
      const permission = {
        signal: lifetime.signal,
        // Ends only when the question is over (any answer: its dialog's, the agent taking it
        // back, the turn's end), never at a newer question for the call: the card's own dialog
        // (tool.js) keeps answering the first while its dialog is up.
        answered: answered.signal,
        invalidate: () => lifetime.abort(),
        options: params.options ?? [],
        // codex-acp renders execute/pending on the question only before the command starts (dist/index.js:35333).
        startsCommand: params.toolCall?.kind === 'execute' && params.toolCall?.status === 'pending',
        answer: (response) => {
          if (done) return
          done = true
          answered.abort()
          lifetime.abort()
          if (tool.permission === permission) tool.permission = undefined
          resolve(response)
          for (const listener of tool.listeners) listener()
        },
      }
      permission.title = title
      // A later call update must not change what an answer to this question allows
      // (tool.js reviewHolds). A failed copy leaves this question to be asked as before.
      try {
        const { id, title, kind, rawInput, content, locations, structuredName, parent, imageTool } = tool
        permission.call = structuredClone({ id, title, kind, rawInput, content, locations, structuredName, parent, imageTool })
      } catch {}
      tool.permission = permission
      // The agent took its question back (it cancelled the request, or the connection closed):
      // nothing waits for an answer any more, so the dialog must not stay up for it.
      const withdraw = () => permission.answer({ outcome: { outcome: 'cancelled' } })
      if (signal?.aborted) return withdraw()
      signal?.addEventListener('abort', withdraw, { once: true })
      for (const listener of tool.listeners) listener()
      for (const listener of this.askListeners) listener(tool)
    })
  }
}

/**
 * This plugin's side of one ACP connection (SDK 2.x: an app with typed handlers, and the peer
 * context for what it asks the agent). The returned object keeps one named method per request
 * the plugin makes, plus the allowlisted Grok billing reads.
 * @param {AgentRun} run
 * @param {import('@agentclientprotocol/sdk/unstable').Stream} stream
 */
function connect(run, stream) {
  const connection = client({ name: 'automagik-acp-dsh' })
    .onNotification(methods.client.session.update, ({ params }) => run.onUpdate(params.update, params.sessionId))
    .onRequest(methods.client.session.requestPermission, ({ params, signal }) => run.onPermission(params, signal))
    .onRequest(methods.client.elicitation.create, ({ params, signal }) => run.onElicitation(params, signal))
    .connect(stream)
  const agent = connection.agent
  const { session } = methods.agent
  return {
    connection,
    initialize: params => agent.request(methods.agent.initialize, params),
    authenticate: params => agent.request(methods.agent.authenticate, params),
    logout: params => agent.request(methods.agent.logout, params),
    newSession: params => agent.request(session.new, params),
    forkSession: params => agent.request(session.fork, params),
    loadSession: params => agent.request(session.load, params),
    resumeSession: params => agent.request(session.resume, params),
    closeSession: params => agent.request(session.close, params),
    setSessionMode: params => agent.request(session.setMode, params),
    setSessionConfigOption: params => agent.request(session.setConfigOption, params),
    // The SDK names no method for a session's own model list (Hermes): sent by its wire name.
    setSessionModel: params => agent.request('session/set_model', params),
    readGrokBilling(method) {
      if (method !== '_x.ai/billing' && method !== '_x.ai/auto-topup-rule') {
        throw new Error('Unsupported Grok Build billing method')
      }
      return agent.request(method, {})
    },
    prompt: params => agent.request(session.prompt, params),
    cancel: params => agent.notify(session.cancel, params),
  }
}

// The calls Codex with its own tools off may make: the bridge's tools, and Codex's own two MCP
// list readers. Identity comes from markCall (the server and the MCP mark), never the kind.
const OFF_READERS = new Set(['list_mcp_resources', 'list_mcp_resource_templates'])
function allowedOff(tool) {
  if (tool?.mcp !== true || tool.skillConflict) return false
  if (tool.mcpServer === BRIDGE_NAME) return true
  return tool.mcpServer === 'codex' && OFF_READERS.has(tool.rawInput?.tool)
}

// A refusal as the agent's own reject option; a stopped call, or an agent that offers no reject
// option, is answered as cancelled.
function refusal(kind, options) {
  const chosen = kind === 'rejected'
    ? options.find(option => option.kind === 'reject_once') ?? options.find(option => option.kind === 'reject_always')
    : undefined
  return chosen ? { outcome: { outcome: 'selected', optionId: chosen.optionId } } : { outcome: { outcome: 'cancelled' } }
}

// The id of the model option made from a session's own model list (`models` in the answer to
// `session/new`: `availableModels` and `currentModelId`, switched with `session/set_model`).
// Hermes offers its models only there. No agent's own option can carry this id by accident.
export const MODEL_STATE = '\u0000session-models'

/**
 * An agent's config options, with its session model list as the `model` option when it offers
 * no model option of its own (an agent that offers both, as Antigravity does, keeps its own).
 */
export function withModels(options, models) {
  if (optionOf(options, 'model') !== undefined) return options
  const offered = (Array.isArray(models?.availableModels) ? models.availableModels : []).filter(model => typeof model?.modelId === 'string' && model.modelId !== '')
  if (offered.length === 0) return options
  return [...options, {
    id: MODEL_STATE,
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: typeof models.currentModelId === 'string' ? models.currentModelId : undefined,
    options: offered.map(model => ({ value: model.modelId, name: typeof model.name === 'string' && model.name !== '' ? model.name : model.modelId, ...(typeof model.description === 'string' && model.description !== '' ? { description: model.description } : {}) })),
  }]
}

// The session model list an option set was made from, to carry it over an answer that names
// only the agent's own options.
const modelStateOf = (options) => {
  const made = (options ?? []).find(option => option?.id === MODEL_STATE)
  return made === undefined ? undefined : { currentModelId: made.currentValue, availableModels: made.options.map(({ value, name, description }) => ({ modelId: value, name, description })) }
}

/** The option of `category` among an agent's session config options. */
export const optionOf = (options, category) => (options ?? []).find(option => option?.category === category && option.type === 'select')

/** The values a select option offers, its groups flattened. */
export const valuesOf = option => (option?.options ?? []).flatMap(entry => (Array.isArray(entry?.options) ? entry.options : [entry])).filter(entry => typeof entry?.value === 'string')

export const isTerminal = tool => TERMINAL.has(tool.status) || tool.ended === true

/**
 * Format MCP server specs for `session/new` / `session/load` / `session/fork`.
 * Phase 1 routes all bridged MCP traffic through stdio (`bridge.js` -> `/mcp`) so
 * `x-dsh-bridge-attachment` and process-scoped bearer credentials stay intact.
 */
export function serversFor(_init, mcpServers = []) {
  return (Array.isArray(mcpServers) ? mcpServers : []).map((server) => {
    const { httpUrl: _httpUrl, headers: _headers, ...stdio } = server ?? {}
    return stdio
  })
}

const configOptionKey = (option) => {
  if (typeof option?.category === 'string' && option.category !== '') return option.category
  if (option?.id === 'model' || option?.id === 'thought_level' || option?.id === 'mode' || option?.id === 'speed') return option.id
  return undefined
}
const isCompleteConfigSnapshot = options => Array.isArray(options) && options.some(o => configOptionKey(o) === 'model')
const currentModelOf = options => options?.find(o => configOptionKey(o) === 'model')?.currentValue

/** Merge partial `config_option_update` notifications into previous session configOptions. */
export function mergeConfigOptions(previous, incoming, { complete = isCompleteConfigSnapshot(incoming) } = {}) {
  if (!Array.isArray(incoming) || incoming.length === 0) return previous
  if (complete || !Array.isArray(previous) || previous.length === 0) return incoming
  const replacements = new Map()
  const anonymous = []
  for (const option of incoming) {
    const key = configOptionKey(option)
    if (key === undefined) anonymous.push(option)
    else replacements.set(key, option)
  }
  const prevModel = currentModelOf(previous)
  const incomingModel = currentModelOf(incoming)
  const dropPriorThought = incomingModel !== undefined && prevModel !== undefined && incomingModel !== prevModel && !replacements.has('thought_level')
  const seen = new Set()
  const merged = []
  for (const option of previous) {
    const key = configOptionKey(option)
    if (dropPriorThought && key === 'thought_level') continue
    if (key !== undefined && replacements.has(key)) {
      if (!seen.has(key)) {
        seen.add(key)
        merged.push(replacements.get(key))
      }
    } else {
      merged.push(option)
    }
  }
  for (const [key, option] of replacements) {
    if (!seen.has(key)) merged.push(option)
  }
  return [...merged, ...anonymous]
}

/** Merge reply configOptions while protecting against stale replies superseded by newer notifications. */
export function applyReplyConfig(current, replyOptions, { wholeStale = false, isCategoryStale, modelChangedSinceSend = false, isThoughtStaleForModel } = {}) {
  if (!Array.isArray(replyOptions) || replyOptions.length === 0) {
    return { sessionConfig: current, replyConfig: replyOptions, rememberConfig: replyOptions, anyCategoryStale: false }
  }
  if (wholeStale) {
    return { sessionConfig: current, replyConfig: Array.isArray(current) ? current : replyOptions, rememberConfig: replyOptions, anyCategoryStale: true }
  }
  const complete = isCompleteConfigSnapshot(replyOptions)
  const currentModel = currentModelOf(current)
  const replyModel = currentModelOf(replyOptions)
  const modelStale = isCategoryStale?.('model') === true
  const replyChangesModel = !modelStale && replyModel !== undefined && currentModel !== undefined && replyModel !== currentModel
  const isOptionStale = (key) => {
    if (key === undefined) return false
    if (key === 'thought_level') {
      if (replyChangesModel) return false
      if (replyModel !== undefined) {
        if (modelStale && currentModel !== undefined && replyModel !== currentModel) return true
        if (isThoughtStaleForModel !== undefined) return isThoughtStaleForModel(replyModel) === true
        return isCategoryStale?.('thought_level') === true
      }
      return isCategoryStale?.('thought_level') === true || modelChangedSinceSend === true
    }
    return isCategoryStale?.(key) === true
  }
  const fresh = []
  const staleKeys = new Set()
  for (const option of replyOptions) {
    const key = configOptionKey(option)
    if (isOptionStale(key)) staleKeys.add(key)
    else fresh.push(option)
  }
  if (complete) {
    const keptStale = []
    for (const option of (Array.isArray(current) ? current : [])) {
      const key = configOptionKey(option)
      if (key !== undefined && isOptionStale(key)) keptStale.push(option)
    }
    if (keptStale.length === 0 && staleKeys.size === 0) {
      return { sessionConfig: replyOptions, replyConfig: replyOptions, rememberConfig: replyOptions, anyCategoryStale: false }
    }
    const combined = [...fresh, ...keptStale]
    const modelMismatched = modelStale && (replyModel === undefined || replyModel !== currentModel)
    const rememberConfig = modelMismatched ? fresh : combined
    return { sessionConfig: combined, replyConfig: combined, rememberConfig, anyCategoryStale: true }
  }
  const sessionConfig = fresh.length > 0 ? mergeConfigOptions(current, fresh, { complete: false }) : current
  if (staleKeys.size === 0) {
    return { sessionConfig, replyConfig: replyOptions, rememberConfig: replyOptions, anyCategoryStale: false }
  }
  const currentByKey = new Map()
  for (const option of (Array.isArray(current) ? current : [])) {
    const key = configOptionKey(option)
    if (key !== undefined) currentByKey.set(key, option)
  }
  const replyConfig = [...fresh]
  for (const key of staleKeys) {
    const live = currentByKey.get(key)
    if (live !== undefined) replyConfig.push(live)
  }
  const modelMismatched = modelStale && (replyModel === undefined || replyModel !== currentModel)
  const rememberConfig = modelMismatched ? fresh : replyConfig
  return { sessionConfig, replyConfig, rememberConfig, anyCategoryStale: true }
}

/**
 * Parse plain model listing command output (`agy models` style).
 */
export function parseModelListing(stdout) {
  const entries = []
  const seen = new Set()
  for (const raw of String(stdout ?? '').split(/\r?\n/u)) {
    // eslint-disable-next-line no-control-regex
    const trimmed = raw.replace(/\x1b\[[0-9;]*m/gu, '').trim()
    if (trimmed === '') continue
    const match = /^(\S+)(?:[\t ]{2,}|\t)(.+)$/u.exec(trimmed) ?? /^(\S+)$/u.exec(trimmed)
    if (match === null) continue
    const id = match[1]
    if (!/^[\w][\w./-]*$/u.test(id) || !/[\d._-]/u.test(id) || seen.has(id)) continue
    seen.add(id)
    entries.push({ modelId: id, name: (match[2] ?? '').trim() || id })
  }
  return entries
}

/** Merge plain `agy models` listing entries into ACP `readCatalog` state. */
export function mergeModelEvidence(models, listingEntries = []) {
  if (!Array.isArray(listingEntries) || listingEntries.length === 0) return models
  const out = [...models]
  const seen = new Set(out.map(entry => entry.id))
  for (const entry of listingEntries) {
    const id = String(entry?.modelId ?? entry?.id ?? '')
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    out.push({ id, name: entry.name || id, probed: true })
  }
  return out
}
