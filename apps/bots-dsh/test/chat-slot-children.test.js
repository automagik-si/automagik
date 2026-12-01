import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { build } from 'esbuild'
import { browserFixture, source } from './onboarding-gate.test.js'

const CHAT_NODE = 'conversation.chat.node'
const TOOL_VIEW = 'tool.call.toolview'
const { outputFiles: [client] } = await build({
  stdin: {
    contents: [
      "export { apply } from './src/client/index.js'",
      "export { ToolActivityCell, OrderedToolCell } from './src/client/cells.js'",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

for (const [title, parentFirst, dshFirst] of [
  ['DSH registers first', true, true],
  ['the Bot team registers first', true, false],
  ['the Bot team waits for the chat slot declaration', false, false],
]) {
  test(`the Bot team and DSH tool cells coexist when ${title}`, async t => {
    const browser = browserFixture(t)
    browser.context.HTMLLinkElement = browser.window.HTMLLinkElement
    const queuedErrors = []
    // The fixture uses Node's queueMicrotask, including for the registry's deferred rethrow.
    browser.context.queueMicrotask = callback => queueMicrotask(() => {
      try { callback() } catch (error) { queuedErrors.push(error) }
    })

    const sessions = source({ ids: ['chat'], byId: { chat: { id: 'chat', retainedBy: { mainView: 1 } } } })
    const ctx = new browser.seeds['@deepseek-ai/cordis'].Context()
    browser.cleanups.push(() => ctx.fiber.dispose())
    const locale = { ...source({ revision: 0 }), bind: () => key => key, register: () => () => {} }
    ctx.reflect.provide('connection', { state: source('connected'), reconnect() {} })
    ctx.reflect.provide('locale', locale)
    ctx.reflect.provide('shortcuts', { catalog: source([]), register: () => () => {} })
    ctx.reflect.provide('remote', { $host: { isLoopback: false } })
    ctx.reflect.provide('remoteAccess', { whenAccess: (_id, fn) => fn() })
    browser.load('@deepseek-ai/dsh-client-ui-renderer').apply(ctx)
    const slots = ctx.slots
    slots.installLocale(locale)
    slots.installScope('session', { current: source({ key: undefined, hooks: {}, keyedHooks: {}, props: {} }) })
    slots.provideRoot({ hooks: { sessions } })

    const declareChat = () => slots.register({
      name: 'root', children: { [CHAT_NODE]: { kind: 'keyed', scope: 'session' } },
    }, () => null)
    function DshToolCall() { return null }
    const registerDsh = () => slots.register({
      name: CHAT_NODE, key: 'tool-call', children: { [TOOL_VIEW]: { kind: 'keyed', scope: 'session' } },
    }, DshToolCall)

    const { apply, ToolActivityCell, OrderedToolCell } = browser.evaluate(client.text)
    const effects = new Map()
    const failures = []
    if (parentFirst) declareChat()
    if (dshFirst) registerDsh()
    assert.doesNotThrow(() => {
      apply({
        effect(fn, label) { effects.set(label, fn); return () => {} },
        inject: () => ({ dispose() {} }), get: () => undefined, sessions: { list: sessions },
        uiWorkspace: {}, uiConversation: {}, layout: { panelInfo: source({}) },
        theme: { overrideTokens: () => () => {} },
        slots: {
          inject(name, install) {
            if (name !== CHAT_NODE) return () => {}
            return slots.inject(name, () => {
              // The surface installer can catch a synchronous failure and roll back its entries.
              try { return install() } catch (error) { failures.push(error); throw error }
            })
          },
          register: (options, component) => options.name === CHAT_NODE ? slots.register(options, component) : () => {},
          entries: name => name === CHAT_NODE ? slots.entries(name) : [],
          subscribe: () => () => {},
        },
      })
      browser.cleanups.push(effects.get('ds-bot: face for other Omni plugins')())
      browser.cleanups.push(effects.get('ds-bot: surface')())
      if (!parentFirst) declareChat()
    })

    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(queuedErrors, [], 'deferred registry errors')
    assert.deepEqual(failures, [], 'chat slot injection errors')
    if (!dshFirst) {
      assert.doesNotThrow(registerDsh)
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(queuedErrors, [], 'errors queued by the later DSH registration')
    }
    const entries = slots.entries(CHAT_NODE)
    for (const [key, component] of [['tool-activity', ToolActivityCell], ['tool-call', OrderedToolCell]]) {
      const entry = entries.find(entry => entry.component === component)
      assert.ok(entry, `missing Bot registration for ${key}`)
      assert.equal(entry.options.key, key)
      assert.equal(entry.options.priority, -100)
    }
    const dsh = entries.find(entry => entry.component === DshToolCall)
    assert.ok(dsh, 'missing DSH tool-call registration')
    assert.equal(dsh.options.key, 'tool-call')
    assert.equal(slots.spec(TOOL_VIEW)?.kind, 'keyed')
    assert.equal(slots.spec(TOOL_VIEW)?.scope, 'session')
  })
}
