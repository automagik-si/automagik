// Replays M1-STABLE and M2 records while signed out. All signed-in replies are SIMULATED.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'

const [world, version, ...args] = process.argv.slice(2)
const read = name => readFileSync(new URL(name, import.meta.url), 'utf8')
const trace = entry => {
  appendFileSync(join(world, 'trace.jsonl'), `${JSON.stringify({ pid: process.pid, ...entry })}\n`)
}
const env = Object.fromEntries([
  'HOME', 'GROK_HOME', 'GROK_DISABLE_API_KEY_AUTH', 'GROK_DISABLE_AUTOUPDATER',
].map(key => [key, process.env[key]]))
const cli = args.includes('--version') ? 'version' : args.includes('login') ? 'login' : 'agent'
trace({ cli, version, args, env, hasApiKey: 'XAI_API_KEY' in process.env })

// Shapes from the Grok Build 1.0.45 billing.rs tests and wire structs.
const includedBilling = { config: {
  creditUsagePercent: 25,
  currentPeriod: { start: '2026-11-30T00:00:00Z', end: '2026-12-07T00:00:00Z' },
  prepaidBalance: {},
} }
const disabledTopup = { rule: {} }

if (cli === 'version') {
  process.stdout.write(read('grok-version-1.0.104.txt').replace('1.0.104', version))
  process.exitCode = 0
} else if (cli === 'login') {
  process.stderr.write(read('grok-login-device-auth-stderr-1.0.104.redacted.txt'))
  const confirmation = join(world, 'confirm')
  const end = Date.now() + 12_000
  while (!existsSync(confirmation) && Date.now() < end) await sleep(20)
  if (existsSync(confirmation) && env.GROK_HOME) {
    mkdirSync(env.GROK_HOME, { recursive: true })
    writeFileSync(join(env.GROK_HOME, 'auth.json'), '{}')
  } else {
    process.exitCode = 1
  }
} else {
  const initialize = JSON.parse(read('grok-acp-initialize-1.0.104.json')).result
  const signedOut = JSON.parse(read('grok-acp-session-new-signed-out-1.0.104.wire.jsonl')).error
  const signedIn = env.GROK_HOME && existsSync(join(env.GROK_HOME, 'auth.json'))
  const controlPath = join(world, 'acp-test-config.json')
  const readControl = () => existsSync(controlPath) ? JSON.parse(readFileSync(controlPath, 'utf8')) : {}
  const control = readControl()
  const cachedToken = control.cachedToken ?? signedIn
  const sessionId = 'simulated-grok-session'
  // SIMULATED: the signed-in session starts in the default ask mode from §7.1.
  const modes = { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] }
  let currentValue = 'default'
  const configOptions = () => [{
    id: 'model', category: 'model', name: 'Model', type: 'select', currentValue,
    options: [
      ['default', 'Auto'], ['grok-4.7', 'Grok 4.7'], ['claude-opus-x', 'Third-party model'],
      ['grok-4.5', 'Grok 4.5'],
    ].map(([value, name]) => ({ value, name })),
  }]
  const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  const update = update => send({ method: 'session/update', params: { sessionId, update } })
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line)
    if (method === undefined) continue
    trace({
      method,
      ...(method === 'authenticate' ? {
        methodId: params.methodId, headless: params._meta?.headless,
      } : {}),
      ...(method === 'session/set_config_option' ? { configId: params.configId } : {}),
    })
    if (id === undefined) continue
    if (method === 'initialize') {
      // SIMULATED: the real signed-in method list will be measured in stage 6.
      const authMethods = cachedToken
        ? [...initialize.authMethods, { id: 'cached_token', name: 'Cached token' }]
        : initialize.authMethods
      send({ id, result: { ...initialize, authMethods } })
    } else if (method === 'authenticate') {
      if (control.auth === 'wait') continue
      if (control.auth === 'error') send({ id, error: { code: -32603, message: 'Fake failure' } })
      else send(cachedToken && control.auth !== 'required'
        && params.methodId === 'cached_token' && params._meta?.headless === true
        ? { id, result: { _meta: control.authMeta ?? { is_team_principal: false, backend_billed: false } } }
        : { id, error: signedOut })
    } else if (method === '_x.ai/billing' || method === '_x.ai/auto-topup-rule') {
      const billing = method === '_x.ai/billing'
      const latest = readControl()
      if (!signedIn || latest.billingRefused) {
        // Measured signed-out errors from Grok Build 1.0.104 (M2).
        send({ id, error: { code: -32000, message: 'Authentication required',
          data: billing ? 'Authentication required to fetch billing data'
            : 'Authentication required to fetch auto top-up rule' } })
      } else {
        const result = billing ? latest.billing ?? includedBilling : latest.topup ?? disabledTopup
        send({ id, result })
      }
    } else if (method === 'session/new') {
      send(signedIn ? { id, result: { sessionId, modes, configOptions: configOptions() } }
        : { id, error: signedOut })
    } else if (method === 'session/set_config_option') {
      if (!control.rejectModel) currentValue = params.value
      send({ id, result: { configOptions: configOptions() } })
    } else if (method === 'session/prompt') {
      if (params.prompt.some(part => part.text?.includes('report a tool'))) {
        update({ sessionUpdate: 'tool_call', toolCallId: 'fake-tool', title: 'Fake read',
          kind: 'read', status: 'pending' })
      } else {
        update({ sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'SIMULATED Grok reply' } })
      }
      send({ id, result: { stopReason: 'end_turn' } })
    } else if (method === 'session/set_mode') {
      send({ id, result: {} })
    } else {
      send({ id, error: { code: -32601, message: 'Method not found' } })
    }
  }
}
