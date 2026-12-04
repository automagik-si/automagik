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

const [traceFile, replyFile, version, mode, startModel, systemCapability, provider, ...args] =
  process.argv.slice(2)
const trace = (event, fields = {}) => appendFileSync(traceFile,
  JSON.stringify({ event, pid: process.pid, ...fields }) + '\n')
const controls = () => JSON.parse(readFileSync(replyFile, 'utf8'))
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
trace('start', { cwd: process.cwd(), args })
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
    // codex-acp 2.12.0 uses ModelId strings in models and bare slugs in configOptions.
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
    const config = controls()
    const path = /^SKR\w+ chunk [^\n]* path=([^\n]+)$/m.exec(prompt.at(-1)?.text ?? '')?.[1]
    const reply = { ...config, ...config.byPath?.[path] }
    if (reply.child) {
      const children = [false, true].map(detached => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached, stdio: 'ignore' })
        trace('child', { pid: child.pid })
        return once(child, 'exit')
      })
      // Keep the fake parent available to reap children killed by the host, including the detached one.
      process.once('SIGTERM', () => { void Promise.all(children).then(() => process.exit(0)) })
    }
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
    if (reply.gate) {
      trace('held', { gate: reply.gate })
      const gate = join(dirname(replyFile), reply.gate)
      while (!existsSync(gate)) await delay(5)
    }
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
