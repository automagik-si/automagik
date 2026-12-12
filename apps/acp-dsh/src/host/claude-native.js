// Native Claude Code driver (`claude --print --input-format stream-json --output-format stream-json`).
// Translates Claude Code's NDJSON stream & stdio control protocol onto AgentRun without any
// third-party ACP wrapper package.
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk/unstable'
import { AgentRun } from './acp.js'
import { lineSplitter } from './lines.js'
import { pinOf } from './model-identity.js'
import { CLAUDE_USAGE_LIMIT_PREFIXES } from './usage-limit.js'

export const APPEND_SYSTEM_PROMPT_INLINE_MAX_POSIX = 65_536
export const APPEND_SYSTEM_PROMPT_INLINE_MAX_WIN32 = 4096
export const MISSING_RESULT_ABORT_MS = 60_000

const CLAUDE_BUILT_IN_TOOLS = [
  'Bash', 'Edit', 'Write', 'MultiEdit', 'Read', 'Glob', 'Grep',
  'WebFetch', 'WebSearch', 'NotebookEdit', 'Agent', 'Task', 'TodoWrite',
]

const CLAUDE_MODES = Object.freeze([
  { id: 'default', name: 'Default' },
  { id: 'acceptEdits', name: 'Accept Edits' },
  { id: 'auto', name: 'Auto' },
  { id: 'plan', name: 'Plan' },
  { id: 'dontAsk', name: "Don't Ask" },
  { id: 'bypassPermissions', name: 'Bypass Permissions' },
])

export function appendSystemPromptLimit(platform = process.platform) {
  return platform === 'win32' ? APPEND_SYSTEM_PROMPT_INLINE_MAX_WIN32 : APPEND_SYSTEM_PROMPT_INLINE_MAX_POSIX
}

export function mcpServersConfig(mcpServers = []) {
  const out = {}
  for (const server of Array.isArray(mcpServers) ? mcpServers : []) {
    if (!server || typeof server.name !== 'string' || server.name === '') continue
    const httpUrl = typeof server.httpUrl === 'string' && server.httpUrl !== ''
      ? server.httpUrl
      : (typeof server.url === 'string' && server.url !== '' ? server.url : undefined)
    if (httpUrl !== undefined) {
      const headers = {}
      if (Array.isArray(server.headers)) {
        for (const entry of server.headers) {
          if (typeof entry?.name === 'string' && typeof entry?.value === 'string') headers[entry.name] = entry.value
        }
      } else if (server.headers && typeof server.headers === 'object') {
        for (const [k, v] of Object.entries(server.headers)) {
          if (typeof k === 'string' && typeof v === 'string') headers[k] = v
        }
      }
      out[server.name] = { type: 'http', url: httpUrl, ...(Object.keys(headers).length ? { headers } : {}) }
    } else if (typeof server.command === 'string' && server.command !== '') {
      const env = {}
      for (const entry of Array.isArray(server.env) ? server.env : []) {
        if (typeof entry?.name === 'string' && typeof entry?.value === 'string') env[entry.name] = entry.value
      }
      out[server.name] = {
        command: server.command,
        args: Array.isArray(server.args) ? server.args : [],
        ...(Object.keys(env).length ? { env } : {}),
      }
    }
  }
  return Object.keys(out).length > 0 ? { mcpServers: out } : undefined
}

export function claudeToolKind(name) {
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return 'execute'
    case 'Read':
    case 'LS':
    case 'NotebookRead':
      return 'read'
    case 'Grep':
    case 'Glob':
      return 'search'
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit':
      return 'edit'
    case 'WebFetch':
    case 'WebSearch':
      return 'fetch'
    default:
      return 'other'
  }
}

export function claudeToolTitle(name, input) {
  if (!input || typeof input !== 'object') return name || 'Tool'
  if (name === 'Bash' || name === 'PowerShell') {
    const desc = typeof input.description === 'string' && input.description.trim() !== '' ? input.description.trim() : undefined
    const cmd = typeof input.command === 'string' ? input.command.trim() : undefined
    return desc ?? cmd ?? name
  }
  const path = input.file_path ?? input.path ?? input.notebook_path
  if (typeof path === 'string' && path !== '') return `${name} ${path}`
  if (typeof input.pattern === 'string' && input.pattern !== '') return `${name} ${input.pattern}`
  if (typeof input.url === 'string' && input.url !== '') return `${name} ${input.url}`
  if (typeof input.query === 'string' && input.query !== '') return `${name} ${input.query}`
  if (typeof input.description === 'string' && input.description !== '') return input.description
  return name || 'Tool'
}

export function claudeToolLocations(name, input) {
  if (!input || typeof input !== 'object') return undefined
  const path = input.file_path ?? input.path ?? input.notebook_path
  if (typeof path !== 'string' || path === '') return undefined
  const line = Number.isInteger(input.line) ? input.line : Number.isInteger(input.offset) ? input.offset : undefined
  return [{ path, ...(line === undefined ? {} : { line }) }]
}

export function claudeToolDiffs(name, input) {
  if (!input || typeof input !== 'object') return undefined
  const path = input.file_path ?? input.path
  if (typeof path !== 'string' || path === '') return undefined
  if (name === 'Edit' && typeof input.new_string === 'string') {
    return [{ type: 'diff', path, oldText: typeof input.old_string === 'string' ? input.old_string : null, newText: input.new_string }]
  }
  if (name === 'MultiEdit' && Array.isArray(input.edits)) {
    return input.edits
      .filter(e => typeof e?.new_string === 'string')
      .map(e => ({ type: 'diff', path, oldText: typeof e.old_string === 'string' ? e.old_string : null, newText: e.new_string }))
  }
  if (name === 'Write' && typeof input.content === 'string') {
    return [{ type: 'diff', path, oldText: null, newText: input.content }]
  }
  return undefined
}

function claudeMeta(name, parentToolUseId) {
  const meta = {}
  if (typeof name === 'string' && name !== '') meta.toolName = name
  if (typeof parentToolUseId === 'string' && parentToolUseId !== '') meta.parentToolUseId = parentToolUseId
  return Object.keys(meta).length > 0 ? { claudeCode: meta } : undefined
}

export function toClaudePromptBlocks(blocks = []) {
  const out = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text') {
      out.push({ type: 'text', text: String(block.text ?? '') })
    } else if (block.type === 'image' && typeof block.data === 'string' && block.data !== '') {
      out.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: block.mimeType || block.mediaType || 'image/png',
          data: block.data,
        },
      })
    } else if (block.type === 'resource' && block.resource?.text !== undefined) {
      out.push({ type: 'text', text: String(block.resource.text) })
    }
  }
  return out.length > 0 ? out : [{ type: 'text', text: '' }]
}

function extractResultBlocks(content, toolUseResult) {
  const blocks = []
  let textOut = ''
  const appendText = text => {
    if (typeof text !== 'string' || text === '') return
    textOut = textOut ? `${textOut}\n${text}` : text
    blocks.push({ type: 'content', content: { type: 'text', text } })
  }
  if (typeof content === 'string') {
    appendText(content)
  } else if (Array.isArray(content)) {
    for (const item of content) {
      if (!item || typeof item !== 'object') continue
      if (item.type === 'text' && typeof item.text === 'string') appendText(item.text)
      else if (item.type === 'image' && item.source?.type === 'base64' && typeof item.source.data === 'string') {
        blocks.push({
          type: 'content',
          content: { type: 'image', data: item.source.data, mimeType: item.source.media_type || 'image/png' },
        })
      }
    }
  }
  if (textOut === '' && toolUseResult !== undefined && toolUseResult !== null) {
    if (typeof toolUseResult === 'string') appendText(toolUseResult)
    else if (typeof toolUseResult.stdout === 'string' || typeof toolUseResult.stderr === 'string') {
      const combined = [toolUseResult.stdout, toolUseResult.stderr].filter(Boolean).join('\n')
      appendText(combined)
    }
  }
  return { blocks, textOut }
}

const AUTH_MESSAGE_RE = /\b(?:not logged in|authentication_failed|invalid api key|please run \/login|oauth.*expired|401 unauthorized)\b/i

export function classifyClaudeFailure(msg) {
  const parts = [
    ...(Array.isArray(msg?.errors) ? msg.errors : []),
    typeof msg?.result === 'string' ? msg.result : '',
  ].filter(Boolean)
  const message = parts.join('; ') || `Claude stopped (${msg?.subtype ?? 'error'})`
  const isLimit = msg?.error_kind === 'rate_limit'
    || CLAUDE_USAGE_LIMIT_PREFIXES.some(prefix => message.trim().startsWith(prefix))
  if (isLimit) {
    return Object.assign(new Error(message), {
      data: { errorKind: 'rate_limit', rateLimit: { status: 'rejected' } },
    })
  }
  if (AUTH_MESSAGE_RE.test(message) || msg?.error_kind === 'authentication_failed') {
    const authMessage = /^authentication required/i.test(message) ? message : `Authentication required: ${message}`
    return Object.assign(new Error(authMessage), { code: -32000 })
  }
  return new Error(message)
}

function buildModelOptions(models = [], currentModelId, fastOn = false, currentEffort = 'default') {
  if (!Array.isArray(models) || models.length === 0) return []
  const modelChoices = models.map(m => {
    const value = String(m.value ?? m.id ?? '')
    const pin = pinOf(m.resolvedModel)
    const name = pin && pin.alias === value ? pin.name : (m.displayName || m.name || value)
    return {
      value,
      name,
      ...(typeof m.description === 'string' && m.description !== '' ? { description: m.description } : {}),
    }
  }).filter(c => c.value !== '')
  const currentValue = currentModelId && modelChoices.some(c => c.value === currentModelId)
    ? currentModelId
    : modelChoices[0]?.value
  const active = models.find(m => (m.value ?? m.id) === currentValue) ?? models[0]
  const options = [{
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue,
    options: modelChoices,
  }]
  const levels = Array.isArray(active?.supportedEffortLevels) ? active.supportedEffortLevels : []
  if (levels.length > 0) {
    const effortValues = ['default', ...levels.filter(l => l !== 'default')]
    options.push({
      id: 'thought_level',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: effortValues.includes(currentEffort) ? currentEffort : 'default',
      options: effortValues.map(v => ({ value: v, name: v === 'default' ? 'Default' : v })),
    })
  }
  if (active?.supportsFastMode === true) {
    options.push({
      id: 'fast',
      name: 'Fast mode',
      category: 'speed',
      type: 'select',
      currentValue: fastOn ? 'on' : 'off',
      options: [{ value: 'off', name: 'Off' }, { value: 'on', name: 'On' }],
    })
  }
  return options
}

function mapClaudePermissions(toolName, suggestions) {
  const options = [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }]
  if (Array.isArray(suggestions) && suggestions.length > 0) {
    options.push({ optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' })
  }
  options.push({ optionId: 'reject_once', name: 'Deny', kind: 'reject_once' })
  return options
}

function askUserQuestionToElicitation(input, toolName) {
  const raw = Array.isArray(input?.questions) ? input.questions : []
  const properties = {}
  const required = []
  const headers = []
  for (let i = 0; i < raw.length; i += 1) {
    const q = raw[i]
    const key = `q_${i}`
    const title = String(q?.header ?? q?.question ?? `Question ${i + 1}`)
    headers.push(String(q?.question ?? title))
    const choices = Array.isArray(q?.options) ? q.options : []
    if (choices.length > 0) {
      properties[key] = {
        type: 'string',
        title,
        description: q.question,
        enum: choices.map(opt => String(opt.label ?? opt.value ?? opt)),
      }
    } else {
      properties[key] = { type: 'string', title, description: q.question }
    }
    required.push(key)
  }
  return {
    message: headers[0] || `${toolName} has a question`,
    requestedSchema: { type: 'object', properties, required },
    rawQuestions: raw,
  }
}

export function attachClaudeDriver(run) {
  let child
  let splitter
  let disposed = false
  let initialized = false
  let sessionStarted = false
  let seq = 0
  let promptFileDir
  const pendingControls = new Map()
  let activePrompt
  let initResult
  let rawModels = []
  let currentModelId
  let reportedModelId
  let currentEffort = 'default'
  let currentFast = false
  let currentMode = 'default'
  let sessionMcpServers = []
  let sessionSystemPromptText
  let sessionMeta = run.spec.sessionMeta
  let activeSessionId
  let activeTools = new Set()
  let skippedToolIds = new Set()
  let activePermissions = new Map()
  let activeElicitations = new Map()
  let activeHooks = new Set()
  let currentStreamMessageId
  let streamedBlocks = new Set()
  let streamedTextByMsg = new Map()
  let streamedThinkingByMsg = new Map()
  let inputJsonBuffers = new Map()
  let hangAbortTimer
  let sawCompletionSignal = false
  let currentMessageStopReason
  let currentMessageHasToolUse = false
  let resumeRejected = false
  let spawnedResumeId

  const clearHangTimers = () => {
    if (hangAbortTimer !== undefined) {
      run.timers.clearTimeout(hangAbortTimer)
      hangAbortTimer = undefined
    }
  }

  const ensurePromptFileDir = () => {
    if (promptFileDir === undefined) {
      promptFileDir = mkdtempSync(join(tmpdir(), 'acp-claude-sys-'))
    }
    mkdirSync(promptFileDir, { recursive: true, mode: 0o700 })
    return promptFileDir
  }

  const cleanupPromptFiles = () => {
    if (promptFileDir !== undefined) {
      try { rmSync(promptFileDir, { recursive: true, force: true }) } catch {}
      promptFileDir = undefined
    }
  }

  const sendLine = obj => {
    if (!child || child.killed || !child.stdin?.writable) {
      throw new Error(`${run.spec.name} is not running`)
    }
    child.stdin.write(`${JSON.stringify(obj)}\n`)
  }

  const sendControl = (request, { timeoutMs } = {}) => {
    const request_id = `ctrl_${++seq}_${randomUUID().slice(0, 8)}`
    return new Promise((resolve, reject) => {
      let timer
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = run.timers.setTimeout(() => {
          pendingControls.delete(request_id)
          reject(new Error(`Claude control request timed out: ${request.subtype}`))
        }, timeoutMs)
        timer.unref?.()
      }
      pendingControls.set(request_id, {
        resolve: val => { if (timer) run.timers.clearTimeout(timer); resolve(val) },
        reject: err => { if (timer) run.timers.clearTimeout(timer); reject(err) },
      })
      try {
        sendLine({ type: 'control_request', request_id, request })
      } catch (err) {
        pendingControls.delete(request_id)
        if (timer) run.timers.clearTimeout(timer)
        reject(err)
      }
    })
  }

  const replyControl = (request_id, response, isError = false) => {
    try {
      sendLine({
        type: 'control_response',
        response: isError
          ? { subtype: 'error', request_id, error: String(response) }
          : { subtype: 'success', request_id, response },
      })
    } catch {}
  }

  const maybeArmHangRecovery = () => {
    clearHangTimers()
    if (!activePrompt || !sawCompletionSignal) return
    if (activeTools.size > 0 || activePermissions.size > 0 || activeElicitations.size > 0 || activeHooks.size > 0) return
    const abortMs = Math.max(1, run.spec.hangAbortMs ?? MISSING_RESULT_ABORT_MS)
    hangAbortTimer = run.timers.setTimeout(() => {
      hangAbortTimer = undefined
      if (!activePrompt || activeTools.size > 0 || activePermissions.size > 0 || activeElicitations.size > 0 || activeHooks.size > 0) return
      const settle = activePrompt
      activePrompt = undefined
      clearHangTimers()
      settle.reject(Object.assign(new Error(`${run.spec.name} did not emit a result`), { code: 'claude_missing_result' }))
      teardownProcess()
    }, abortMs)
    hangAbortTimer.unref?.()
  }

  const teardownProcess = () => {
    clearHangTimers()
    for (const ac of activePermissions.values()) ac.abort()
    for (const ac of activeElicitations.values()) ac.abort()
    for (const entry of pendingControls.values()) {
      entry.reject(new Error(`${run.spec.name} stopped`))
    }
    pendingControls.clear()
    if (typeof run.clearChild === 'function') run.clearChild()
    else if (child) {
      try { child.stdin.end() } catch {}
      try { child.kill('SIGTERM') } catch {}
    }
    child = undefined
    splitter = undefined
    cleanupPromptFiles()
  }

  const buildCliArgs = ({ sessionId, resumeId, fork = false, systemPromptText, mcpServers, meta }) => {
    const args = [
      ...(Array.isArray(run.spec.args) ? run.spec.args : []),
      '--print',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--include-hook-events',
      '--permission-prompt-tool', 'stdio',
    ]
    if (typeof resumeId === 'string' && resumeId !== '') {
      args.push('--resume', resumeId)
      if (fork) {
        args.push('--fork-session')
        if (typeof sessionId === 'string' && sessionId !== '') args.push('--session-id', sessionId)
      }
    } else if (typeof sessionId === 'string' && sessionId !== '') {
      args.push('--session-id', sessionId)
    }
    if (typeof currentModelId === 'string' && currentModelId !== '' && currentModelId !== 'default') {
      args.push('--model', currentModelId)
    }
    if (typeof currentEffort === 'string' && currentEffort !== '' && currentEffort !== 'default') {
      args.push('--effort', currentEffort)
    }
    if (typeof currentMode === 'string' && currentMode !== '') {
      args.push('--permission-mode', currentMode)
    }
    if (run.spec.refuseTools !== true) {
      args.push('--allow-dangerously-skip-permissions')
    }
    if (meta?.disableBuiltInTools === true || run.spec.refuseTools === true) {
      args.push('--tools', '')
    }
    if (run.spec.refuseTools === true) {
      args.push('--disallowedTools', CLAUDE_BUILT_IN_TOOLS.join(','))
    }
    const sources = meta?.claudeCode?.options?.settingSources
    if (Array.isArray(sources) && sources.length === 0) {
      args.push('--setting-sources', '')
    }
    const settingsObj = {
      ...(meta?.claudeCode?.options?.settings && typeof meta.claudeCode.options.settings === 'object'
        ? meta.claudeCode.options.settings : {}),
      ...(currentFast ? { fastMode: true } : {}),
    }
    if (Object.keys(settingsObj).length > 0) {
      args.push('--settings', JSON.stringify(settingsObj))
    }
    const mcpCfg = mcpServersConfig(mcpServers)
    if (mcpCfg !== undefined) {
      const dir = ensurePromptFileDir()
      const mcpFile = join(dir, 'mcp-config.json')
      writeFileSync(mcpFile, JSON.stringify(mcpCfg), { mode: 0o600 })
      args.push('--mcp-config', mcpFile)
    }
    if (typeof systemPromptText === 'string' && systemPromptText !== '') {
      if (Buffer.byteLength(systemPromptText, 'utf8') > appendSystemPromptLimit()) {
        const dir = ensurePromptFileDir()
        const file = join(dir, 'append-system-prompt.txt')
        writeFileSync(file, systemPromptText, { mode: 0o600 })
        args.push('--append-system-prompt-file', file)
      } else {
        args.push('--append-system-prompt', systemPromptText)
      }
    }
    if (Array.isArray(run.spec.extraDirs)) {
      for (const dir of run.spec.extraDirs) {
        if (typeof dir === 'string' && dir !== '') args.push('--add-dir', dir)
      }
    }
    return args
  }

  const handlePermissionControl = async (request_id, req) => {
    try {
      const toolName = String(req.tool_name ?? '')
      const input = req.input && typeof req.input === 'object' ? req.input : {}
      const toolUseId = typeof req.tool_use_id === 'string' && req.tool_use_id !== '' ? req.tool_use_id : `perm_${request_id}`
      const parentToolUseId = typeof req.agent_id === 'string' && req.agent_id !== '' ? req.agent_id : undefined
      if (toolName === 'AskUserQuestion') {
        if (run.spec.refuseTools === true) {
          try { run.spec.onForbiddenTool?.({ title: 'AskUserQuestion', name: 'AskUserQuestion' }) } catch {}
          replyControl(request_id, { behavior: 'deny', message: 'Tools are disabled' })
          return
        }
        const ac = new AbortController()
        activeElicitations.set(request_id, ac)
        clearHangTimers()
        try {
          const mapped = askUserQuestionToElicitation(input, toolName)
          const answer = await run.onElicitation({
            sessionId: activeSessionId,
            message: mapped.message,
            requestedSchema: mapped.requestedSchema,
          }, ac.signal)
          if (ac.signal.aborted) return
          if (answer?.action === 'accept' && answer.content && typeof answer.content === 'object') {
            const answers = {}
            mapped.rawQuestions.forEach((q, idx) => {
              const val = answer.content[`q_${idx}`]
              if (typeof val === 'string') answers[q.question] = val
            })
            replyControl(request_id, { behavior: 'allow', updatedInput: { ...input, answers } })
          } else {
            replyControl(request_id, { behavior: 'deny', message: 'Question declined' })
          }
        } catch (err) {
          if (ac.signal.aborted) return
          replyControl(request_id, { behavior: 'deny', message: err?.message ? `Elicitation failed: ${err.message}` : 'Elicitation failed' })
        } finally {
          activeElicitations.delete(request_id)
          maybeArmHangRecovery()
        }
        return
      }
      const permController = new AbortController()
      activePermissions.set(request_id, permController)
      clearHangTimers()
      try {
        const options = mapClaudePermissions(toolName, req.permission_suggestions)
        const permSignal = permController.signal
        const isMcp = toolName.startsWith('mcp__')
        const mcpParts = isMcp ? toolName.split('__') : []
        const mcpServer = mcpParts.length >= 3 ? mcpParts[1] : undefined
        const rawInputForCall = isMcp && mcpServer !== undefined
          ? { ...input, server: mcpServer, serverName: mcpServer, tool: mcpParts.slice(2).join('__'), toolName: mcpParts.slice(2).join('__') }
          : input
        const answer = await run.onPermission({
          sessionId: activeSessionId,
          toolCall: {
            toolCallId: toolUseId,
            name: toolName,
            title: claudeToolTitle(toolName, input),
            kind: claudeToolKind(toolName),
            status: 'pending',
            rawInput: rawInputForCall,
            locations: claudeToolLocations(toolName, input),
            _meta: {
              ...claudeMeta(toolName, parentToolUseId),
              ...(isMcp ? { is_mcp_tool_call: true, is_mcp_tool_approval: true } : {}),
            },
          },
          options,
        }, permSignal)
        if (permSignal.aborted) return
        if (answer?.outcome?.outcome === 'selected') {
          if (answer.outcome.optionId === 'allow_always') {
            replyControl(request_id, {
              behavior: 'allow',
              updatedInput: input,
              ...(Array.isArray(req.permission_suggestions) && req.permission_suggestions.length > 0
                ? { updatedPermissions: req.permission_suggestions } : {}),
            })
          } else if (answer.outcome.optionId === 'allow_once') {
            replyControl(request_id, { behavior: 'allow', updatedInput: input })
          } else {
            replyControl(request_id, { behavior: 'deny', message: 'Permission denied by user.' })
          }
        } else {
          replyControl(request_id, { behavior: 'deny', message: 'Permission cancelled.', interrupt: false })
        }
      } catch (err) {
        if (permController.signal.aborted) return
        replyControl(request_id, { behavior: 'deny', message: err?.message ? `Permission handler failed: ${err.message}` : 'Permission handler failed' })
      } finally {
        activePermissions.delete(request_id)
        maybeArmHangRecovery()
      }
    } catch (err) {
      replyControl(request_id, { behavior: 'deny', message: err?.message ? `Permission handler failed: ${err.message}` : 'Permission handler failed' })
    }
  }

  const emitToolStart = (block, parentToolUseId, initialStatus = 'pending') => {
    const id = block.id
    const name = block.name
    const input = block.input && typeof block.input === 'object' ? block.input : {}
    if (name === 'TodoWrite' && !parentToolUseId) {
      skippedToolIds.add(id)
      if (Array.isArray(input.todos)) {
        void run.onUpdate({
          sessionUpdate: 'plan',
          entries: input.todos.map(item => ({
            content: String(item.content ?? ''),
            status: item.status ?? 'pending',
            ...(typeof item.activeForm === 'string' ? { activeForm: item.activeForm } : {}),
          })),
        }, activeSessionId)
      }
      return
    }
    const isMcp = typeof name === 'string' && name.startsWith('mcp__')
    const mcpParts = isMcp ? name.split('__') : []
    const mcpServer = mcpParts.length >= 3 ? mcpParts[1] : undefined
    const rawInput = isMcp && mcpServer !== undefined
      ? { ...input, server: mcpServer, serverName: mcpServer, tool: mcpParts.slice(2).join('__'), toolName: mcpParts.slice(2).join('__') }
      : input
    activeTools.add(id)
    const existed = run.tools.has(id)
    void run.onUpdate({
      sessionUpdate: existed ? 'tool_call_update' : 'tool_call',
      toolCallId: id,
      name,
      title: claudeToolTitle(name, input),
      kind: claudeToolKind(name),
      status: initialStatus,
      rawInput,
      locations: claudeToolLocations(name, input),
      content: claudeToolDiffs(name, input) ?? [],
      _meta: {
        ...claudeMeta(name, parentToolUseId),
        ...(isMcp ? { is_mcp_tool_call: true } : {}),
      },
    }, activeSessionId)
  }

  const observeMessageModel = actualModel => {
    if (typeof actualModel !== 'string' || !actualModel.startsWith('claude-') || rawModels.length === 0) return
    const activeVal = currentModelId ?? String(rawModels[0]?.value ?? rawModels[0]?.id ?? '')
    if (!activeVal || activeVal === 'default') return
    const idx = rawModels.findIndex(m => String(m?.value ?? m?.id ?? '') === activeVal)
    if (idx < 0) return
    const active = rawModels[idx]
    const baseActive = activeVal.replace(/\[[^\]]+\]$/, '')
    const pin = pinOf(baseActive)
    if (pin && pin.alias === activeVal) {
      const matchesPin = actualModel === pin.id || actualModel.startsWith(`${pin.id}-`)
      const targetName = matchesPin ? pin.name : actualModel
      const resolvedPin = pinOf(active.resolvedModel)
      const currentName = resolvedPin && resolvedPin.alias === activeVal
        ? resolvedPin.name
        : (active.displayName || active.name || activeVal)
      if (targetName === currentName) return
      reportedModelId = matchesPin ? undefined : actualModel
      rawModels = rawModels.map((entry, i) => (i === idx
        ? { ...entry, displayName: targetName, resolvedModel: matchesPin ? pin.id : actualModel }
        : entry))
      const built = buildModelOptions(rawModels, currentModelId, currentFast, currentEffort)
      void run.onUpdate({ sessionUpdate: 'config_option_update', configOptions: built }, activeSessionId)
      return
    }
    const matchesActive = (pin && pin.alias === baseActive)
      ? (actualModel === pin.id || actualModel.startsWith(`${pin.id}-`))
      : (actualModel === baseActive || actualModel.startsWith(`${baseActive}-`))
    if (matchesActive) {
      if (reportedModelId !== undefined) {
        reportedModelId = undefined
        const built = buildModelOptions(rawModels, currentModelId, currentFast, currentEffort)
        void run.onUpdate({ sessionUpdate: 'config_option_update', configOptions: built }, activeSessionId)
      }
      return
    }
    if (!baseActive.startsWith('claude-') && !(pin && pin.alias === baseActive)) return
    if (reportedModelId === actualModel) return
    reportedModelId = actualModel
    const displayModels = rawModels.some(m => String(m?.value ?? m?.id ?? '') === actualModel)
      ? rawModels
      : [...rawModels, { value: actualModel, displayName: actualModel }]
    const built = buildModelOptions(displayModels, actualModel, currentFast, currentEffort)
    void run.onUpdate({ sessionUpdate: 'config_option_update', configOptions: built }, activeSessionId)
  }

  const handleMessage = line => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (!msg || typeof msg !== 'object') return

    if (msg.type === 'rate_limit_event') {
      run.spec.onRateLimit?.(msg.rate_limit_info)
      return
    }
    if (msg.type === 'control_response') {
      const resp = msg.response
      const waiter = pendingControls.get(resp?.request_id)
      if (!waiter) return
      pendingControls.delete(resp.request_id)
      if (resp.subtype === 'error') waiter.reject(new Error(resp.error || 'Claude control request failed'))
      else waiter.resolve(resp.response ?? {})
      return
    }

    clearHangTimers()

    if (msg.type === 'control_cancel_request') {
      const reqId = msg.request_id
      if (typeof reqId === 'string') {
        activePermissions.get(reqId)?.abort()
        activeElicitations.get(reqId)?.abort()
      }
      return
    }

    if (msg.type === 'control_request') {
      const req = msg.request ?? {}
      if (req.subtype === 'can_use_tool') {
        void handlePermissionControl(msg.request_id, req).catch((err) => {
          replyControl(msg.request_id, {
            behavior: 'deny',
            message: err?.message ? `Permission handler failed: ${err.message}` : 'Permission handler failed',
          })
        })
      } else {
        replyControl(msg.request_id, `Unsupported control request subtype: ${String(req.subtype ?? 'unknown')}`, true)
      }
      return
    }

    if (msg.type === 'system') {
      if (msg.subtype === 'init') {
        if (typeof msg.session_id === 'string' && msg.session_id !== '') activeSessionId = msg.session_id
        if (typeof msg.permissionMode === 'string') currentMode = msg.permissionMode
        if (typeof msg.model === 'string' && !currentModelId) currentModelId = msg.model
      } else if (msg.subtype === 'hook_started') {
        const hookKey = String(msg.hook_id ?? msg.hook_name ?? msg.uuid ?? 'hook')
        activeHooks.add(hookKey)
        return
      } else if (msg.subtype === 'hook_progress') {
        if (activeHooks.size > 0) return
      } else if (msg.subtype === 'hook_response') {
        const hookKey = String(msg.hook_id ?? msg.hook_name ?? msg.uuid ?? 'hook')
        if (!activeHooks.delete(hookKey) && activeHooks.size === 1) activeHooks.clear()
      } else if (msg.subtype === 'task_notification' && typeof msg.tool_use_id === 'string') {
        activeTools.delete(msg.tool_use_id)
        void run.onUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: msg.tool_use_id,
          status: msg.status === 'failed' ? 'failed' : 'completed',
          ...(typeof msg.summary === 'string' ? { rawOutput: msg.summary, content: [{ type: 'content', content: { type: 'text', text: msg.summary } }] } : {}),
        }, activeSessionId)
      }
      maybeArmHangRecovery()
      return
    }

    if (msg.type === 'stream_event') {
      const ev = msg.event
      const parentId = msg.parent_tool_use_id ?? undefined
      if (!ev || typeof ev !== 'object') return
      if (ev.type === 'message_start') {
        if (!parentId) {
          currentMessageStopReason = undefined
          currentMessageHasToolUse = false
          sawCompletionSignal = false
          currentStreamMessageId = typeof ev.message?.id === 'string' && ev.message.id !== '' ? ev.message.id : undefined
        }
        if (ev.message?.id && typeof ev.message.model === 'string') {
          run.promptModel = run.promptModel ?? ev.message.model
        }
        if (!parentId && typeof ev.message?.model === 'string') {
          observeMessageModel(ev.message.model)
        }
      } else if (ev.type === 'content_block_start') {
        const block = ev.content_block
        if (block?.type === 'tool_use' && typeof block.id === 'string') {
          if (!parentId) currentMessageHasToolUse = true
          inputJsonBuffers.set(block.id, '')
          emitToolStart(block, parentId, 'pending')
        }
      } else if (ev.type === 'content_block_delta') {
        const delta = ev.delta
        const blockIdx = Number.isInteger(ev.index) ? ev.index : 0
        if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text !== '' && !parentId) {
          if (currentStreamMessageId !== undefined) {
            streamedBlocks.add(`${currentStreamMessageId}:${blockIdx}:text`)
            streamedTextByMsg.set(currentStreamMessageId, (streamedTextByMsg.get(currentStreamMessageId) ?? '') + delta.text)
          }
          void run.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: delta.text } }, activeSessionId)
        } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking !== '' && !parentId) {
          if (currentStreamMessageId !== undefined) {
            streamedBlocks.add(`${currentStreamMessageId}:${blockIdx}:thinking`)
            streamedThinkingByMsg.set(currentStreamMessageId, (streamedThinkingByMsg.get(currentStreamMessageId) ?? '') + delta.thinking)
          }
          void run.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: delta.thinking } }, activeSessionId)
        } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const toolIds = [...inputJsonBuffers.keys()]
          const latestId = toolIds.at(-1)
          if (latestId !== undefined) inputJsonBuffers.set(latestId, (inputJsonBuffers.get(latestId) ?? '') + delta.partial_json)
        }
      } else if (ev.type === 'message_delta') {
        if (!parentId && ev.delta?.stop_reason) {
          currentMessageStopReason = ev.delta.stop_reason
          if (ev.delta.stop_reason === 'tool_use') {
            sawCompletionSignal = false
          } else if (!currentMessageHasToolUse) {
            sawCompletionSignal = true
          }
        }
      } else if (ev.type === 'message_stop') {
        if (!parentId) {
          if (currentMessageStopReason !== 'tool_use' && !currentMessageHasToolUse) {
            sawCompletionSignal = true
          } else {
            sawCompletionSignal = false
          }
          maybeArmHangRecovery()
        }
      }
      return
    }

    if (msg.type === 'assistant') {
      const message = msg.message ?? {}
      const parentId = msg.parent_tool_use_id ?? undefined
      const msgId = typeof message.id === 'string' && message.id !== '' ? message.id : undefined
      if (!parentId && typeof message.model === 'string') {
        observeMessageModel(message.model)
      }
      const content = Array.isArray(message.content) ? message.content : []
      let hasToolUse = false
      for (let i = 0; i < content.length; i += 1) {
        const block = content[i]
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string' && block.text !== '' && !parentId) {
          const key = msgId ? `${msgId}:${i}:text` : undefined
          let skip = key !== undefined && streamedBlocks.has(key)
          if (!skip && msgId) {
            const buf = streamedTextByMsg.get(msgId)
            if (typeof buf === 'string' && buf !== '' && buf.startsWith(block.text)) {
              skip = true
              streamedTextByMsg.set(msgId, buf.slice(block.text.length))
            }
          }
          if (!skip) {
            if (key !== undefined) streamedBlocks.add(key)
            void run.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: block.text } }, activeSessionId)
          }
        } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking !== '' && !parentId) {
          const key = msgId ? `${msgId}:${i}:thinking` : undefined
          let skip = key !== undefined && streamedBlocks.has(key)
          if (!skip && msgId) {
            const buf = streamedThinkingByMsg.get(msgId)
            if (typeof buf === 'string' && buf !== '' && buf.startsWith(block.thinking)) {
              skip = true
              streamedThinkingByMsg.set(msgId, buf.slice(block.thinking.length))
            }
          }
          if (!skip) {
            if (key !== undefined) streamedBlocks.add(key)
            void run.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: block.thinking } }, activeSessionId)
          }
        } else if (block.type === 'tool_use' && typeof block.id === 'string') {
          hasToolUse = true
          inputJsonBuffers.delete(block.id)
          emitToolStart(block, parentId, 'in_progress')
        }
      }
      if (!parentId) {
        if (hasToolUse || message.stop_reason === 'tool_use') {
          sawCompletionSignal = false
        } else if (message.stop_reason) {
          sawCompletionSignal = true
        }
      }
      maybeArmHangRecovery()
      return
    }

    if (msg.type === 'user') {
      const parentId = msg.parent_tool_use_id ?? undefined
      const content = Array.isArray(msg.message?.content) ? msg.message.content : []
      if (!parentId && content.some(b => b?.type === 'tool_result')) {
        sawCompletionSignal = false
      }
      for (const block of content) {
        if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
        activeTools.delete(block.tool_use_id)
        if (skippedToolIds.has(block.tool_use_id)) continue
        const existing = run.tools.get(block.tool_use_id)
        const { blocks, textOut } = extractResultBlocks(block.content, msg.tool_use_result)
        const existingDiffs = Array.isArray(existing?.content)
          ? existing.content.filter(item => item?.type === 'diff')
          : []
        const mergedContent = [...existingDiffs, ...blocks]
        const isExec = existing?.kind === 'execute'
        void run.onUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: block.tool_use_id,
          status: block.is_error === true ? 'failed' : 'completed',
          ...(mergedContent.length > 0 ? { content: mergedContent } : {}),
          rawOutput: msg.tool_use_result ?? textOut,
          ...(isExec && textOut ? { _meta: { ...claudeMeta(existing?.structuredName, parentId), terminal_output: { data: textOut } } } : {}),
        }, activeSessionId)
      }
      maybeArmHangRecovery()
      return
    }

    if (msg.type === 'result') {
      clearHangTimers()
      if (msg.startup_failure_reason === 'resume_target_not_found') {
        resumeRejected = true
        for (const entry of pendingControls.values()) {
          entry.reject(Object.assign(new Error(msg.errors?.[0] || 'Session not found'), { code: -32002 }))
        }
        pendingControls.clear()
        return
      }
      const u = msg.usage
      const usage = u && typeof u === 'object' ? (() => {
        const inputTokens = u.input_tokens ?? 0
        const cachedReadTokens = u.cache_read_input_tokens ?? 0
        const cachedWriteTokens = u.cache_creation_input_tokens ?? 0
        const outputTokens = u.output_tokens ?? 0
        const thoughtTokens = u.output_tokens_details?.thinking_tokens
        return {
          inputTokens,
          outputTokens,
          cachedReadTokens,
          cachedWriteTokens,
          totalTokens: inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens,
          ...(Number.isInteger(thoughtTokens) ? { thoughtTokens } : {}),
        }
      })() : undefined
      const settle = activePrompt
      activePrompt = undefined
      if (!settle) return
      if (msg.is_error === true) {
        settle.reject(classifyClaudeFailure(msg))
      } else {
        const stop = msg.stop_reason === 'max_tokens' ? 'max_tokens' : run.cancelled ? 'cancelled' : 'end_turn'
        settle.resolve({ stopReason: stop, usage })
      }
    }
  }

  const spawnProcess = async ({ sessionId, resumeId, fork = false, systemPromptText, mcpServers, meta }) => {
    teardownProcess()
    resumeRejected = false
    spawnedResumeId = resumeId
    let args
    let spawned
    try {
      args = buildCliArgs({ sessionId, resumeId, fork, systemPromptText, mcpServers, meta })
      spawned = run.spawnChild(run.spec.command, args, { env: run.spec.env, cwd: run.spec.cwd })
    } catch (err) {
      cleanupPromptFiles()
      throw err
    }
    const currentChild = spawned.child
    child = currentChild
    const cleanOnExit = () => { if (child === currentChild) cleanupPromptFiles() }
    spawned.gone.then(cleanOnExit, cleanOnExit)
    splitter = lineSplitter(handleMessage)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => splitter?.push(chunk))
    child.stdout.on('end', () => splitter?.flush())

    let resp
    try {
      resp = await Promise.race([
        sendControl({ subtype: 'initialize' }),
        spawned.gone.then(
          () => { throw new Error(`${run.spec.name} exited during initialize`) },
          err => { throw err },
        ),
      ])
    } catch (err) {
      const wasResumeRejected = resumeRejected
      teardownProcess()
      if (wasResumeRejected && err?.code !== -32002) {
        throw Object.assign(err, { code: -32002 })
      }
      if (wasResumeRejected) resumeRejected = true
      throw err
    }
    initResult = resp
    rawModels = Array.isArray(resp.models) ? resp.models : []
    reportedModelId = undefined
    if (typeof resp.current_model === 'string' && resp.current_model !== '' && currentModelId === undefined) {
      currentModelId = resp.current_model
    }
    currentMode = resp.current_permission_mode || currentMode
    currentFast = resp.fast_mode_state === 'on'
    run.availableCommands = Array.isArray(resp.commands)
      ? resp.commands.map(c => c?.name).filter(n => typeof n === 'string' && n !== '')
      : []
    initialized = true
    return resp
  }

  const applyOptions = () => {
    const built = buildModelOptions(rawModels, currentModelId, currentFast, currentEffort)
    run.modes = {
      currentModeId: currentMode,
      availableModes: CLAUDE_MODES.map(m => ({ ...m })),
    }
    run.takeOptions(built, undefined)
  }

  const conn = {
    async initialize() {
      const continuityResume = run.spec.continuity?.sessionId
      const initialIdentity = run.spec.beforeSession ? undefined : run.spec.botIdentity?.()
      sessionSystemPromptText = initialIdentity
      sessionMcpServers = run.spec.mcpServers ?? []
      sessionMeta = run.spec.sessionMeta
      activeSessionId = continuityResume || randomUUID()

      try {
        await spawnProcess({
          sessionId: activeSessionId,
          resumeId: continuityResume,
          systemPromptText: sessionSystemPromptText,
          mcpServers: sessionMcpServers,
          meta: sessionMeta,
        })
      } catch (err) {
        if (continuityResume && (err?.code === -32002 || resumeRejected)) {
          // Resumed session failed during initialize; fresh process starts on fallback newSession()
          activeSessionId = randomUUID()
          await spawnProcess({
            sessionId: activeSessionId,
            systemPromptText: sessionSystemPromptText,
            mcpServers: sessionMcpServers,
            meta: sessionMeta,
          })
          resumeRejected = true
        } else {
          throw err
        }
      }

      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'claude-code', version: initResult?.claude_code_version ?? 'native' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {}, fork: {}, systemPrompt: {} },
        },
        authMethods: [],
      }
    },

    async resumeSession(params) {
      if (resumeRejected) {
        throw Object.assign(new Error('No conversation found for session'), { code: -32002 })
      }
      const wantPromptText = params?.systemPrompt?.content?.map(b => b?.text ?? '').join('')
      const nextIdentity = wantPromptText || sessionSystemPromptText
      const nextServers = params?.mcpServers ?? sessionMcpServers
      const nextMeta = params?._meta ?? sessionMeta
      const needsRespawn = !initialized
        || spawnedResumeId !== params.sessionId
        || nextIdentity !== sessionSystemPromptText
        || JSON.stringify(mcpServersConfig(nextServers)) !== JSON.stringify(mcpServersConfig(sessionMcpServers))
        || JSON.stringify(nextMeta ?? null) !== JSON.stringify(sessionMeta ?? null)
      if (needsRespawn) {
        sessionSystemPromptText = nextIdentity
        sessionMcpServers = nextServers
        sessionMeta = nextMeta
        await spawnProcess({
          sessionId: params.sessionId,
          resumeId: params.sessionId,
          systemPromptText: sessionSystemPromptText,
          mcpServers: sessionMcpServers,
          meta: sessionMeta,
        })
      }
      activeSessionId = params.sessionId
      sessionStarted = true
      applyOptions()
      return { modes: run.modes, configOptions: run.options }
    },

    async newSession(params) {
      const wantPromptText = params?.systemPrompt?.content?.map(b => b?.text ?? '').join('')
      const nextIdentity = wantPromptText || sessionSystemPromptText
      const nextServers = params?.mcpServers ?? sessionMcpServers
      const nextMeta = params?._meta ?? sessionMeta
      const needsRespawn = !initialized || resumeRejected || nextIdentity !== sessionSystemPromptText
        || JSON.stringify(mcpServersConfig(nextServers)) !== JSON.stringify(mcpServersConfig(sessionMcpServers))
        || JSON.stringify(nextMeta ?? null) !== JSON.stringify(sessionMeta ?? null)
      if (needsRespawn) {
        activeSessionId = randomUUID()
        sessionSystemPromptText = nextIdentity
        sessionMcpServers = nextServers
        sessionMeta = nextMeta
        await spawnProcess({
          sessionId: activeSessionId,
          systemPromptText: sessionSystemPromptText,
          mcpServers: sessionMcpServers,
          meta: sessionMeta,
        })
      }
      sessionStarted = true
      applyOptions()
      return { sessionId: activeSessionId, modes: run.modes, configOptions: run.options }
    },

    async forkSession(params) {
      const source = params.sessionId
      const forkedId = randomUUID()
      sessionMcpServers = params.mcpServers ?? sessionMcpServers
      const wantPromptText = params?.systemPrompt?.content?.map(b => b?.text ?? '').join('')
      if (wantPromptText) sessionSystemPromptText = wantPromptText
      await spawnProcess({
        sessionId: forkedId,
        resumeId: run.prompts > 0 ? source : undefined,
        fork: run.prompts > 0,
        systemPromptText: sessionSystemPromptText,
        mcpServers: sessionMcpServers,
        meta: sessionMeta,
      })
      activeSessionId = forkedId
      sessionStarted = true
      applyOptions()
      return { sessionId: activeSessionId, modes: run.modes, configOptions: run.options }
    },

    async closeSession(params) {
      if (params?.sessionId === undefined || params.sessionId === activeSessionId) {
        sessionStarted = false
      }
    },

    async setSessionMode({ modeId }) {
      currentMode = modeId
      if (initialized) {
        await sendControl({ subtype: 'set_permission_mode', mode: modeId })
      }
      run.modes = { ...run.modes, currentModeId: modeId }
    },

    async setSessionConfigOption({ configId, value }) {
      if (configId === 'model') {
        const resp = initialized ? await sendControl({ subtype: 'set_model', model: value }) : undefined
        currentModelId = typeof resp?.model === 'string' && resp.model !== '' ? resp.model : value
        reportedModelId = undefined
      } else if (configId === 'thought_level') {
        if (initialized) {
          await sendControl({ subtype: 'apply_flag_settings', settings: { effortLevel: value === 'default' ? null : value } })
        }
        currentEffort = value
      } else if (configId === 'speed' || configId === 'fast') {
        const nextFast = value === 'on'
        if (initialized) {
          await sendControl({ subtype: 'apply_flag_settings', settings: { fastMode: nextFast } })
        }
        currentFast = nextFast
      }
      applyOptions()
      return { configOptions: run.options }
    },

    async prompt({ sessionId, prompt }) {
      if (activePrompt !== undefined) throw new Error(`${run.spec.name} is already answering`)
      if (!sessionStarted) throw new Error(`${run.spec.name} session is not open`)
      clearHangTimers()
      activeTools.clear()
      skippedToolIds.clear()
      activePermissions.clear()
      activeElicitations.clear()
      activeHooks.clear()
      currentStreamMessageId = undefined
      streamedBlocks.clear()
      streamedTextByMsg.clear()
      streamedThinkingByMsg.clear()
      inputJsonBuffers.clear()
      sawCompletionSignal = false
      currentMessageStopReason = undefined
      currentMessageHasToolUse = false
      return new Promise((resolve, reject) => {
        activePrompt = { resolve, reject }
        try {
          sendLine({
            type: 'user',
            session_id: sessionId || activeSessionId,
            parent_tool_use_id: null,
            message: { role: 'user', content: toClaudePromptBlocks(prompt) },
          })
        } catch (err) {
          activePrompt = undefined
          reject(err)
        }
      })
    },

    async steer({ sessionId, prompt }) {
      if (activePrompt === undefined) throw new Error('No active turn to steer')
      sendLine({
        type: 'user',
        session_id: sessionId || activeSessionId,
        parent_tool_use_id: null,
        message: { role: 'user', content: toClaudePromptBlocks(prompt) },
      })
      return true
    },

    async compact({ sessionId }) {
      if (activePrompt !== undefined) return false
      await conn.prompt({ sessionId: sessionId || activeSessionId, prompt: [{ type: 'text', text: '/compact' }] })
      return true
    },

    async cancel() {
      if (!activePrompt || !initialized) return
      await sendControl({ subtype: 'interrupt' }, { timeoutMs: 2_000 }).catch(() => {})
    },

    dispose() {
      if (disposed) return
      disposed = true
      clearHangTimers()
      for (const ac of activePermissions.values()) ac.abort()
      for (const ac of activeElicitations.values()) ac.abort()
      for (const entry of pendingControls.values()) {
        entry.reject(new Error(`${run.spec.name} disposed`))
      }
      pendingControls.clear()
      if (activePrompt) {
        const settle = activePrompt
        activePrompt = undefined
        settle.reject(new Error(`${run.spec.name} disposed`))
      }
      child = undefined
      splitter = undefined
      cleanupPromptFiles()
    },
  }

  return conn
}

export class ClaudeNativeRun extends AgentRun {
  constructor(spec) {
    super({ ...spec, driver: 'claude-native' })
  }
}
