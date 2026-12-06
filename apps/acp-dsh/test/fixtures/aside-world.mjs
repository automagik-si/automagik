import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply, SERVICE } from '../../index.js'
import { AGY_OFF_CHECKED } from '../../src/host/agy-off.js'
import { nativeOffLaunch } from '../../src/host/codex-native.js'
import { CHECKED, fakeCodex } from './codex-native-world.js'

const wire = join(import.meta.dirname, 'fake-aside-agent.mjs')
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'"

export function asideWorld(t, options = {}) {
  const { provider = 'acp-codex', start = CHECKED[0],
    version = provider === 'acp-codex' ? '2.12.0' : AGY_OFF_CHECKED,
    system = false, transform, onEvent, reply = {}, permissionMode, confirm = true, managedVersion } = options
  const dir = mkdtempSync(join(tmpdir(), 'acp-test-aside-'))
  const traceFile = join(dir, 'trace.ndjson')
  const replyFile = join(dir, 'reply.json')
  const setReply = value => writeFileSync(replyFile, JSON.stringify(value))
  const releaseGate = name => writeFileSync(join(dir, name), '')
  setReply(reply)
  const argv = [wire, traceFile, replyFile, version, permissionMode ??
    (provider === 'acp-codex' ? 'read-only' : 'default'), start, system ? 'on' : 'off', provider]
  const fakeCli = join(dir, 'fake-cli')
  writeFileSync(fakeCli, '#!/bin/sh\nexec ' + [process.execPath, ...argv].map(shellQuote).join(' ')
    + ' "$@"\n', { mode: 0o700 })
  const connector = provider === 'acp-claude' ? join(dir, 'fake-connector.mjs') : wire
  if (connector !== wire) {
    writeFileSync(connector, `process.argv.splice(2, 0, ...${JSON.stringify(argv.slice(1))})\nawait import(${JSON.stringify(pathToFileURL(wire).href)})\n`)
  }
  const lookups = []
  const handles = []
  const log = []
  let adapter
  let service
  const ctx = {
    llm: {
      listProviders: () => [],
      registerAdapter(routes, value) {
        adapter = value
        return Object.assign(() => {}, { replace() {} })
      },
    },
    get: () => undefined,
    on: () => () => {},
    emit: (...args) => onEvent?.(...args),
    effect: fn => handles.push(fn()),
    provide: (name, value) => { if (name === SERVICE) service = value },
    agents: { get: id => { lookups.push(id) }, list: () => [] },
    logger: { info: (...args) => log.push(args.join(' ')), warn: (...args) => log.push(args.join(' ')) },
  }
  const providers = { 'acp-antigravity': 'agy', 'acp-omp': 'omp', 'acp-hermes': 'hermes',
    'acp-codex': 'codex', 'acp-claude': 'claude' }
  const config = { codex: false, claude: false,
    ...(providers[provider] === undefined ? {} : { [provider.slice(4)]: provider !== 'acp-antigravity' || confirm }) }
  let signedIn = true
  let accountId = 'fictitious-account'
  const cliHome = join(dir, 'homes')
  apply(ctx, config, {
    catalogHome: join(dir, 'catalog'), cliHome, installation: dir,
    find: name => name === providers[provider] ? fakeCli : undefined,
    ...(managedVersion === undefined ? {} : { cliStore: {
      find: spec => spec.cli === 'agy' ? { path: fakeCli, version: managedVersion, managed: true } : undefined,
      ensure: async () => {},
    } }),
    store: { binOf: () => ({ path: connector, version: 'test' }), stateOf: () => ({ version: 'test' }),
      busy: () => false, update: async () => {}, settle: () => {} },
    legacyAdapters: true,
    signedIn: async () => signedIn,
    account: async () => ({ id: accountId, facets: { email: 'fixture@example.test' } }),
    logoutRun: (command, args, options, callback) => {
      signedIn = false
      queueMicrotask(() => callback(null, '', ''))
      return { once() {}, unref() {} }
    },
  })
  t.after(() => {
    for (const handle of handles.reverse()) handle?.()
    rmSync(dir, { recursive: true, force: true })
  })
  const fake = fakeCodex()
  const contexts = []
  const wireCodex = (cli) => {
    if (provider !== 'acp-codex' || !cli) return
    const spawn = cli.spawn
    cli.spawn = async (context) => {
      contexts.push(context)
      if (!context?.nativeOff) return spawn(context)
      const launch = await nativeOffLaunch({ command: process.execPath, args: argv,
        env: { CODEX_PATH: fakeCli, CODEX_HOME: join(dir, 'codex') } },
      { ...context, dir: join(dir, 'native-off'), run: fake.run })
      return transform?.(launch, context) ?? launch
    }
  }
  const cli = adapter?.agents.get(provider)
  wireCodex(cli)
  const events = () => (existsSync(traceFile)
    ? readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [])
  const ready = async () => {
    if (provider === 'acp-codex' && confirm) await service.accountConfirm(provider)
  }
  const signInAs = async id => {
    accountId = id
    signedIn = true
    const current = adapter.agents.get(provider)
    if (current !== cli) wireCodex(current)
    await ready()
  }
  return { provider, service, ready, signInAs, setReply, releaseGate, events, lookups, fake, contexts, log, dir, cli, ctx }
}
