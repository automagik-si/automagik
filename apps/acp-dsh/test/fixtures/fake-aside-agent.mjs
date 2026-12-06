import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { PROTOCOL_VERSION, RequestError, ndJsonStream } from '@agentclientprotocol/sdk/unstable'
import { serveAgent } from '../../dev/serve-agent.mjs'
import { AGY_SETTINGS_FAILED, agyOffPaths } from '../../src/host/agy-off.js'
import { lineSplitter } from '../../src/host/lines.js'

const [traceFile, replyFile, version, mode, startModel, systemCapability, provider, ...args] =
  process.argv.slice(2)
const trace = (event, fields = {}) => appendFileSync(traceFile,
  JSON.stringify({ event, pid: process.pid, ...fields }) + '\n')
const controls = () => JSON.parse(readFileSync(replyFile, 'utf8'))
const spawnChildren = () => {
  const children = [false, true].map(detached => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached, stdio: 'ignore' })
    trace('child', { pid: child.pid })
    return once(child, 'exit')
  })
  // Keep the fake parent available to reap children killed by the host, including the detached one.
  process.once('SIGTERM', () => { void Promise.all(children).then(() => process.exit(0)) })
}
const waitGate = async name => {
  trace('held', { gate: name })
  const gate = join(dirname(replyFile), name)
  while (!existsSync(gate)) await delay(5)
}
const replyForPrompt = prompt => {
  const config = controls()
  const path = /^SKR\w+ chunk [^\n]* path=([^\n]+)$/m.exec(prompt.at(-1)?.text ?? '')?.[1]
  return { ...config, ...config.byPath?.[path] }
}
const flagValue = name => {
  const idx = args.indexOf(name)
  return idx >= 0 ? args[idx + 1] : undefined
}
const concreteClaudeModel = (value, list) => {
  const entry = list?.find(choice => choice.value === value)
  const match = /^(Sonnet|Opus|Haiku|Fable)\s+(\d+(?:\.\d+)*)$/i.exec(entry?.name ?? '')
  return match ? `claude-${match[1].toLowerCase()}-${match[2].replaceAll('.', '-')}` : value
}

trace('start', { cwd: process.cwd(), args })

if (provider === 'acp-codex' && args.includes('app-server')) {
  let model = startModel
  let finish
  let turnSeq = 0
  let interrupted = false
  const send = obj => process.stdout.write(`${JSON.stringify(obj)}\n`)
  const replyRpc = (id, result, error) => send(error !== undefined
    ? { jsonrpc: '2.0', id, error }
    : { jsonrpc: '2.0', id, result })
  const notify = (method, params) => send({ jsonrpc: '2.0', method, params })
  const fromCodexInput = input => (Array.isArray(input) ? input : []).map(item => {
    if (item?.type === 'text') return { type: 'text', text: item.text ?? '' }
    if (item?.type === 'image' && typeof item.url === 'string') {
      const m = /^data:([^;]+);base64,(.*)$/.exec(item.url)
      return m ? { type: 'image', mimeType: m[1], data: m[2] } : { type: 'image', url: item.url }
    }
    return item
  })
  const splitter = lineSplitter(line => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    const { id, method, params = {} } = msg
    if (method === 'initialize') {
      if (controls().traceInitialize) trace('initialize')
      replyRpc(id, { serverInfo: { name: 'codex', version } })
      return
    }
    if (method === 'model/list') {
      const reply = controls()
      const defaultSlug = reply.reportModel ?? model
      const slugs = reply.models
        ?? [...new Set(['gpt-6.2-sol', 'gpt-5.6-luna', 'gpt-5.5', startModel, defaultSlug])]
      const modalities = reply.canReadImages ? ['text', 'image'] : ['text']
      const data = reply.omitModel ? [] : slugs.map(slug => ({
        id: slug,
        model: slug,
        displayName: slug,
        isDefault: slug === defaultSlug,
        inputModalities: modalities,
        ...(reply.models ? {
          defaultReasoningEffort: 'low',
          supportedReasoningEfforts: ['low', 'high'].map(reasoningEffort => ({ reasoningEffort })),
        } : {}),
      }))
      replyRpc(id, { data })
      return
    }
    if (method === 'account/read') {
      const reply = controls()
      replyRpc(id, reply.needsSignIn
        ? { account: null, requiresOpenaiAuth: true }
        : { account: { email: 'fixture@example.test' }, requiresOpenaiAuth: false })
      return
    }
    if (method === 'thread/start') {
      const reply = controls()
      if (reply.reportModel) model = reply.reportModel
      if (typeof params.model === 'string' && params.model !== '') model = params.model
      trace('new', { cwd: params.cwd, mcpServers: [], systemPrompt: params.developerInstructions })
      const requestedMode = params.config?.default_permissions
        ? `permission-profile:${params.config.default_permissions}`
        : (params.sandbox || 'read-only')
      if (requestedMode !== mode) {
        replyRpc(id, undefined, { code: -32602, message: `Unsupported mode ${requestedMode}` })
        return
      }
      trace('mode', { modeId: requestedMode })
      replyRpc(id, { thread: { id: 'aside-fixture' }, model })
      return
    }
    if (method === 'thread/unsubscribe') {
      trace('close')
      replyRpc(id, {})
      return
    }
    if (method === 'turn/interrupt') {
      interrupted = true
      finish?.()
      replyRpc(id, {})
      return
    }
    if (method === 'turn/start') {
      const prompt = fromCodexInput(params.input)
      if (typeof params.model === 'string' && params.model !== '') model = params.model
      trace('prompt', { prompt, model })
      const reply = replyForPrompt(prompt)
      if (reply.child) spawnChildren()
      if (reply.quota) {
        replyRpc(id, undefined, {
          code: -32603,
          message: 'Fictitious private detail',
          data: { codexErrorInfo: { usageLimitExceeded: {} } },
        })
        return
      }
      const turnId = `turn-${++turnSeq}`
      interrupted = false
      replyRpc(id, { turn: { id: turnId } })
      void (async () => {
        if (reply.hang) await new Promise(resolve => { finish = resolve })
        if (interrupted) {
          notify('turn/completed', { threadId: params.threadId, turn: { id: turnId, status: 'interrupted' } })
          return
        }
        if (reply.drift) {
          notify('item/started', {
            threadId: params.threadId,
            item: { type: 'commandExecution', id: 'drift', command: 'fixture', status: 'inProgress' },
          })
        }
        for (const text of reply.chunks ?? [reply.text ?? 'Fixture response.']) {
          notify('item/agentMessage/delta', { threadId: params.threadId, delta: text })
        }
        if (reply.gate) await waitGate(reply.gate)
        if (reply.modelUpdates) {
          for (const next of reply.modelUpdates) {
            model = typeof next === 'string' ? next : next.value
            trace('model-update', { model })
            notify('model/rerouted', { toModel: model })
          }
        }
        if (reply.textThenTool) {
          trace('text-sent')
          trace('tool-announced')
          notify('item/started', {
            threadId: params.threadId,
            item: { type: 'commandExecution', id: 'fixture', command: 'fixture', status: 'inProgress' },
          })
        }
        if (reply.gate || reply.modelUpdates) trace('end-turn')
        notify('turn/completed', {
          threadId: params.threadId,
          turn: { id: turnId, status: reply.stopReason === 'cancelled' ? 'interrupted' : 'completed' },
        })
      })()
      return
    }
    if (id !== undefined) replyRpc(id, {})
  })
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => splitter.push(chunk))
  process.stdin.on('end', () => splitter.flush())
} else if (provider === 'acp-claude' && args.includes('--print')) {
  let model = startModel
  let choices
  let finish
  let tracedNew = false
  let driftSeq = 0
  const send = obj => process.stdout.write(`${JSON.stringify(obj)}\n`)
  const replyControl = (request_id, response, isError = false) => send({
    type: 'control_response',
    response: isError
      ? { subtype: 'error', request_id, error: String(response) }
      : { subtype: 'success', request_id, response },
  })
  const hasSystemPrompt = args.includes('--append-system-prompt') || args.includes('--append-system-prompt-file')
  const readSystemPrompt = () => {
    const inline = flagValue('--append-system-prompt')
    if (inline !== undefined) return inline
    const file = flagValue('--append-system-prompt-file')
    return file !== undefined ? readFileSync(file, 'utf8') : undefined
  }
  const traceNewOnce = () => {
    if (tracedNew) return
    tracedNew = true
    const mcpFile = flagValue('--mcp-config')
    trace('new', {
      cwd: process.cwd(),
      args,
      mcpServers: mcpFile ? Object.keys(JSON.parse(readFileSync(mcpFile, 'utf8')).mcpServers ?? {}) : [],
      systemPrompt: readSystemPrompt(),
      tools: flagValue('--tools'),
      settingSources: flagValue('--setting-sources'),
      disallowedTools: flagValue('--disallowedTools'),
      allowDangerouslySkipPermissions: args.includes('--allow-dangerously-skip-permissions'),
    })
  }
  const fromClaudeContent = content => (Array.isArray(content) ? content : []).map(block => {
    if (block?.type === 'text') return { type: 'text', text: block.text ?? '' }
    if (block?.type === 'image' && block.source?.type === 'base64') {
      return { type: 'image', mimeType: block.source.media_type, data: block.source.data }
    }
    return block
  })
  const splitter = lineSplitter(line => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg.type === 'control_request') {
      const { request_id, request = {} } = msg
      if (request.subtype === 'initialize') {
        if (controls().traceInitialize) trace('initialize')
        const reply = controls()
        if (reply.reportModel) model = reply.reportModel
        choices = reply.models?.map(value => ({ value, name: value })) ?? reply.modelChoices
        const listed = reply.omitModel ? [] : (choices
          ?? [...new Set(['gpt-6.2-sol', 'gpt-5.5', model])].map(value => ({ value, name: value })))
          .map(({ value, name }) => ({ value, displayName: name }))
        if (hasSystemPrompt) traceNewOnce()
        replyControl(request_id, {
          claude_code_version: version,
          models: listed,
          current_model: model,
          current_permission_mode: mode,
        })
        return
      }
      if (request.subtype === 'set_model') {
        model = request.model
        if (choices) trace('model-selected', { model })
        replyControl(request_id, {})
        return
      }
      if (request.subtype === 'set_permission_mode') {
        trace('mode', { modeId: request.mode })
        replyControl(request_id, {})
        return
      }
      if (request.subtype === 'interrupt') {
        finish?.()
        replyControl(request_id, {})
        return
      }
      replyControl(request_id, {})
      return
    }
    if (msg.type === 'user') {
      traceNewOnce()
      const prompt = fromClaudeContent(msg.message?.content)
      trace('prompt', { prompt, model })
      const reply = replyForPrompt(prompt)
      if (reply.child) spawnChildren()
      void (async () => {
        if (reply.quota) {
          send({ type: 'result', is_error: true, error_kind: 'rate_limit', result: "You've hit your limit" })
          return
        }
        if (reply.hang) await new Promise(resolve => { finish = resolve })
        if (reply.drift) {
          send({
            type: 'stream_event',
            event: {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', id: 'drift', name: 'Bash', input: { command: 'fixture' } },
            },
          })
        }
        for (const text of reply.chunks ?? [reply.text ?? 'Fixture response.']) {
          send({
            type: 'stream_event',
            event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
          })
        }
        if (reply.gate) await waitGate(reply.gate)
        if (reply.modelUpdates) {
          for (const next of reply.modelUpdates) {
            model = typeof next === 'string' ? next : next.value
            if (typeof next !== 'string') choices = next.choices
            trace('model-update', { model, ...(choices ? { choices } : {}) })
            send({
              type: 'stream_event',
              event: {
                type: 'message_start',
                message: { id: `msg_drift_${++driftSeq}`, model: concreteClaudeModel(model, choices) },
              },
            })
          }
        }
        if (reply.textThenTool) {
          trace('text-sent')
          trace('tool-announced')
          send({
            type: 'stream_event',
            event: {
              type: 'content_block_start',
              index: 1,
              content_block: { type: 'tool_use', id: 'fixture', name: 'Bash', input: { command: 'fixture' } },
            },
          })
        }
        if (reply.gate || reply.modelUpdates) trace('end-turn')
        send({ type: 'result', is_error: false, stop_reason: reply.stopReason ?? 'end_turn', result: '' })
      })()
    }
  })
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => splitter.push(chunk))
  process.stdin.on('end', () => splitter.flush())
} else {
  const modelOption = () => [{ id: 'model', name: 'Model', type: 'select', category: 'model',
    currentValue: model, options: choices ?? [...new Set(['gpt-6.2-sol', 'gpt-5.5', model])].map(value => ({ value, name: value })) }]
  const effortOption = () => ({
    id: 'thought_level', name: 'Effort', type: 'select', category: 'thought_level', currentValue: effort,
    options: ['low', 'high'].map(value => ({ value, name: value })),
  })
  const configOptions = () => [...modelOption(), ...(controls().models ? [effortOption()] : [])]
  let effort = 'low'
  let model = startModel
  let choices
  let finish
  const profileArg = args.indexOf('--cli_dir_name')
  const wire = serveAgent({
    async initialize() {
      if (controls().traceInitialize) trace('initialize')
      return { protocolVersion: PROTOCOL_VERSION, agentInfo: { name: 'Fixture', version },
        agentCapabilities: {
          ...(systemCapability === 'on' ? { sessionCapabilities: { systemPrompt: {} } } : {}),
          ...(controls().canReadImages ? { promptCapabilities: { image: true } } : {}),
        },
      }
    },
    async newSession({ cwd, mcpServers, systemPrompt, _meta }) {
      trace('new', { cwd, mcpServers, systemPrompt, meta: _meta })
      const reply = controls()
      if (reply.needsSignIn) throw RequestError.authRequired()
      if (reply.reportModel) model = reply.reportModel
      choices = reply.models?.map(value => ({ value, name: value })) ?? reply.modelChoices
      const codex = provider === 'acp-codex'
      const modelId = slug => codex ? slug + '[high]' : slug
      if (profileArg >= 0) {
        const { agentFile, settingsFile, logDir } = agyOffPaths(process.env.HOME, args[profileArg + 1])
        trace('agy-off', {
          ...(reply.child || reply.artifactAt ? { agentFile, settingsFile } : {}),
          agent: readFileSync(agentFile, 'utf8'),
          settings: JSON.parse(readFileSync(settingsFile, 'utf8')),
        })
        mkdirSync(logDir, { recursive: true })
        const failure = reply.agySettingsFailed
        writeFileSync(join(logDir, `acp-server-20261125_120000-${process.pid}.log`),
          failure ? AGY_SETTINGS_FAILED + ' fixture failure' : 'fixture settings loaded')
      }
      return { sessionId: 'aside-fixture', configOptions: reply.omitModel ? [] : configOptions(),
        ...(!reply.omitModel && (codex || reply.sessionModel !== undefined) ? {
          models: { currentModelId: reply.sessionModel ?? modelId(model),
            availableModels: modelOption()[0].options.map(({ value, name }) => ({ modelId: modelId(value), name })) },
        } : {}),
        modes: { currentModeId: 'other',
          availableModes: ['other', mode].map(id => ({ id, name: id })) },
      }
    },
    async authenticate() { trace('authenticate') },
    async setSessionMode({ modeId }) { trace('mode', { modeId }) },
    async setSessionConfigOption({ configId, value }) {
      if (controls().models) trace('config', { configId, value })
      if (configId === 'thought_level') effort = value
      else {
        model = value
        if (choices) trace('model-selected', { model })
      }
      return { configOptions: configOptions() }
    },
    async closeSession() { trace('close') },
    async cancel() { finish?.() },
    async prompt({ sessionId, prompt }) {
      trace('prompt', { prompt, model })
      const update = update => wire.sessionUpdate({ sessionId, update })
      const reply = replyForPrompt(prompt)
      if (reply.child) spawnChildren()
      if (reply.quota) {
        throw RequestError.internalError({ codexErrorInfo: { usageLimitExceeded: {} } },
          'Fictitious private detail')
      }
      if (reply.hang) await new Promise(resolve => { finish = resolve })
      if (reply.ask) {
        const toolCall = reply.ask === 'image'
          ? { toolCallId: 'image', title: 'Generating image', name: 'generate_image' }
          : { toolCallId: 'fake', title: 'Make a fixture change', kind: 'execute' }
        if (reply.ask === 'image') await update({ sessionUpdate: 'tool_call', ...toolCall, status: 'pending' })
        const answer = await wire.requestPermission({
          sessionId,
          toolCall,
          options: [{ kind: 'allow_once', optionId: 'yes', name: 'Allow' },
            { kind: 'reject_once', optionId: 'no', name: 'Reject' }],
        })
        trace('permission', { answer: answer.outcome })
        if (answer.outcome.optionId === 'yes') trace('tool-ran')
      }
      if (reply.drift) await update({
        sessionUpdate: 'tool_call', toolCallId: 'drift', status: 'pending', title: 'Fixture tool',
      })
      if (reply.inspectInput) {
        const text = prompt.at(-1)?.text ?? ''
        const file = /\bImagePaths[^\n]*?\b(input\.(?:png|jpg|webp))\b/.exec(text)?.[1]
        if (file) trace('input', { file, mode: statSync(file).mode & 0o777, bytes: readFileSync(file).toString('base64') })
      }
      if (reply.echoInput) {
        const input = join(process.cwd(), 'input.png')
        const savedPath = reply.echoInput === 'alias' ? join(process.cwd(), 'copy.png') : input
        if (reply.echoInput === 'alias') linkSync(input, savedPath)
        await update({ sessionUpdate: 'tool_call', toolCallId: 'image', title: 'Generating image', status: 'completed',
          rawOutput: { savedPath } })
      }
      for (const frame of reply.imageUpdates ?? []) {
        await wire.sessionUpdate({ sessionId: frame.sessionId ?? sessionId, update: frame.update })
      }
      if (reply.artifact) {
        const placement = reply.artifactAt ?? 'cwd'
        const profile = profileArg < 0 ? undefined : agyOffPaths(process.env.HOME, args[profileArg + 1])
        const brain = join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain')
        const folder = ({
          profile: profile?.settingsDir,
          brain: join(brain, sessionId),
          'other-session': join(brain, 'different-session'),
          outside: reply.outside,
        })[placement] ?? process.cwd()
        mkdirSync(folder, { recursive: true })
        const path = join(folder, 'PRIVATE-FIXTURE-ARTIFACT.png')
        if (placement === 'link') {
          const target = join(reply.outside, 'PRIVATE-FIXTURE-TARGET.png')
          writeFileSync(target, Buffer.from(reply.artifact, 'base64'))
          symlinkSync(target, path)
        } else {
          const png = Buffer.from(reply.artifact, 'base64')
          const data = placement === 'text' ? Buffer.from('fixture is not an image')
            : placement === 'large' ? Buffer.concat([png, Buffer.alloc(12 * 1024 * 1024)]) : png
          writeFileSync(path, data)
        }
        trace('artifact', { path, sessionFolder: join(brain, sessionId) })
        const completion = { sessionUpdate: 'tool_call_update', toolCallId: 'image', status: 'completed' }
        if (reply.artifactChannel === 'field') {
          await update({ ...completion, rawOutput: { result: { imageUri: new URL('file://' + path).href } } })
        } else if (reply.artifactChannel === 'savedPath') {
          await update({ ...completion, rawOutput: { savedPath: path } })
        } else if (reply.artifactChannel === 'message') {
          await update(completion)
          for (const text of ['Generated image is ', 'saved at ', path]) {
            await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
          }
        } else if (reply.artifactChannel === 'scan') {
          writeFileSync(join(folder, 'fixture.log'), 'not an image')
          await update(completion)
        } else if (reply.artifactChannel === 'scan-pair') {
          utimesSync(path, 100, 100)
          await update(completion)
          const toolCallId = 'second-image'
          await update({ sessionUpdate: 'tool_call', toolCallId, title: 'Generating image', status: 'pending' })
          const second = join(folder, 'second.png')
          writeFileSync(second, Buffer.from(reply.secondArtifact, 'base64'))
          utimesSync(second, 100, reply.artifactTie ? 100 : 200)
          writeFileSync(join(folder, 'fixture.log'), 'not an image')
          await update({ ...completion, toolCallId })
        } else {
          await update({ ...completion,
            content: [{ type: 'content', content: { type: 'text', text: `Generated image is saved at ${path}.` } }],
            ...(placement === 'profile' ? { locations: [{ path }] } : {}),
            rawOutput: { savedPath: path } })
        }
      }
      for (const text of reply.chunks ?? [reply.text ?? 'Fixture response.']) {
        await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
      }
      if (reply.gate) await waitGate(reply.gate)
      if (reply.modelUpdates) {
        for (const next of reply.modelUpdates) {
          model = typeof next === 'string' ? next : next.value
          if (typeof next !== 'string') choices = next.choices
          trace('model-update', { model, ...(choices ? { choices } : {}) })
          await update({ sessionUpdate: 'config_option_update', configOptions: modelOption() })
        }
      }
      if (reply.effortUpdate) {
        await update({ sessionUpdate: 'config_option_update', configOptions: [{
          id: 'effort', name: 'Effort', type: 'select', category: 'thought_level',
          currentValue: 'high', options: [{ value: 'high', name: 'High' }],
        }] })
      }
      if (reply.textThenTool) {
        trace('text-sent')
        trace('tool-announced')
        await update({ sessionUpdate: 'tool_call', toolCallId: 'fixture', status: 'pending', title: 'Fixture tool' })
      }
      if (reply.gate || reply.modelUpdates) trace('end-turn')
      return { stopReason: reply.stopReason ?? 'end_turn' }
    },
  }, ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))
}
