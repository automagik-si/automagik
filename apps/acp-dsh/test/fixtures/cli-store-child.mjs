// Child of harness-env.test.js, started under test/harness-resolve.mjs with the desktop
// session's AUTOMAGIK_APP_BROWSER and AUTOMAGIK_PNPM in its environment. It applies the plugin
// as the tests do (no cliStore handed in, no CLI found) and prints whether apply() built the
// real CliStore: a managed CLI that is not found reads `installing` only while a store exists.
// Any registry call is refused here and counted, so this child never reaches the network.
import { apply } from '../../index.js'

let fetches = 0
globalThis.fetch = async () => {
  fetches += 1
  throw new Error('no network in tests')
}

const services = {}
const disposers = []
const ctx = {
  logger: { warn() {}, info() {} },
  llm: { registerAdapter: () => Object.assign(() => {}, { replace() {} }), listProviders: () => [], listModels: () => [] },
  agents: { get: () => undefined },
  get: () => undefined,
  provide: (name, value) => { services[name] = value },
  on() {},
  effect(register) { disposers.push(register()) },
  emit() {},
}
const store = { binOf: () => undefined, busy: () => false, lastError: () => undefined, lastFailure: () => undefined, update: async () => {}, dispose() {} }
apply(ctx, { claude: false, codex: true }, {
  store,
  cliStore: undefined,
  find: () => undefined,
  signedIn: async () => undefined,
  imageSetup: async () => ({ ok: true }),
})
const { agents } = await services.acpAgents.status()
const codex = agents.find(agent => agent.id === 'acp-codex')
disposers.reverse().forEach(dispose => dispose?.())
process.stdout.write(`${JSON.stringify({
  cliState: codex?.cli.state,
  browser: process.env.AUTOMAGIK_APP_BROWSER ?? null,
  pnpm: process.env.AUTOMAGIK_PNPM === undefined ? null : 'set',
  fetches,
})}\n`)
process.exit(0)
