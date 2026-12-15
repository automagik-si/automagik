import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { CATALOG } from '../src/host/connectors/catalog.js'
import { genieLampCream, genieLampInk, lamp, omniExpressions, omniMarkCream32, omniMarkInk32, triskleThreeColours32 } from '../src/client/art/inline.js'
import * as inlineArt from '../src/client/art/inline.js'
import { OFFICIAL_APPS, OFFICIAL_CONNECTOR_APPS, OFFICIAL_CONNECTORS, UPSTREAM_SHOWN_IDS } from '../src/host/connectors/official.js'

// jsdom comes from the harness that test/harness-resolve.mjs found, like the dsh packages.
const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

// The mailbox catalog row, bundled once and rendered with a minimal React stand-in whose
// useState survives re-renders: hooks are numbered by expansion order, which is
// stable because the tree expands the same way every pass.
const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { AddMenu, MailCatalogRow, MailToolCell, ConnectorToolCell } from './src/client/connectors.js'",
      "export { ConnectorsPage } from './src/client/connectors-page.js'",
      "export { officialInstall } from './src/client/extend.js'",
      "export { installLocale } from './src/client/i18n.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const slots = []
let idx = 0
let concrete = null
let props = {}
let officialHooks = null
const expand = (node) => {
  if (node === null || node === undefined || node === false || node === true) return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props))
  return { ...node, props: { ...(node.props ?? {}), children: expand(node.props?.children) } }
}
let active = () => expand(MailCatalogRow(props))
const rerender = () => {
  idx = 0
  if (officialHooks) {
    officialHooks.at = 0
    officialHooks.subscriptions.length = 0
  }
  concrete = active()
}
const react = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore(subscribe, getSnapshot) {
    officialHooks?.subscriptions.push(subscribe)
    return getSnapshot()
  },
  createElement: (type, p, ...children) => ({ type, props: { ...(p ?? {}), children } }),
  Fragment: 'fragment',
  useEffect(run, deps) {
    if (!officialHooks) return
    const i = officialHooks.at++
    const before = officialHooks.deps[i]
    if (!deps || !before || deps.length !== before.length
      || deps.some((dep, index) => !Object.is(dep, before[index]))) {
      officialHooks.deps[i] = deps
      officialHooks.pendingEffects.push(run)
    }
  },
  useLayoutEffect() {},
  useState: (init) => {
    const i = idx++
    if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
    return [slots[i], (value) => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; rerender() }]
  },
  useMemo: make => make(),
  useRef: (current) => {
    const i = idx++
    if (!(i in slots)) slots[i] = { current }
    return slots[i]
  },
  useId: () => 'id',
}
const opened = []
const clipboard = { writeText: () => Promise.resolve() }
const dom = new JSDOM('<!doctype html><body></body>')
const module = { exports: {} }
// The page reads the ?mock-apps flag from window.location; the tests set it on the vm's window.
const pageWindow = { matchMedia: () => ({ matches: false }), dshDesktop: {}, open: (url) => { opened.push(url); return null } }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  document: dom.window.document,
  navigator: { clipboard },
  window: pageWindow,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const {
  AddMenu, MailCatalogRow, MailToolCell, ConnectorToolCell, ConnectorsPage, officialInstall, installLocale,
} = module.exports
const render = () => { active = () => expand(MailCatalogRow(props)); rerender() }
const renderCell = (cellProps) => { slots.length = 0; active = () => expand(MailToolCell(cellProps)); rerender() }

const renderPage = (pageProps) => { active = () => expand(ConnectorsPage(pageProps)); rerender() }

const flatten = (node, out = []) => {
  if (node === null || node === undefined || node === false || node === true) return out
  if (Array.isArray(node)) { node.forEach(n => flatten(n, out)); return out }
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  flatten(node.props?.children, out)
  return out
}
const collect = (match, out = []) => {
  const walk = (node) => {
    if (node === null || node === undefined || node === false || node === true) return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (typeof node !== 'object') return
    if (match(node)) out.push(node)
    walk(node.props?.children)
  }
  walk(concrete)
  return out
}
const click = (text) => {
  const button = collect(n => n.type === 'button' && flatten(n).join('') === text)[0]
  assert.ok(button, `button "${text}"`)
  button.props.onClick?.()
}
const fill = (label, value) => {
  const input = collect(n => n.type === 'input' && n.props?.['aria-label'] === label)[0]
  assert.ok(input, `input "${label}"`)
  input.props.onChange?.({ target: { value } })
}
const addressAt = domain => ['me', domain].join('@')
const flush = () => new Promise(resolve => setTimeout(resolve, 0))

test('mail defaults to generic IMAP and SMTP until a provider is detected or selected', () => {
  props = { mail: { accounts: [] }, actions: {} }
  slots.length = 0
  render()
  click('Connect')
  const selected = () => collect(n => n.type === 'button' && n.props['aria-pressed'] === true)
    .map(n => flatten(n).join(''))
  assert.deepEqual(selected(), ['Other'])
  assert.equal(collect(n => n.props?.className === 'bt-mail-guide').length, 0)
  fill('IMAP host', 'imap.example.com')
  fill('SMTP host', 'smtp.example.com')
  fill('Email address', addressAt('example.com'))
  assert.deepEqual(selected(), ['Other'])
  fill('Email address', addressAt('gmail.com'))
  assert.deepEqual(selected(), ['Gmail'])
  assert.equal(collect(n => n.type === 'button' && flatten(n).join('') === 'Sign in with Google').length, 0)
  click('Other')
  fill('Email address', addressAt('qq.com'))
  assert.deepEqual(selected(), ['Other'])
})

test('the mail form shows the QQ guide with its links and closes after a good add', async () => {
  const adds = []
  const actions = {
    mailAccountAdd: (body) => { adds.push(body); return Promise.resolve({ accounts: [] }) },
    mailAccountRemove: () => Promise.resolve(true),
  }
  props = { mail: { accounts: [] }, actions }
  slots.length = 0
  render()
  click('Connect')
  click('QQ')
  const guide = collect(n => n.props?.className === 'bt-mail-guide')[0]
  assert.ok(guide, 'guide list')
  assert.equal(collect(n => n.type === 'li').length, 3)
  const links = collect(n => n.type === 'button' && n.props?.className === 'bt-connector-link')
  assert.equal(links.length, 2)
  opened.length = 0
  links.forEach(link => link.props.onClick())
  assert.equal(opened[0], 'https://mail.qq.com')
  assert.match(opened[1], /help\.mail\.qq\.com/)
  fill('Email address', addressAt('qq.com'))
  fill('Authorization code', 'CODE')
  click('Add')
  await flush()
  assert.equal(adds.length, 1)
  assert.equal(adds[0].provider, 'qq')
  assert.equal(collect(n => String(n.props?.className ?? '').includes('bt-mail-form')).length, 0, 'form closed after a resolved add')
})

test('a busy mail add blocks a second click and a good add clears the fields', async () => {
  const adds = []
  let release = null
  const actions = {
    mailAccountAdd: (body) => { adds.push(body); return new Promise(resolve => { release = resolve }) },
    mailAccountRemove: () => Promise.resolve(true),
  }
  props = { mail: { accounts: [] }, actions }
  slots.length = 0
  render()
  click('Connect')
  fill('Email address', addressAt('qq.com'))
  fill('Authorization code', 'CODE')
  click('Add')
  await flush()
  assert.equal(adds.length, 1)
  const adding = collect(n => n.type === 'button' && flatten(n).join('') === 'Verifying…')[0]
  assert.ok(adding, 'busy button reads Verifying…')
  assert.equal(adding.props.disabled, true)
  adding.props.onClick?.()
  await flush()
  assert.equal(adds.length, 1, 'a second click while busy adds nothing')
  const address = collect(n => n.type === 'input' && n.props?.['aria-label'] === 'Email address')[0]
  assert.equal(address.props.disabled, true, 'the fields are disabled while busy')
  release({ accounts: [] })
  await flush()
  assert.equal(collect(n => String(n.props?.className ?? '').includes('bt-mail-form')).length, 0, 'form closed after a resolved add')
  // The closed form unmounted; the stand-in keeps hook slots by index, so start them over.
  slots.length = 0
  render()
  click('Connect')
  assert.equal(collect(n => n.type === 'input' && n.props?.['aria-label'] === 'Email address')[0].props.value, '', 'address cleared')
  assert.equal(collect(n => n.type === 'input' && String(n.props?.className ?? '') === 'bt-secret-input')[0].props.value, '', 'code cleared')
  const other = collect(n => n.type === 'button' && flatten(n).join('') === 'Other')[0]
  assert.equal(other.props['aria-pressed'], true, 'provider back to the default')
  assert.equal(collect(n => n.type === 'input' && n.props?.['aria-label'] === 'IMAP host')[0].props.value, '', 'IMAP host cleared')
  assert.equal(collect(n => n.type === 'input' && n.props?.['aria-label'] === 'SMTP host')[0].props.value, '', 'SMTP host cleared')
})

test('the mail send card is an editable show_view form card with the approval rule menu', async () => {
  const bot = { id: 'b1', name: 'Chief' }
  const sender = addressAt('qq.com')
  const body = 'Hi **all**\n<!-- hidden --> [link](https://x.test)\n\nBye'
  const roster = {
    byId: { s1: bot },
    connectors: { mail: { accounts: [{ id: sender, address: sender }] } },
    mailRequests: {
      b1: [{ id: 'r1', callId: 'c1', sessionId: 's1', status: 'pending', account: sender, to: 'team@corp.dev', subject: 'Weekly_1', body, attachmentDetails: [{ name: 'report.pdf', size: 2048 }] }],
    },
  }
  const answers = []
  const ruleSets = []
  let opened = false
  renderCell({
    sessionId: 's1', callId: 'c1', roster,
    actions: {
      mailSendAnswer: (...args) => { answers.push(args); return Promise.resolve() },
      mailRuleSet: (payload) => { ruleSets.push(payload); return Promise.resolve() },
      openConnectors: () => { opened = true },
    },
  })
  const card = collect(n => String(n.props?.className ?? '').split(' ').includes('dv-view'))[0]
  assert.ok(card, 'view card root')
  assert.ok(card.props.className.split(' ').includes('dv-q'), 'framed like the show_view answer cards')
  assert.equal( flatten(collect(n => n.props?.className === 'dv-view-title')[0]).join(''), 'Mail')
  assert.ok(collect(n => n.props?.className === 'dv-view-icon')[0], 'mail icon in header')
  // Prefilled fields: subject, readOnly from, editable to, editable cc, multiline body.
  const subjectInput = collect(n => n.type === 'input' && n.props?.['aria-label'] === 'Subject')[0]
  const fromInput = collect(n => n.type === 'input' && n.props?.['aria-label'] === 'From')[0]
  const toInput = collect(n => n.type === 'input' && n.props?.['aria-label'] === 'To')[0]
  const ccInput = collect(n => n.type === 'input' && n.props?.['aria-label'] === 'Cc')[0]
  const bodyArea = collect(n => n.type === 'textarea' && n.props?.['aria-label'] === 'Write a message…')[0]
  assert.equal(subjectInput.props.value, 'Weekly_1')
  assert.equal(fromInput.props.value, sender)
  assert.equal(fromInput.props.readOnly, true)
  assert.equal(toInput.props.value, 'team@corp.dev')
  assert.equal(ccInput.props.value, '')
  assert.equal(bodyArea.props.value, body, 'body stays literal in textarea')
  const texts = collect(n => typeof n.props?.text === 'string' && n.props?.variant === 'compact').map(n => n.props.text)
  assert.ok(texts.some(text => text.includes('report\\.pdf \\(2 KB\\)')), 'attachments')
  // Approval menu defaults to Needs approval.
  const ruleBtn = collect(n => n.type === 'button' && n.props?.className === 'bt-mail-rule-btn')[0]
  assert.equal(flatten(ruleBtn).join(''), 'Needs approval')
  ruleBtn.props.onClick()
  click('Allow recipient')
  await flush()
  assert.equal(ruleSets.length, 0)
  assert.equal(flatten(collect(n => n.type === 'button' && n.props?.className === 'bt-mail-rule-btn')[0]).join(''), 'Allow recipient')
  // Manage rules opens Connectors settings.
  collect(n => n.type === 'button' && n.props?.className === 'bt-mail-rule-btn')[0].props.onClick()
  click('Manage rules')
  assert.equal(opened, true)
  // Edit recipient and body in the card, then press Send.
  toInput.props.onChange({ target: { value: 'edited@corp.dev' } })
  collect(n => n.type === 'textarea' && n.props?.['aria-label'] === 'Write a message…')[0].props.onChange({ target: { value: 'Edited body' } })
  const send = collect(n => n.type === 'button' && n.props?.className === 'dv-q-submit')[0]
  assert.equal(flatten(send).join(''), 'Send')
  assert.equal(flatten(collect(n => n.type === 'button' && n.props?.className === 'dv-q-btn')[0]).join(''), 'Discard')
  const formNode = collect(n => n.type === 'form' && n.props?.className === 'dv-widget-form')[0]
  formNode.props.onSubmit({ preventDefault() {} })
  await flush()
  assert.equal(answers.length, 1)
  assert.equal(answers[0][0], 'r1')
  assert.equal(answers[0][1], 'send')
  assert.equal(answers[0][2].rule, 'allow-recipient')
  assert.equal(answers[0][2].fields.to, 'edited@corp.dev')
  assert.equal(answers[0][2].fields.body, 'Edited body')

  click('Discard')
  await flush()
  assert.equal(answers[1][1], 'cancel')
  assert.equal(Object.hasOwn(answers[1][2], 'rule'), false)

  renderCell({ sessionId: 's1', callId: 'c1', roster, actions: { mailSendAnswer: (...args) => { answers.push(args) } } })
  collect(n => n.type === 'form' && n.props?.className === 'dv-widget-form')[0].props.onSubmit({ preventDefault() {} })
  await flush()
  assert.equal(answers[2][1], 'send')
  assert.equal(Object.hasOwn(answers[2][2], 'rule'), false)
})

test('a failed mail add shows the host message inside the form', async () => {
  const actions = {
    mailAccountAdd: () => Promise.reject(new Error('The password was refused. Use the mailbox app password or authorization code, not the account password.')),
    mailAccountRemove: () => Promise.resolve(true),
  }
  props = { mail: { accounts: [] }, actions }
  slots.length = 0
  render()
  click('Connect')
  fill('Email address', addressAt('qq.com'))
  fill('Authorization code', 'WRONG')
  click('Add')
  await flush()
  const alert = collect(n => n.props?.role === 'alert')[0]
  assert.ok(alert, 'inline error')
  assert.match(flatten(alert).join(''), /password was refused/)
  assert.ok(String(collect(n => String(n.props?.className ?? '').includes('bt-mail-form'))[0]?.props?.className ?? '').includes('bt-mail-form'), 'form stays open')
})

// The rows the host sends (`pending` is the row built in connectors/index.js).
const githubAuth = { kind: 'oauth', client: { id: 'client' }, token: true }
const github = extra => ({ id: 'github', name: 'GitHub', category: 'dev', auth: githubAuth, state: 'off', ...extra })
const devicePending = userCode => ({ state: 'connecting', pending: { kind: 'device', userCode, verificationUri: 'https://github.com/login/device', expiresAt: 4102444800000 } })
const ALL_UPSTREAM = CATALOG.map(entry => entry.id)
const pageWith = (app, actions = {}) => ({
  roster: { connectors: { connectors: [app], mail: { accounts: [] } } },
  actions, upstream: ALL_UPSTREAM,
})
const has = className => collect(n => String(n.props?.className ?? '').split(' ').includes(className))
const pageText = () => flatten(concrete).join(' ')
const sectionOf = (node) => {
  for (const section of collect(n => n.type === 'section')) {
    const inside = []
    const walk = (n) => { if (Array.isArray(n)) n.forEach(walk); else if (n && typeof n === 'object') { inside.push(n); walk(n.props?.children) } }
    walk(section)
    if (inside.includes(node)) return flatten(collect(n => n === section)[0].props.children[0]).join('')
  }
  return null
}
const sectionButton = (section, text) => collect(n => n.type === 'button' && flatten(n).join('') === text).find(n => sectionOf(n) === section)

test('a device sign-in shows its code on the clicked tile and says copied only once the write worked', async () => {
  slots.length = 0
  opened.length = 0
  let finishCopy = null
  const written = []
  clipboard.writeText = (text) => { written.push(text); return new Promise((resolve) => { finishCopy = resolve }) }
  const pending = github(devicePending('WDJB-MJHT'))
  const actions = { connectorConnect: () => Promise.resolve({ connectors: [pending] }) }
  const page = pageWith(github(), actions)
  renderPage(page)
  sectionButton('Developer', 'Connect').props.onClick()
  // The host's update reaches the page while the clipboard write is still running.
  page.roster = pageWith(pending).roster
  await flush()
  rerender()
  assert.deepEqual(written, ['WDJB-MJHT'])
  assert.deepEqual(opened, [], 'the page waits for the clipboard: it takes the focus as it opens')
  assert.equal(has('bt-connector-code').length, 1, 'one tile draws the code')
  assert.equal(flatten(has('bt-connector-code')[0]).join(''), 'WDJB-MJHT')
  assert.equal(sectionOf(has('bt-connector-code')[0]), 'Developer', 'on the tile that was clicked')
  assert.match(pageText(), /github\.com\/login\/device/)
  assert.doesNotMatch(pageText(), /Copied to clipboard/)
  finishCopy()
  await flush()
  rerender()
  assert.match(pageText(), /Copied to clipboard/)
  assert.deepEqual(opened.slice(-1), ['https://github.com/login/device'])
})

test('a refused clipboard write shows no copied hint and the Copy button can still do it', async () => {
  slots.length = 0
  clipboard.writeText = () => Promise.reject(new Error('Document is not focused'))
  const pending = github(devicePending('REFU-SED1'))
  const page = pageWith(github(), { connectorConnect: () => Promise.resolve({ connectors: [pending] }) })
  renderPage(page)
  sectionButton('Developer', 'Connect').props.onClick()
  await flush()
  page.roster = pageWith(pending).roster
  await flush()
  rerender()
  assert.equal(flatten(has('bt-connector-code')[0]).join(''), 'REFU-SED1')
  assert.doesNotMatch(pageText(), /Copied to clipboard/)
  clipboard.writeText = () => Promise.resolve()
  click('Copy')
  await flush()
  rerender()
  assert.match(pageText(), /Copied to clipboard/)
})

test('a sign-in found after a reload is drawn once, and a browser sign-in says where to finish', () => {
  slots.length = 0
  renderPage(pageWith(github(devicePending('RELO-ADED'))))
  assert.equal(has('bt-connector-code').length, 1)
  assert.equal(sectionOf(has('bt-connector-code')[0]), 'Developer')
  slots.length = 0
  renderPage(pageWith(github({ state: 'connecting', pending: { kind: 'browser', url: 'https://github.com/login/oauth' } })))
  assert.equal(pageText().split('Finish signing in in your browser.').length - 1, 1)
})

// GitHub's ways in (connectors.js GitHubWays), one order everywhere: Sign in with GitHub (device
// flow, when the build carries Automagik's GitHub app), then the machine's gh account, then a token.
// What the build lacks drops out; nothing says NOT SET UP while another way works.
const noAppAuth = { kind: 'oauth', scopes: ['repo', 'read:org'], client: { id: '', deviceFlow: true }, token: true }
const deviceAuth = { ...noAppAuth, client: { id: 'client', deviceFlow: true } }
const ways = () => collect(n => n.type === 'button' && typeof n.props?.['data-way'] === 'string').map(n => n.props['data-way'])
const DEAD_END = /NOT SET UP|needs an app client ID|Client ID/
// The bundle runs in its own realm: compare what it was called with as plain data.
const plain = value => JSON.parse(JSON.stringify(value))

test('no client id and gh signed in: the gh account is offered, never the NOT SET UP dead end', async () => {
  slots.length = 0
  const calls = []
  const actions = { connectorConnect: (id, body) => { calls.push([id, body]); return Promise.resolve({}) } }
  const page = pageWith(github({ auth: noAppAuth, local: { login: 'octo' } }), actions)
  renderPage(page)
  // The tile says nothing is missing, and opens the app's view instead of a sign-in it cannot start.
  assert.doesNotMatch(pageText(), DEAD_END)
  sectionButton('Developer', 'Connect').props.onClick()
  assert.deepEqual(calls, [], 'the tile adopts nothing on its own')
  assert.doesNotMatch(pageText(), DEAD_END)
  assert.deepEqual(ways(), ['gh', 'token'], 'no device sign-in without the app; gh first, the token last')
  // The app's own view, drawn fresh (the stand-in React numbers hooks by render order).
  slots.length = 0
  renderPage({ ...page, id: 'github' })
  assert.deepEqual(ways(), ['gh', 'token'])
  assert.doesNotMatch(pageText(), DEAD_END)
  assert.equal(collect(n => n.type === 'button' && flatten(n).join('') === 'Sign in with GitHub').length, 0)
  assert.equal(collect(n => n.type === 'button' && flatten(n).join('') === 'Connect').length, 0, 'no Connect that would hit a dead end')
  const gh = collect(n => n.props?.['data-way'] === 'gh')[0]
  assert.equal(gh.props.title, 'Use the GitHub account already signed in on this machine (octo)')
  click('Use octo (gh)')
  await flush()
  assert.deepEqual(plain(calls), [['github', { local: true, login: 'octo' }]], 'adopts only on the click, naming the login it showed')
  click('Use a token instead')
  assert.match(pageText(), /Create a token on GitHub/)
})

test('a connector card opens the Apps page straight on the app it asks for', () => {
  slots.length = 0
  renderPage({ ...pageWith(github({ auth: noAppAuth, local: { login: 'octo' } })), id: 'github', upstream: [] })
  assert.deepEqual(ways(), ['gh', 'token'])
})

test('GitHub with no sign-in app and no machine login offers the token, never NOT SET UP', () => {
  slots.length = 0
  const calls = []
  const page = pageWith(github({ auth: noAppAuth }), { connectorConnect: (...args) => { calls.push(args); return Promise.resolve({}) } })
  renderPage(page)
  assert.doesNotMatch(pageText(), DEAD_END)
  // The tile opens the app's own view: nothing asks the host for a sign-in page it cannot open.
  sectionButton('Developer', 'Connect').props.onClick()
  assert.deepEqual(ways(), ['token'])
  slots.length = 0
  renderPage({ ...page, id: 'github' })
  click('Paste a token')
  assert.match(pageText(), /Create a token on GitHub/)
  assert.deepEqual(calls, [])
})

test('GitHub with its sign-in app offers the device sign-in first, then gh, then a token, and follows it to the account', async () => {
  slots.length = 0
  opened.length = 0
  clipboard.writeText = () => Promise.resolve()
  const calls = []
  const pending = github({ auth: deviceAuth, ...devicePending('ABCD-1234') })
  const page = { ...pageWith(github({ auth: deviceAuth, local: { login: 'octo' } }), { connectorConnect: (id, body) => { calls.push([id, body]); return Promise.resolve({ connectors: [pending] }) } }), id: 'github' }
  renderPage(page)
  assert.deepEqual(ways(), ['device', 'gh', 'token'])
  assert.ok(collect(n => n.props?.['data-way'] === 'device')[0].props.className.includes('bt-connector-primary'), 'the device sign-in is the primary way')
  click('Sign in with GitHub')
  await flush()
  assert.deepEqual(plain(calls), [['github', {}]], 'the device sign-in sends no token and no login')
  // The host's answer: the code to enter, the page to enter it on, and the wait.
  page.roster = pageWith({ ...pending }).roster
  rerender()
  assert.equal(flatten(has('bt-connector-code')[0]).join(''), 'ABCD-1234')
  assert.match(pageText(), /Waiting for sign-in…/)
  assert.match(pageText(), /github\.com\/login\/device/)
  assert.deepEqual(ways(), [], 'the ways step aside while the sign-in runs')
  click('Open again')
  assert.deepEqual(opened.slice(-1), ['https://github.com/login/device'])
  // Signed in: the row names the account.
  page.roster = pageWith(github({ auth: deviceAuth, state: 'ready', account: 'octo' })).roster
  rerender()
  assert.match(pageText(), /Connected as octo/)
  assert.deepEqual(ways(), [])
})

test('a GitHub tile with a machine login opens its view instead of starting a sign-in', () => {
  slots.length = 0
  const calls = []
  renderPage(pageWith(github({ auth: deviceAuth, local: { login: 'octo' } }), { connectorConnect: (...args) => { calls.push(args); return Promise.resolve({}) } }))
  sectionButton('Developer', 'Connect').props.onClick()
  assert.deepEqual(calls, [])
  assert.deepEqual(ways(), ['device', 'gh', 'token'])
})

test('GitHub that must sign in again offers the same ways in, beside Disconnect', () => {
  slots.length = 0
  renderPage({ ...pageWith(github({ auth: deviceAuth, state: 'needs-sign-in', account: 'octo', local: { login: 'octo' } })), id: 'github' })
  assert.deepEqual(ways(), ['device', 'gh', 'token'])
  assert.ok(collect(n => n.type === 'button' && flatten(n).join('') === 'Disconnect').length > 0)
  assert.doesNotMatch(pageText(), DEAD_END)
})

// The in-chat request_connector card (cells.js → ConnectorToolCell) draws GitHubWays itself.
const requestRoster = (row, request = {}) => ({
  byId: { s1: { id: 'b1', name: 'Chief' } },
  connectors: { connectors: [row], mail: { accounts: [] } },
  connectorRequests: { b1: [{ id: 'q1', callId: 'c1', sessionId: 's1', connectorId: 'github', name: 'GitHub', purpose: 'To read the **issues**', status: 'pending', ...request }] },
})
const renderRequest = (roster, actions) => { slots.length = 0; active = () => expand(ConnectorToolCell({ sessionId: 's1', callId: 'c1', done: false, roster, actions })); rerender() }

test('the request_connector card offers the same ways in, in the same order, as Settings', () => {
  for (const [auth, local, expected] of [
    [deviceAuth, { login: 'octo' }, ['device', 'gh', 'token']],
    [deviceAuth, undefined, ['device', 'token']],
    [noAppAuth, { login: 'octo' }, ['gh', 'token']],
    [noAppAuth, undefined, ['token']],
  ]) {
    const row = github({ auth, ...(local ? { local } : {}) })
    renderRequest(requestRoster(row), {})
    const inCard = ways()
    assert.doesNotMatch(pageText(), DEAD_END)
    slots.length = 0
    renderPage({ ...pageWith(row), id: 'github' })
    assert.deepEqual(ways(), inCard, 'Settings and the card agree')
    assert.deepEqual(inCard, expected)
  }
})

test('the GitHub request card adopts gh only on the click, runs the device sign-in in place, and dismisses', async () => {
  opened.length = 0
  clipboard.writeText = () => Promise.resolve()
  const calls = []
  const cancels = []
  const pending = github({ auth: deviceAuth, ...devicePending('CARD-0001') })
  const actions = {
    connectorConnect: (id, body) => { calls.push([id, body]); return Promise.resolve({ connectors: [pending] }) },
    connectorRequestCancel: (id) => { cancels.push(id); return Promise.resolve() },
    openConnectors: () => { throw new Error('the GitHub card signs in where it is') },
  }
  const roster = requestRoster(github({ auth: deviceAuth, local: { login: 'octo' } }))
  renderRequest(roster, actions)
  // The Bot's purpose is plain text: nothing in it renders.
  assert.equal(flatten(has('bt-connector-purpose')[0]).join(''), 'To read the **issues**')
  assert.deepEqual(calls, [], 'drawing the card adopts nothing')
  click('Use octo (gh)')
  await flush()
  assert.deepEqual(plain(calls), [['github', { local: true, login: 'octo' }]])
  click('Sign in with GitHub')
  await flush()
  assert.deepEqual(plain(calls.at(-1)), ['github', {}])
  // The host's answer reaches the card: the code, GitHub's page, and the live wait.
  roster.connectors.connectors = [pending]
  rerender()
  assert.equal(flatten(has('bt-connector-code')[0]).join(''), 'CARD-0001')
  assert.match(pageText(), /Waiting for sign-in…/)
  assert.deepEqual(ways(), [])
  click('Open again')
  assert.deepEqual(opened.slice(-1), ['https://github.com/login/device'])
  // Signed in: the host settles the request and the card ends on the account.
  roster.connectors.connectors = [github({ auth: deviceAuth, state: 'ready', account: 'octo' })]
  roster.connectorRequests.b1[0].status = 'connected'
  renderRequest(roster, actions)
  const said = collect(n => typeof n.props?.text === 'string').map(n => n.props.text).join(' ')
  assert.match(said, /Connected as octo/)
  // A pending card can be dismissed from its head.
  roster.connectorRequests.b1[0].status = 'pending'
  roster.connectors.connectors = [github({ auth: deviceAuth })]
  renderRequest(roster, actions)
  collect(n => n.type === 'button' && n.props?.className === 'dv-q-x')[0].props.onClick()
  assert.deepEqual(plain(cancels), ['q1'])
})

test('a GitHub request card pastes a token as the last way in', async () => {
  const calls = []
  renderRequest(requestRoster(github({ auth: noAppAuth })), { connectorConnect: (id, body) => { calls.push([id, body]); return Promise.resolve({}) } })
  click('Paste a token')
  const input = collect(n => n.type === 'input')[0]
  assert.ok(input, 'the token field')
  assert.match(pageText(), /Create a token on GitHub/)
  assert.deepEqual(calls, [])
})

test('another connector\'s request card still opens Settings on that app', () => {
  let openedId = null
  const roster = requestRoster({ id: 'notion', name: 'Notion', category: 'docs', auth: { kind: 'oauth' }, state: 'off' }, { connectorId: 'notion', name: 'Notion' })
  renderRequest(roster, { openConnectors: (id) => { openedId = id }, connectorRequestCancel: () => Promise.resolve() })
  assert.deepEqual(ways(), [])
  click('Connect')
  assert.equal(openedId, 'notion')
})

// --- the real Apps page: the Automagik overlay on top of upstream ----------
// The official rows come from official.js, the upstream rows from catalog.js as the host sends
// them, and the states and actions are what the page already knows.
const UPSTREAM = CATALOG.filter(entry => entry.id !== 'mail').map(entry => ({
  id: entry.id, name: entry.name, category: entry.category, about: entry.about, auth: entry.auth, state: 'off',
}))
const CATEGORY_LABEL = { dev: 'Developer', docs: 'Docs & files', work: 'Work', design: 'Design', data: 'Data', commerce: 'Commerce', search: 'Search' }
const officialPage = ({ bots = [], models = [], mainBotId = bots[0]?.id ?? null, omniLinked, connectors = UPSTREAM, actions = {} } = {}) => ({
  roster: {
    ready: true, bots, byId: Object.fromEntries(bots.map(bot => [bot.id, bot])),
    mainBotId, mainBotIds: mainBotId === null ? [] : [mainBotId], models,
    ...(omniLinked === undefined ? {} : { omniLinked }),
    connectors: { connectors, mail: { accounts: [] } },
  },
  actions,
})
const within = (root, match) => {
  const out = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (match(node)) out.push(node)
    walk(node.props?.children)
  }
  walk(root)
  return out
}
const namesIn = (root, className) => within(root, n => n.props?.className === className).map(n => flatten(n)[0])
const officialTile = name => collect(n => n.props?.className === 'bt-app' && namesIn(n, 'bt-app-name')[0] === name)[0]
const actionIn = (tile, label) => within(tile, n => n.type === 'button' && flatten(n).join('') === label)[0]
const mainButton = name => collect(n => n.type === 'button' && n.props?.className === 'bt-app-main' && namesIn(n, 'bt-app-name')[0] === name)[0]

const headings = () => collect(n => n.type === 'h3').map(n => flatten(n).join(''))
const search = value => fill('Search apps', value)
const agentNames = ['Claude', 'Codex', 'Antigravity', 'Grok Build', 'Hermes', 'omp']

test('Apps hides upstream tiles by default and makes chips for enabled categories only', () => {
  slots.length = 0
  const page = officialPage()
  renderPage(page)
  assert.deepEqual(headings(), ['Automagik official', 'Coding agents'])
  assert.deepEqual(namesIn(concrete, 'bt-app-name'), ['Omni', 'Genie', ...agentNames])
  assert.equal(has('bt-app-chips').length, 0)
  for (const app of OFFICIAL_APPS) assert.equal(flatten(within(officialTile(app.name), n => n.props?.className === 'bt-tag')[0]).join(''), 'Official')
  search('notion')
  assert.match(pageText(), /Nothing matches/)
  search('')
  click('Custom')
  assert.deepEqual(headings(), ['Other MCP server'])
  assert.ok(customInput('Server address'))

  slots.length = 0
  renderPage({ ...page, upstream: ['notion'] })
  assert.deepEqual(headings(), ['Automagik official', 'Coding agents', 'Docs & files'])
  assert.deepEqual(namesIn(concrete, 'bt-app-name'), ['Omni', 'Genie', ...agentNames, 'Notion'])
  assert.deepEqual(within(has('bt-app-chips')[0], n => n.type === 'button').map(n => flatten(n).join('')), ['All', 'Docs & files'])
  assert.equal(within(officialTile('Notion'), n => n.props?.className === 'bt-tag').length, 0)
})

// Automagik's own connectors come from the host with `official: true` (official.js), beside
// upstream's rows, and the page shows them with no allow-listed upstream id.
const workitRow = (extra = {}) => ({
  id: 'workit', name: 'Workit', category: 'work', about: OFFICIAL_CONNECTORS[0].about,
  auth: { kind: 'oauth' }, state: 'off', official: true, ...extra,
})

const SERVICE_NAMES = ['Gmail', 'Google Drive', 'Google Docs', 'Google Sheets', 'Google Slides', 'Google Calendar', 'Microsoft 365', 'Word (.docx)']
const serviceTiles = () => collect(n => n.props?.className === 'bt-app' && sectionOf(n) === 'Workspace & OfficeConnect once with Workit')
const serviceNames = () => serviceTiles().map(tile => namesIn(tile, 'bt-app-name')[0])

test('Workit shows as the services it serves, out of the box, each with its own mark', () => {
  assert.deepEqual(UPSTREAM_SHOWN_IDS, [])
  assert.deepEqual(OFFICIAL_CONNECTOR_APPS.map(app => app.name), SERVICE_NAMES)
  slots.length = 0
  renderPage(officialPage({ connectors: [...UPSTREAM, workitRow()] }))
  assert.deepEqual(headings(), ['Automagik official', 'Coding agents', 'Workspace & Office'])
  assert.deepEqual(namesIn(concrete, 'bt-app-name'), ['Omni', 'Genie', ...agentNames, ...SERVICE_NAMES])
  assert.equal(officialTile('Workit'), undefined, 'no tile of its own: nobody knows the name')
  assert.equal(has('bt-app-chips').length, 0, 'no upstream category is opened for it')
  for (const [index, tile] of serviceTiles().entries()) {
    const service = OFFICIAL_CONNECTOR_APPS[index]
    assert.equal(flatten(within(tile, n => n.props?.className === 'bt-tag')[0]).join(''), 'Workit')
    assert.equal(flatten(within(tile, n => n.props?.className === 'bt-app-status')[0]).join(''), service.about)
    assert.ok(actionIn(tile, 'Connect'), `${service.name} connects in one click`)
    // Each draws its own service mark, never Workit's monogram.
    assert.equal(within(tile, n => n.props?.className === 'bt-connector-mono').length, 0, service.name)
    assert.equal(within(tile, n => n.type === 'svg').length, 1, service.name)
  }
  assert.equal(has('bt-app-summary').length, 0)
  // Without the host's Workit row (an older host), no service tile is drawn.
  slots.length = 0
  renderPage(officialPage())
  assert.deepEqual(headings(), ['Automagik official', 'Coding agents'])
})

test('search finds the services by name, text, Workit and the suites', () => {
  slots.length = 0
  renderPage(officialPage({ connectors: [...UPSTREAM, workitRow()] }))
  const cases = [
    ['workit', SERVICE_NAMES],
    ['google workspace', SERVICE_NAMES.filter(name => name.startsWith('G'))],
    ['sheets', ['Google Sheets']],
    ['docs', ['Google Docs']],
    ['word', ['Word (.docx)']],
    ['docx', ['Word (.docx)']],
    ['outlook', ['Microsoft 365']],
    ['office', ['Microsoft 365', 'Word (.docx)']],
    ['spreadsheets', ['Google Sheets']],
    ['schedule', ['Google Calendar']],
  ]
  for (const [query, names] of cases) {
    search(query)
    assert.deepEqual(serviceNames(), names, query)
  }
  search('notion')
  assert.match(pageText(), /Nothing matches/)
})

test('every service tile opens the one Workit view, and a Bot\'s request opens it too', () => {
  for (const name of SERVICE_NAMES) {
    slots.length = 0
    renderPage(officialPage({ connectors: [...UPSTREAM, workitRow()] }))
    mainButton(name).props.onClick()
    assert.deepEqual(headings(), ['Workit'], name)
    assert.deepEqual(namesIn(concrete, 'bt-connector-name'), ['Workit'])
    assert.ok(collect(n => n.type === 'button' && flatten(n).join('') === 'Connect')[0], 'its view offers Connect')
    assert.match(pageText(), /Connecting Workit once turns on Gmail, Google Drive, Docs, Sheets, Slides and Calendar, Microsoft 365 Outlook mail and calendar, and live Word \(\.docx\) editing\./)
  }
  slots.length = 0
  renderPage({ ...officialPage({ connectors: [...UPSTREAM, workitRow()] }), id: 'workit' })
  assert.deepEqual(headings(), ['Workit'])
})

test('Connect on a service tile signs in to Workit once, the sign-in draws on that tile, and Connected counts Workit once', async () => {
  slots.length = 0
  opened.length = 0
  const url = 'https://auth.workit.test/authorize?client_id=x'
  const asked = []
  const page = officialPage({ connectors: [...UPSTREAM, workitRow()], actions: {
    connectorConnect: (id, body) => { asked.push([id, body]); return Promise.resolve({ connectors: [workitRow({ state: 'connecting', pending: { kind: 'browser', url } })] }) },
  } })
  renderPage(page)
  actionIn(serviceTiles().find(tile => namesIn(tile, 'bt-app-name')[0] === 'Google Sheets'), 'Connect').props.onClick()
  await flush()
  assert.equal(JSON.stringify(asked), JSON.stringify([['workit', {}]]))
  assert.deepEqual(opened, [url])
  page.roster.connectors.connectors = [...UPSTREAM, workitRow({ state: 'connecting', pending: { kind: 'browser', url } })]
  rerender()
  const signing = serviceTiles().filter(tile => tile.props['data-signing'] !== undefined).map(tile => namesIn(tile, 'bt-app-name')[0])
  assert.deepEqual(signing, ['Google Sheets'], 'one tile draws the sign-in: the one clicked')

  slots.length = 0
  renderPage(officialPage({ connectors: [...UPSTREAM, workitRow({ state: 'ready', account: 'me@workit.test', tools: 12 })] }))
  for (const tile of serviceTiles()) {
    assert.equal(tile.props['data-state'], 'ready')
    assert.ok(actionIn(tile, 'Connected'))
  }
  openConnected('1 connected')
  assert.deepEqual(connectedNames(), ['Workit'])
})

const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const serviceTile = name => serviceTiles().find(tile => namesIn(tile, 'bt-app-name')[0] === name)
const serviceButtons = () => serviceTiles().map(tile => within(tile, n => n.type === 'button' && n.props?.className?.startsWith('bt-app-btn'))[0])

test('Connect on one service tile holds every Workit tile until it settles: one connect, one window', async () => {
  slots.length = 0
  opened.length = 0
  const url = 'https://auth.workit.test/authorize?client_id=x'
  const asked = []
  const pending = deferred()
  const page = officialPage({ connectors: [...UPSTREAM, workitRow()], actions: {
    connectorConnect: (id, body) => { asked.push([id, body]); return pending.promise },
  } })
  renderPage(page)
  // Sheets' button as drawn before Gmail's click: a click before the next render is held too.
  const staleSheets = actionIn(serviceTile('Google Sheets'), 'Connect')
  actionIn(serviceTile('Gmail'), 'Connect').props.onClick()
  staleSheets.props.onClick()
  const sheets = within(serviceTile('Google Sheets'), n => n.type === 'button' && n.props?.className === 'bt-app-btn')[0]
  sheets.props.onClick()
  assert.equal(JSON.stringify(asked), JSON.stringify([['workit', {}]]), 'one connectorConnect for the one connector')
  const buttons = serviceButtons()
  assert.equal(buttons.length, SERVICE_NAMES.length)
  for (const button of buttons) assert.equal(button.props.disabled, true, 'every Workit tile is busy')

  pending.resolve({ connectors: [workitRow({ state: 'connecting', pending: { kind: 'browser', url } })] })
  await flush()
  assert.deepEqual(opened, [url], 'one browser sign-in')
  page.roster.connectors.connectors = [...UPSTREAM, workitRow({ state: 'connecting', pending: { kind: 'browser', url } })]
  rerender()
  const signing = serviceTiles().filter(tile => tile.props['data-signing'] !== undefined).map(tile => namesIn(tile, 'bt-app-name')[0])
  assert.deepEqual(signing, ['Gmail'], 'the sign-in stays on the tile that started it')
  assert.equal(asked.length, 1)
})

test('a failed Workit connect clears on retry and once the connector is ready', async () => {
  slots.length = 0
  opened.length = 0
  const attempts = []
  const page = officialPage({ connectors: [...UPSTREAM, workitRow()], actions: {
    connectorConnect: () => { const next = deferred(); attempts.push(next); return next.promise },
  } })
  renderPage(page)
  const failedTiles = () => serviceTiles().filter(tile => tile.props['data-error'] !== undefined)
  actionIn(serviceTile('Gmail'), 'Connect').props.onClick()
  attempts[0].reject(new Error('offline'))
  await flush()
  assert.equal(failedTiles().length, SERVICE_NAMES.length, 'the failure shows on every Workit tile')
  assert.match(pageText(), /offline/)
  for (const button of serviceButtons()) assert.notEqual(button.props.disabled, true, 'free again for a retry')

  actionIn(serviceTile('Google Sheets'), 'Connect').props.onClick()
  assert.equal(attempts.length, 2)
  assert.equal(failedTiles().length, 0, 'a retry clears the failure')
  attempts[1].reject(new Error('offline'))
  await flush()
  assert.equal(failedTiles().length, SERVICE_NAMES.length)

  page.roster.connectors.connectors = [...UPSTREAM, workitRow({ state: 'ready', account: 'me@workit.test', tools: 12 })]
  rerender()
  assert.equal(failedTiles().length, 0, 'no stale failure beside Connected')
  assert.doesNotMatch(pageText(), /offline/)
  for (const tile of serviceTiles()) assert.ok(actionIn(tile, 'Connected'))
  assert.equal(attempts.length, 2)
})

test('Apps hides Amap even with every upstream tile enabled or a direct link', () => {
  assert.ok(ALL_UPSTREAM.includes('amap'))
  assert.ok(!UPSTREAM_SHOWN_IDS.includes('amap'))
  for (const id of [null, 'amap']) {
    slots.length = 0
    renderPage({ ...officialPage(), upstream: ALL_UPSTREAM, id })
    assert.ok(officialTile('Exa'))
    assert.doesNotMatch(pageText(), /Amap/)
  }
})

test('the upstream categories render from catalog.js, after the overlay', () => {
  slots.length = 0
  renderPage({ ...officialPage(), upstream: ALL_UPSTREAM })
  assert.deepEqual(headings(), ['Automagik official', 'Coding agents', ...Object.values(CATEGORY_LABEL)])
  for (const [id, label] of Object.entries(CATEGORY_LABEL)) {
    const entries = CATALOG.filter(row => row.id !== 'mail' && row.id !== 'amap' && row.category === id)
    // Work's preview starts with the mailbox, so one fewer catalog row fits there.
    for (const entry of entries.slice(0, id === 'work' ? 5 : 6)) {
      const tile = officialTile(entry.name)
      assert.ok(tile, `${entry.name} is drawn from the catalog`)
      assert.ok(sectionOf(tile).startsWith(label), `${entry.name} stays in its own category`)
    }
    if (entries.length > 6) assert.ok(collect(n => n.type === 'button' && flatten(n).join('') === 'See all')[0], `${label} offers the rest`)
  }
  // Each section's preview hides its last rows; See all shows them from the same catalog.
  const seeAllIn = label => collect(n => n.type === 'button' && flatten(n).join('') === 'See all').find(n => sectionOf(n).startsWith(label))
  seeAllIn('Work').props.onClick()
  for (const entry of CATALOG.filter(row => row.category === 'work')) assert.ok(officialTile(entry.name), `${entry.name} comes with the rest of Work`)
})

test('a Bot on the roster is Installed and a kind with no Bot is not installed', () => {
  slots.length = 0
  renderPage(officialPage({ bots: [{ id: 'omni-1', kind: 'omni', name: 'Omni' }], actions: { openHarnessOnboarding: () => {} } }))
  assert.match(flatten(officialTile('Omni')).join(' '), /Installed/)
  assert.match(flatten(officialTile('Genie')).join(' '), /Not installed/)
  assert.ok(actionIn(officialTile('Genie'), 'Install'), 'a missing Genie offers the team-step install')
})

test('an install opens the team setup, and an installed Bot opens its chat', () => {
  const calls = []
  const actions = {
    closeSettings: () => calls.push(['closeSettings']),
    openSession: id => calls.push(['openSession', id]),
    openHarnessOnboarding: id => calls.push(['openHarnessOnboarding', id]),
  }
  slots.length = 0
  renderPage(officialPage({ bots: [{ id: 'omni-1', kind: 'omni', name: 'Omni' }], actions }))
  actionIn(officialTile('Omni'), 'Installed').props.onClick()
  actionIn(officialTile('Genie'), 'Install').props.onClick()
  assert.deepEqual(calls, [['closeSettings'], ['openSession', 'omni-1'], ['closeSettings'], ['openHarnessOnboarding', 'omni-team']])
})

const noAction = { text: null, label: null, alert: null }
const installerOf = extra => ({
  kinds: ['omni', 'genie'],
  row: () => noAction,
  subscribe: () => () => {},
  version: () => 0,
  ...extra,
})
const useOfficialHooks = (t) => {
  slots.length = 0
  officialHooks = { at: 0, deps: [], pendingEffects: [], subscriptions: [] }
  t.after(() => { officialHooks = null })
}
const runEffects = () => {
  for (const effect of officialHooks.pendingEffects.splice(0)) effect()
}

// A tile sharing one connector (Workit's services) and a tile of its own (GitHub) clear a failure
// the same way. Effects run here, so the tile's clearing is exercised, not only its render.
const SIGN_IN_CASES = [
  { name: 'Workit', id: 'workit', row: workitRow, others: UPSTREAM, upstream: undefined, tiles: () => serviceTiles() },
  { name: 'GitHub', id: 'github', row: github, others: UPSTREAM.filter(row => row.id !== 'github'), upstream: ['github'], tiles: () => [officialTile('GitHub')] },
]
const signInPage = (app, row, actions) => ({ ...officialPage({ connectors: [...app.others, row], actions }), upstream: app.upstream })
const browserPending = { state: 'connecting', pending: { kind: 'browser', url: 'https://auth.example.test/authorize' } }

test('a pasted address the sign-in refuses stays on a connecting tile, Workit or GitHub', async (t) => {
  for (const app of SIGN_IN_CASES) {
    useOfficialHooks(t)
    const asked = []
    renderPage(signInPage(app, app.row(browserPending), {
      connectorSignInCode: (id, address) => { asked.push([id, address]); return Promise.reject(new Error('Paste the whole callback address')) },
    }))
    runEffects()
    click('Did not come back here?')
    fill('Paste the address you land on', 'incomplete')
    click('Finish sign-in')
    await flush()
    assert.equal(JSON.stringify(asked), JSON.stringify([[app.id, 'incomplete']]), `${app.name}: one sign-in code`)
    const shown = () => app.tiles().every(tile => tile.props['data-error'] !== undefined)
      && /Paste the whole callback address/.test(pageText())
    assert.ok(shown(), `${app.name}: the refusal shows before effects run`)
    runEffects()
    assert.ok(shown(), `${app.name}: and still shows after they run`)
    assert.equal(asked.length, 1)
  }
})

test('a failed connect clears once the connector moves into a sign-in, and stays clear back off', async (t) => {
  for (const app of SIGN_IN_CASES) {
    useOfficialHooks(t)
    const page = signInPage(app, app.row(), { connectorConnect: () => Promise.reject(new Error('offline')) })
    renderPage(page)
    runEffects()
    actionIn(app.tiles()[0], 'Connect').props.onClick()
    await flush()
    runEffects()
    const failed = () => app.tiles().filter(tile => tile.props['data-error'] !== undefined).length
    assert.equal(failed(), app.tiles().length, `${app.name}: the failure shows`)
    assert.match(pageText(), /offline/)
    const turn = (row) => { page.roster.connectors.connectors = [...app.others, row]; rerender() }
    turn(app.row(browserPending))
    assert.equal(failed(), 0, `${app.name}: hidden as it enters connecting`)
    runEffects()
    assert.equal(failed(), 0, `${app.name}: and cleared by the effect`)
    turn(app.row())
    runEffects()
    assert.equal(failed(), 0, `${app.name}: the old failure does not come back once off`)
    assert.doesNotMatch(pageText(), /offline/)
  }
})

test('an official install runs in the Apps row without leaving Settings', (t) => {
  useOfficialHooks(t)
  const calls = []
  const actions = {
    closeSettings: () => calls.push('close'),
    openHarnessOnboarding: () => calls.push('onboarding'),
  }
  const page = officialPage({ connectors: [], actions })
  const installer = installerOf({
    row: kind => kind === 'genie'
      ? { ...noAction, label: 'Install Genie', action: 'install' } : noAction,
    act: (kind, ctx) => calls.push([kind, ctx.roster, ctx.actions]),
  })
  t.after(officialInstall.register(installer))
  renderPage(page)
  actionIn(officialTile('Genie'), 'Install').props.onClick()
  assert.deepEqual(calls, [['genie', page.roster, actions]])
})

test('a plain official install uses the Apps page status and button translations', (t) => {
  useOfficialHooks(t)
  t.after(officialInstall.register(installerOf({
    row: kind => kind === 'genie'
      ? { ...noAction, label: 'Install Genie', action: 'install' } : noAction,
  })))
  const page = officialPage({ connectors: [] })
  const check = (label, text) => {
    renderPage(page)
    const tile = officialTile('Genie')
    assert.ok(actionIn(tile, label))
    const status = within(tile, n => n.props.className === 'bt-app-status')[0]
    assert.equal(flatten(status).join(''), text)
  }
  check('Install', 'Not installed')
  let zh
  t.after(installLocale({
    register(_namespace, _lang, strings) { zh = strings },
    bind: () => key => zh[key] ?? key,
  }))
  check('安装', '未安装')
})

test('an official row shares its progress and error between the tile and detail', (t) => {
  useOfficialHooks(t)
  let row = { ...noAction, text: 'Installing Genie · 2 of 3 · Bot team' }
  let genieRows = 0
  const installer = installerOf({
    row(kind) {
      if (kind !== 'genie') return noAction
      genieRows += 1
      return row
    },
  })
  t.after(officialInstall.register(installer))
  renderPage(officialPage({ connectors: [] }))
  assert.equal(genieRows, 1)
  mainButton('Genie').props.onClick()
  assert.equal(genieRows, 2)
  const detail = has('bt-app-expanded')[0]
  const tile = officialTile('Genie')
  assert.equal(flatten(within(tile, n => n.props.className === 'bt-app-status')[0])[0], row.text)
  assert.equal(flatten(within(detail, n => n.props.className === 'bt-set-hint')[0])[0], row.text)
  assert.equal(within(tile, n => n.props.className === 'bt-app-btn').length, 0)
  assert.equal(within(detail, n => n.type === 'button').length, 0)

  row = { text: 'Could not install Genie', label: 'Try again', alert: 'git was not found' }
  rerender()
  assert.equal(officialTile('Genie').props['data-error'], '')
  const alert = within(has('bt-app-expanded')[0], n => n.props.role === 'alert')[0]
  assert.equal(alert.props.className, 'bt-connector-error')
  assert.equal(flatten(alert)[0], row.alert)
})

test('a late installer with no action hides Install, and disposal restores the team step', (t) => {
  useOfficialHooks(t)
  const calls = []
  const actions = { openHarnessOnboarding: id => calls.push(id) }
  const page = officialPage({ connectors: [], actions })
  renderPage(page)
  assert.ok(actionIn(officialTile('Genie'), 'Install'))
  runEffects()

  page.roster.readOnly = true
  const dispose = officialInstall.register(installerOf({
    row: (_kind, { roster }) => roster.readOnly ? noAction : { ...noAction, label: 'Install' },
    refresh: () => calls.push('refresh'),
  }))
  t.after(dispose)
  rerender()
  runEffects()
  assert.deepEqual(calls, ['refresh'])
  const tile = officialTile('Genie')
  assert.match(flatten(tile).join(' '), /Not installed/)
  assert.equal(within(tile, n => n.type === 'button').length, 1)
  mainButton('Genie').props.onClick()
  assert.equal(within(has('bt-app-expanded')[0], n => n.type === 'button').length, 0)
  assert.deepEqual(calls, ['refresh'])

  dispose()
  page.roster.readOnly = false
  rerender()
  actionIn(officialTile('Genie'), 'Install').props.onClick()
  assert.deepEqual(calls, ['refresh', 'omni-team'])
})

test('the official section refreshes on mount and when its provider changes', (t) => {
  useOfficialHooks(t)
  const reads = []
  const first = installerOf({ refresh: async () => { reads.push('first') } })
  const second = installerOf({ refresh: async () => { reads.push('second') } })
  t.after(officialInstall.register(first))
  const page = officialPage({ connectors: [] })
  renderPage(page)
  assert.equal(officialHooks.subscriptions.filter(subscribe => subscribe === first.subscribe).length, 1)
  runEffects()
  rerender()
  runEffects()
  assert.deepEqual(reads, ['first'])

  t.after(officialInstall.register(second))
  rerender()
  assert.equal(officialHooks.subscriptions.filter(subscribe => subscribe === second.subscribe).length, 1)
  assert.ok(!officialHooks.subscriptions.includes(first.subscribe))
  runEffects()
  rerender()
  runEffects()
  assert.deepEqual(reads, ['first', 'second'])

  useOfficialHooks(t)
  renderPage(page)
  runEffects()
  assert.deepEqual(reads, ['first', 'second', 'second'])
})

test('Omni uses the Main Bot when linked and idle, while an Omni Bot keeps Installed', (t) => {
  useOfficialHooks(t)
  const calls = []
  const actions = {
    closeSettings: () => calls.push(['closeSettings']),
    openSession: id => calls.push(['openSession', id]),
    openHarnessOnboarding: id => calls.push(['openHarnessOnboarding', id]),
  }
  let pending = false
  let row = noAction
  const installer = installerOf({
    pending: kind => kind === 'omni' && pending,
    row: kind => kind === 'omni' ? row : noAction,
    act: (kind, ctx) => calls.push(['act', kind, { ...ctx }]),
  })
  t.after(officialInstall.register(installer))
  const main = { id: 'ada', name: 'Ada' }
  const page = officialPage({ connectors: [], bots: [main], omniLinked: false, actions })
  renderPage(page)
  let tile = officialTile('Omni')
  assert.equal(tile.props['data-state'], 'off')
  assert.deepEqual(namesIn(tile, 'bt-app-status'), ['Not installed'])
  assert.deepEqual(within(tile, n => n.type === 'button'), [mainButton('Omni')])

  row = { ...noAction, text: 'Powered off', label: 'Power Omni on', action: 'power' }
  rerender()
  tile = officialTile('Omni')
  assert.equal(tile.props['data-state'], 'off')
  assert.deepEqual(namesIn(tile, 'bt-app-status'), ['Powered off'])
  actionIn(tile, 'Power Omni on').props.onClick()
  assert.deepEqual(calls, [['act', 'omni', { roster: page.roster, actions }]])
  mainButton('Omni').props.onClick()
  assert.equal(mainButton('Omni').props['aria-expanded'], true)
  assert.deepEqual(namesIn(has('bt-app-expanded')[0], 'bt-set-hint'), namesIn(tile, 'bt-app-status'))

  calls.length = 0
  page.roster.omniLinked = true
  rerender()
  tile = officialTile('Omni')
  assert.equal(tile.props['data-state'], 'ready')
  assert.deepEqual(namesIn(tile, 'bt-app-status'), ['Installed'])
  actionIn(tile, 'Installed').props.onClick()
  assert.deepEqual(calls, [['closeSettings'], ['openSession', main.id]])

  page.roster.omniLinked = false
  rerender()
  tile = officialTile('Omni')
  assert.equal(tile.props['data-state'], 'off')
  assert.deepEqual(namesIn(tile, 'bt-app-status'), ['Powered off'])
  assert.ok(actionIn(tile, 'Power Omni on'))

  page.roster.omniLinked = true
  pending = true
  row = { ...noAction, label: 'Install Omni', action: 'install' }
  rerender()
  assert.ok(actionIn(officialTile('Omni'), 'Install'))
  row = { ...noAction, text: 'Installing Omni · 2 of 3 · Omni channels' }
  rerender()
  assert.ok(flatten(officialTile('Omni')).includes(row.text))
  assert.equal(within(officialTile('Omni'), n => n.type === 'button').length, 1)

  renderPage(officialPage({ connectors: [], bots: [main, { id: 'omni', kind: 'omni' }] }))
  assert.ok(actionIn(officialTile('Omni'), 'Installed'))
})

test('pending Omni pairing suppresses the Main Bot fallback without an action button', (t) => {
  useOfficialHooks(t)
  const text = 'Approve this device on your phone'
  t.after(officialInstall.register(installerOf({
    pending: kind => kind === 'omni',
    row: kind => kind === 'omni' ? { ...noAction, text } : noAction,
  })))
  renderPage(officialPage({ connectors: [], bots: [{ id: 'ada', name: 'Ada' }], omniLinked: true }))
  const tile = officialTile('Omni')
  assert.ok(flatten(tile).includes(text))
  assert.equal(within(tile, n => n.type === 'button').length, 1)
})

test('Omni opens team setup unless the roster links a resolvable Main Bot', () => {
  slots.length = 0
  const calls = []
  const actions = {
    closeSettings: () => calls.push(['closeSettings']),
    openSession: id => calls.push(['openSession', id]),
    openHarnessOnboarding: id => calls.push(['openHarnessOnboarding', id]),
  }
  const bots = [{ id: 'ada', name: 'Ada' }]
  const legacy = officialPage({ bots, actions })
  for (const page of [officialPage({ bots, actions, omniLinked: false }), legacy]) {
    renderPage(page)
    const tile = officialTile('Omni')
    assert.equal(tile.props['data-state'], 'off')
    assert.deepEqual(namesIn(tile, 'bt-app-status'), ['Not installed'])
    actionIn(tile, 'Install').props.onClick()
    assert.deepEqual(calls, [['closeSettings'], ['openHarnessOnboarding', 'omni-team']])
    calls.length = 0
  }

  legacy.roster.omniLinked = true
  rerender()
  actionIn(officialTile('Omni'), 'Installed').props.onClick()
  assert.deepEqual(calls, [['closeSettings'], ['openSession', 'ada']])

  renderPage(officialPage({ bots, actions, omniLinked: true, mainBotId: 'missing' }))
  const tile = officialTile('Omni')
  assert.equal(tile.props['data-state'], 'off')
  assert.deepEqual(namesIn(tile, 'bt-app-status'), ['Not installed'])
  assert.ok(actionIn(tile, 'Install'))
})

test('official apps skip unavailable crew Bots and open the next usable match', () => {
  slots.length = 0
  const cases = [
    { kind: 'omni', name: 'Omni', omniLinked: true },
    { kind: 'genie', name: 'Genie' },
  ]
  for (const { kind, name, omniLinked } of cases) {
    const unavailable = { id: `${kind}-unavailable`, kind, name, installed: false }
    const usable = { id: `${kind}-usable`, kind, name }
    const sessions = []
    const actions = { openSession: id => sessions.push(id) }
    renderPage(officialPage({ bots: [unavailable], omniLinked, actions }))
    const tile = officialTile(name)
    assert.equal(tile.props['data-state'], 'off', name)
    assert.deepEqual(namesIn(tile, 'bt-app-status'), ['Not installed'], name)
    assert.equal(within(tile, n => n.props.className === 'bt-app-btn bt-app-btn-done').length, 0, name)

    renderPage(officialPage({ bots: [unavailable, usable], omniLinked, actions }))
    actionIn(officialTile(name), 'Installed').props.onClick()
    assert.deepEqual(sessions, [usable.id], name)
  }
})

test('installed Bots and ACP actions still use the Apps page actions with an installer', (t) => {
  useOfficialHooks(t)
  t.after(officialInstall.register(installerOf({
    row: () => assert.fail('installed Bots and ACP rows use the built-in actions'),
  })))
  const calls = []
  const actions = {
    closeSettings: () => calls.push(['close']),
    openSession: id => calls.push(['openSession', id]),
    openCliLogin: (bot, provider) => calls.push(['openCliLogin', bot, provider]),
    openSettings: (...args) => calls.push(['openSettings', ...args]),
  }
  const bots = [{ id: 'omni', kind: 'omni' }, { id: 'genie', kind: 'genie' }]
  const models = [{ provider: 'acp-claude', needsSignIn: true }, { provider: 'acp-codex' }]
  renderPage(officialPage({ connectors: [], bots, models, actions }))
  actionIn(officialTile('Genie'), 'Installed').props.onClick()
  actionIn(officialTile('Claude'), 'Open').props.onClick()
  actionIn(officialTile('Codex'), 'Open').props.onClick()
  assert.deepEqual(calls, [
    ['close'], ['openSession', 'genie'],
    ['openSettings', 'plugin:acp-agents', 'acp-claude'],
    ['openSettings', 'plugin:acp-agents', 'acp-codex'],
  ])
})

test('Coding agents lists all six in order and Opens ACP settings in every state', () => {
  const calls = []
  const actions = {
    closeSettings: () => calls.push(['closeSettings']),
    openCliLogin: (...args) => calls.push(['openCliLogin', ...args]),
    openSettings: (...args) => calls.push(['openSettings', ...args]),
  }
  const page = officialPage({ actions, models: [
    { provider: 'acp-claude' },
    { provider: 'acp-claude', needsSignIn: true },
    { provider: 'acp-codex' },
  ] })
  slots.length = 0
  renderPage(page)
  const section = collect(n => n.type === 'section' && flatten(n)[0] === 'Coding agents')[0]
  assert.deepEqual(namesIn(section, 'bt-app-name'), agentNames)
  assert.equal(within(section, n => n.props?.className === 'bt-tag').length, 0)
  assert.doesNotMatch(flatten(section).join(' '), /Included with Automagik/)
  for (const [name, state] of agentNames.map((name, index) => [name, ['Sign-in needed', 'Installed'][index] ?? 'Not installed'])) {
    const tile = officialTile(name)
    assert.deepEqual(namesIn(tile, 'bt-app-status'), [state])
    assert.equal(within(tile, n => n.type === 'img' && n.props?.className === 'bt-agent-mark').length, 1)
    assert.equal(actionIn(tile, 'Open')?.props.className, 'bt-app-btn')
    assert.equal(actionIn(tile, 'Install'), undefined)
  }

  page.roster.ready = false
  renderPage(page)
  for (const name of agentNames) {
    assert.deepEqual(namesIn(officialTile(name), 'bt-app-status'), ['Unknown'])
    assert.ok(actionIn(officialTile(name), 'Open'), name)
  }
  actionIn(officialTile('Hermes'), 'Open').props.onClick()
  assert.deepEqual(calls, [['openSettings', 'plugin:acp-agents', 'acp-hermes']])

  page.roster.ready = true
  delete page.roster.models
  delete actions.openSettings
  renderPage(page)
  for (const name of agentNames) {
    assert.deepEqual(namesIn(officialTile(name), 'bt-app-status'), ['Unknown'])
    assert.equal(actionIn(officialTile(name), 'Open'), undefined)
  }
  search('codex')
  assert.deepEqual(namesIn(concrete, 'bt-app-name'), ['Codex'])
})

test('the expanded coding agent row keeps its description, state and Open action', () => {
  slots.length = 0
  const calls = []
  renderPage(officialPage({ actions: { openSettings: (...args) => calls.push(args) } }))
  mainButton('Claude').props.onClick()
  const detail = has('bt-app-expanded')[0]
  assert.ok(detail, 'the row expands')
  assert.match(flatten(detail).join(' '), /Claude Code through the Agent Client Protocol.*State Not installed/)
  assert.equal(within(detail, n => n.props?.className === 'bt-tag').length, 0)
  assert.equal(within(detail, n => n.type === 'button').length, 1)
  actionIn(detail, 'Open').props.onClick()
  assert.deepEqual(calls, [['plugin:acp-agents', 'acp-claude']])
})

test('the Omni and Genie rows wear their own brand mark, ink or cream, at 32px', () => {
  const markIn = name => within(officialTile(name), n => n.type === 'img' && n.props?.className === 'bt-official-brand-mark')[0]
  const pin = (name, expected, forbidden) => {
    const mark = markIn(name)
    assert.ok(mark, `${name} draws its own mark`)
    assert.equal(mark.props.src, expected, `${name} draws the brand's own drawing`)
    assert.deepEqual([mark.props.width, mark.props.height], [32, 32], `${name}'s mark is drawn at 32px`)
    for (const other of forbidden) assert.notEqual(mark.props.src, other, `${name} never falls back to the triskle or the pet`)
  }
  slots.length = 0
  renderPage(officialPage({ bots: [], models: [] }))
  pin('Omni', omniMarkInk32, [triskleThreeColours32, omniExpressions, lamp])
  pin('Genie', genieLampInk, [triskleThreeColours32, omniExpressions, lamp])
  // The mark follows DSH's Appearance setting while the page is open.
  dom.window.document.body.setAttribute('data-ds-dark-theme', '')
  try {
    slots.length = 0
    renderPage(officialPage({ bots: [], models: [] }))
    pin('Omni', omniMarkCream32, [omniMarkInk32, triskleThreeColours32, omniExpressions, lamp])
    pin('Genie', genieLampCream, [genieLampInk, triskleThreeColours32, omniExpressions, lamp])
  } finally {
    dom.window.document.body.removeAttribute('data-ds-dark-theme')
  }
  // The expanded row wears the same mark, in the same colour, not the ACP agents' look.
  slots.length = 0
  renderPage(officialPage({ bots: [], models: [] }))
  mainButton('Genie').props.onClick()
  const detail = has('bt-app-expanded')[0]
  const inDetail = within(detail, n => n.type === 'img' && n.props?.className === 'bt-official-brand-mark')[0]
  assert.equal(inDetail.props.src, genieLampInk, 'the expanded Genie row draws the lamp')
  assert.deepEqual([inDetail.props.width, inDetail.props.height], [32, 32], 'the expanded row does not shrink the mark')
})

// --- the ?mock-apps preview ----------------------------------------------
// The preview is a clickable mock of the page: sample rows, a SAMPLE DATA banner, no roster
// read and no host action. The flag alone selects it; every other query value is the real page.
const withFlag = (value, run) => {
  pageWindow.location = { search: value }
  try { return run() } finally { delete pageWindow.location }
}
const expandedRows = () => collect(n => n.type === 'button' && n.props?.className === 'bt-app-main' && n.props?.['aria-expanded'] === true).map(n => flatten(n)[0])

test('?mock-apps alone selects the sample preview, and its rows open in place', () => {
  slots.length = 0
  withFlag('?mock-apps', () => {
    const actions = new Proxy({}, { get: () => () => { throw new Error('the mock calls no host action') } })
    const roster = {
      ready: true,
      connectors: { connectors: [{ id: 'roster-only', name: 'Roster Only', category: 'dev', state: 'off' }], mail: { accounts: [] } },
    }
    renderPage({ roster, actions })
    assert.match(pageText(), /SAMPLE DATA/)
    assert.match(pageText(), /A mock of the Apps page\. Nothing here installs; click a row to expand it\./)
    assert.match(pageText(), /Sample row: nothing is installed from this preview\./)
    assert.doesNotMatch(pageText(), /Roster Only/, 'the mock reads no catalog')
    assert.deepEqual(headings(), ['Automagik official', 'Coding agents'])
    assert.equal(has('bt-app-chips').length, 0)
    for (const name of ['Omni', 'Genie', ...agentNames]) assert.ok(officialTile(name), name)
    assert.doesNotMatch(pageText(), /GitHub|Notion/)
    for (const name of agentNames) {
      const tile = officialTile(name)
      assert.equal(within(tile, n => n.type === 'img' && n.props?.className === 'bt-agent-mark').length, 1)
      assert.equal(within(tile, n => n.props?.className === 'bt-tag').length, 0)
      assert.equal(actionIn(tile, 'Open')?.props.className, 'bt-app-btn')
    }
    assert.deepEqual(expandedRows(), ['Genie'], 'one sample row starts open')
    mainButton('Claude').props.onClick()
    assert.deepEqual(expandedRows(), ['Claude'], 'a click opens that row only')
    assert.equal((pageText().match(/Sample row: nothing is installed from this preview\./g) ?? []).length, 1, 'one sample row open at a time')
    actionIn(officialTile('Hermes'), 'Open').props.onClick()
    assert.deepEqual(expandedRows(), ['Hermes'], 'a sample control opens its own row and calls no host action')
    const detail = has('bt-app-expanded')[0]
    assert.equal(within(detail, n => n.type === 'img' && n.props?.className === 'bt-agent-mark').length, 1)
    assert.equal(within(detail, n => n.props?.className === 'bt-tag').length, 0)
    actionIn(officialTile('Hermes'), 'Open').props.onClick()
    assert.deepEqual(expandedRows(), [])
    search('codex')
    assert.deepEqual(namesIn(concrete, 'bt-app-name'), ['Codex'])
    search('omni')
    assert.deepEqual(namesIn(concrete, 'bt-app-name'), ['Omni'])
    search('notion')
    assert.match(pageText(), /Nothing matches/)
  })
})

test('the real page has no sample marker without the flag', () => {
  const page = officialPage({ bots: [{ id: 'main', kind: 'omni', name: 'Omni' }], models: [] })
  slots.length = 0
  renderPage(page)
  const without = pageText()
  assert.match(without, /Automagik official/)
  assert.match(without, /Not installed/)
  assert.doesNotMatch(without, /SAMPLE DATA|A mock of the Apps page|Sample row:/)
  for (const search of ['', '?', '?foo=1', '?mock=apps', '?mock-apps-other=1', '?not-mock-apps=1']) {
    slots.length = 0
    withFlag(search, () => renderPage(page))
    assert.equal(pageText(), without, `"${search}" shows the real page`)
  }
})

test('an unrelated query value is the real page, not the preview', () => {
  const page = officialPage({ bots: [{ id: 'main', kind: 'omni', name: 'Omni' }], models: [] })
  slots.length = 0
  withFlag('?settings=apps', () => renderPage(page))
  assert.match(pageText(), /Automagik official/)
  assert.match(pageText(), /Not installed/)
  assert.doesNotMatch(pageText(), /SAMPLE DATA/)
})

const pageWithRoles = (options) => {
  const page = officialPage(options)
  page.roster.roleProviders = [
    { id: 'orchestrator', name: 'Orchestrator', version: '3.0.0', tools: [], capabilities: [] },
    { id: 'extra-provider', name: 'Extra provider', version: '1.0.0' },
  ]
  page.roster.roles = { voice: { version: '2.0.0', status: 'ok' }, 'installed-fixture': { version: '1.0.0', status: 'ok' } }
  page.roster.roleCatalog = { available: true, roles: [
    { id: 'community', name: 'Community fixture', publisher: 'Fixture', version: '1.0.0', installable: false },
    { id: 'solver', name: 'Solver', publisher: 'automagik', version: '1.0.0', installable: true },
    { id: 'voice', name: 'Voice / Mouth', publisher: 'automagik', version: '2.0.0', installable: true },
  ] }
  return page
}

test('Automagik official includes official role tiles and deduplicates Genie', () => {
  slots.length = 0
  const page = pageWithRoles({
    bots: [{ id: 'genie-fixture', kind: 'genie' }, { id: 'voice-user', roles: [{ id: 'voice', version: '2.0.0' }] }],
    actions: { installRole: () => {}, uninstallRole: () => {} },
  })
  page.roster.roleProviders.push({ id: 'genie', name: 'Genie', version: '1.0.0' })
  page.roster.roles.genie = { version: '1.0.0', status: 'broken' }
  renderPage(page)
  assert.deepEqual(headings(), ['Automagik official', 'Coding agents'])
  const official = collect(n => n.type === 'section' && flatten(n)[0] === 'Automagik official')[0]
  assert.deepEqual(namesIn(official, 'bt-app-name'), ['Omni', 'Genie', 'Orchestrator', 'Solver', 'Voice / Mouth', 'installed-fixture'])
  assert.equal(has('bt-app-chips').length, 0)
  assert.doesNotMatch(pageText(), /Extra provider|Community fixture|\bgenie\b/)
  const orchestrator = officialTile('Orchestrator')
  assert.match(flatten(orchestrator).join(' '), /Installed 3\.0\.0/)
  assert.equal(within(orchestrator, n => n.props?.className?.includes('bt-app-btn')).length, 0)
  assert.ok(within(orchestrator, n => n.props?.className === 'bt-tag' && flatten(n).join('') === 'Installed').length)
  mainButton('Orchestrator').props.onClick()
  assert.deepEqual(headings(), ['Orchestrator'])
  assert.match(pageText(), /Attach it from the Bot/)
  collect(n => n.props?.['aria-label'] === 'Back')[0].props.onClick()

  assert.equal(actionIn(officialTile('Solver'), 'Install').props.disabled, false)
  assert.match(flatten(officialTile('Solver')).join(' '), /Official/)
  assert.match(flatten(officialTile('Voice / Mouth')).join(' '), /Official/)
  assert.match(actionIn(officialTile('Voice / Mouth'), 'Uninstall').props.title, /Detach this role/)
  mainButton('Voice / Mouth').props.onClick()
  assert.deepEqual(headings(), ['Voice / Mouth'])
  assert.ok(actionIn(concrete, 'Uninstall').props.disabled)
  collect(n => n.props?.['aria-label'] === 'Back')[0].props.onClick()

  search('solver')
  assert.deepEqual(headings(), ['Automagik official'])
  assert.deepEqual(namesIn(concrete, 'bt-app-name'), ['Solver'])
  mainButton('Solver').props.onClick()
  assert.deepEqual(headings(), ['Solver'])
  assert.ok(actionIn(concrete, 'Install'))
})

test('official role rows use the matching 32px monochrome triskle', () => {
  const { triskleInk32, triskleCream32 } = inlineArt
  const body = dom.window.document.body
  for (const [dark, art] of [[false, triskleInk32], [true, triskleCream32]]) {
    slots.length = 0
    body.toggleAttribute('data-ds-dark-theme', dark)
    try {
      renderPage(pageWithRoles())
      for (const name of ['Orchestrator', 'Solver', 'Voice / Mouth']) {
        const mark = within(officialTile(name), n => n.type === 'img' && n.props?.className === 'bt-official-brand-mark')[0]
        assert.ok(mark, name)
        assert.deepEqual([mark.props.width, mark.props.height], [32, 32])
        assert.equal(typeof art, 'string')
        assert.ok(mark.props.src === art, name + ' uses the triskle for the current theme')
        assert.notEqual(mark.props.src, triskleThreeColours32)
      }
    } finally {
      body.removeAttribute('data-ds-dark-theme')
    }
  }
})

test('roles disabled keeps Orchestrator visible and does not fetch the role catalog', (t) => {
  useOfficialHooks(t)
  const page = pageWithRoles({ actions: { roleCatalog: () => assert.fail('roles are off') } })
  page.roster.prefs = { roles: false }
  renderPage(page)
  runEffects()
  assert.ok(mainButton('Orchestrator'))
  assert.ok(mainButton('Hermes'))
  assert.doesNotMatch(pageText(), /Solver|Voice \/ Mouth|Extra provider/)
})

const customConnector = (state, name) => ({ id: name.toLowerCase().replaceAll(' ', '-'), name, category: 'custom', custom: true, state })
const mailAccount = (id, error) => ({ id, address: id + '@example.com', provider: 'gmail', error })
const connectedNames = () => namesIn(concrete, 'bt-connector-name')
const openConnected = (label) => {
  const [pill] = has('bt-app-summary')
  assert.equal(pill?.props.children[1], label)
  pill.props.onClick()
}

test('hidden upstream rows and mailbox accounts contribute nothing to Connected', () => {
  slots.length = 0
  const figma = { id: 'figma', name: 'Figma', category: 'design', state: 'needs-client' }
  const page = officialPage({ connectors: [figma, github({ state: 'ready' })] })
  page.roster.connectors.mail = { accounts: [mailAccount('hidden-mail')], allowedRecipients: ['hidden-rule@example.com'] }
  renderPage(page)
  assert.equal(has('bt-app-summary').length, 0)
  assert.doesNotMatch(pageText(), /Figma|GitHub|Mailbox|NOT SET UP/)

  page.roster.connectors.connectors.push(customConnector('ready', 'My MCP'))
  renderPage(page)
  openConnected('1 connected')
  assert.deepEqual(connectedNames(), ['My MCP'])
  assert.equal(has('bt-mail-rules').length, 0)
})

test('allowed apps and mail contribute only ready rows to Connected', () => {
  slots.length = 0
  const states = ['needs-client', 'error', 'connecting', 'needs-sign-in', 'off']
  const connectors = states.map((state, index) => ({ ...UPSTREAM[index], state }))
  const page = { ...officialPage({ connectors }), upstream: ['mail', ...connectors.map(app => app.id)] }
  const mail = page.roster.connectors.mail = {
    accounts: [mailAccount('broken-mail', 'Offline')],
    pending: [{ address: 'pending@example.com' }],
    allowedRecipients: ['allow@example.com'],
  }
  renderPage(page)
  assert.equal(has('bt-app-summary').length, 0)

  mail.accounts.push(mailAccount('ready-mail'))
  connectors[0] = { ...connectors[0], state: 'ready' }
  renderPage(page)
  openConnected('2 connected')
  assert.deepEqual(connectedNames(), [connectors[0].name, 'ready-mail@example.com'])
  assert.equal(has('bt-mail-rules').length, 1)

  mail.accounts.pop()
  connectors[0] = { ...connectors[0], state: 'needs-client' }
  renderPage(page)
  assert.match(pageText(), /No apps connected/)
  assert.deepEqual(connectedNames(), [])
  assert.equal(has('bt-mail-rules').length, 0)
})

test('non-ready Custom rows stay in All and search while only ready ones count', () => {
  slots.length = 0
  const connectors = [
    customConnector('ready', 'Ready Custom'),
    customConnector('error', 'Broken Custom'),
    customConnector('connecting', 'Connecting Custom'),
    customConnector('off', 'Off Custom'),
    customConnector('needs-sign-in', 'Signed-out Custom'),
    customConnector('needs-client', 'Unconfigured Custom'),
  ]
  const page = officialPage({ connectors })
  renderPage(page)
  assert.deepEqual(headings(), ['Automagik official', 'Coding agents', 'Custom'])
  assert.equal(has('bt-app-chips').length, 0)
  const section = collect(n => n.type === 'section' && flatten(n)[0] === 'Custom')[0]
  assert.deepEqual(namesIn(section, 'bt-app-name'), connectors.map(app => app.name))
  const broken = officialTile('Broken Custom')
  assert.match(flatten(broken).join(' '), /Added.*Could not connect/)
  assert.ok(actionIn(broken, 'Try again'))

  openConnected('1 connected')
  assert.deepEqual(connectedNames(), ['Ready Custom'])
  connectors.shift()
  renderPage(page)
  assert.match(pageText(), /No apps connected/)
  assert.deepEqual(connectedNames(), [])
  collect(n => n.props?.['aria-label'] === 'Back')[0].props.onClick()
  assert.equal(has('bt-app-summary').length, 0)
  search('broken custom')
  assert.deepEqual(namesIn(concrete, 'bt-app-name'), ['Broken Custom'])
  mainButton('Broken Custom').props.onClick()
  assert.deepEqual(headings(), ['Broken Custom'])
  assert.ok(actionIn(concrete, 'Try again'))
  assert.ok(actionIn(concrete, 'Remove'))
})

test('package cards distinguish installed and catalog digests and keep declarations literal', () => {
  slots.length = 0
  const page = officialPage()
  const id = 'sample-role'
  const installed = { version: '2.9.0', sha256: 'a'.repeat(64), name: '<b>Fixture</b>', description: '<img> sample',
    verified: true, attachable: true, tools: ['sample_tool'], capabilities: ['audio-out'] }
  page.roster.roles = { [id]: { id, version: installed.version, status: 'ok', publisher: 'automagik' } }
  page.roster.roleCatalog = { available: true, roles: [{ id, name: 'Latest fixture', version: '2.10.0', installable: true, publisher: 'automagik' }] }
  page.roster.roleDetails = { [id]: { installed, catalog: { version: '2.10.0', sha256: 'b'.repeat(64), tools: ['unrelated_tool'] } } }
  renderPage(page)
  mainButton(installed.name).props.onClick()
  assert.deepEqual(collect(node => node.type === 'code').map(node => flatten(node).join('')), [installed.sha256, 'b'.repeat(64)])
  for (const text of [installed.name, installed.description, '2.9.0', '2.10.0',
    'Update available', 'sample_tool', 'audio-out', 'Runs in the Bot team', 'What it may not change']) assert.ok(pageText().includes(text), text)
  assert.doesNotMatch(pageText(), /unrelated_tool/)
  assert.equal(collect(node => node.props?.dangerouslySetInnerHTML !== undefined).length, 0)
  delete page.roster.roleDetails[id].installed.verified
  renderPage(page)
  assert.match(pageText(), /Details unavailable/)
  assert.doesNotMatch(pageText(), /sample_tool|unrelated_tool/)
  page.roster.roleCatalog.roles[0] = { id, name: 'Matching fixture', version: installed.version, installable: true, publisher: 'automagik', capabilities: ['audio-out'] }
  page.roster.roleDetails[id].catalog = { version: installed.version, sha256: installed.sha256, tools: ['catalog_tool'] }
  renderPage(page)
  assert.match(pageText(), /catalog_tool/)
  assert.match(pageText(), /From the catalog/)
  page.roster.roleCatalog.roles = []
  page.roster.roles = {}
  renderPage(page)
  assert.doesNotMatch(pageText(), /Matching fixture/)
  assert.match(pageText(), /Automagik official/)
})

test('Apps falls back to All when the selected category disappears', () => {
  slots.length = 0
  const page = { ...officialPage(), upstream: ['notion', 'github'] }
  const chip = label => within(has('bt-app-chips')[0], n => n.type === 'button' && flatten(n).join('') === label)[0]
  renderPage(page)
  chip('Docs & files').props.onClick()
  assert.equal(chip('Docs & files').props['aria-pressed'], true)
  page.upstream = ['github']
  renderPage(page)
  assert.equal(chip('Docs & files'), undefined)
  assert.equal(chip('All').props['aria-pressed'], true)
  assert.deepEqual(headings(), ['Automagik official', 'Coding agents', 'Developer'])
})

const customInput = (label, at = 0) => collect(node => ['input', 'textarea'].includes(node.type) && node.props['aria-label'] === label)[at]
const setCustomInput = (label, value, at) => {
  const input = customInput(label, at)
  assert.ok(input, label)
  input.props.onChange({ target: { value } })
}
const customButton = label => collect(node => node.type === 'button' && flatten(node).join('') === label)[0]
const formError = () => flatten(collect(node => node.props?.role === 'alert')[0]).join('')
const renderAdd = (connectorAdd, onError = assert.fail) => {
  const open = () => {
    slots.length = 0
    active = () => expand(AddMenu({
      actions: { connectorAdd },
      onClose: () => { active = () => null; rerender() },
      run: (task, onDone) => Promise.resolve(task).then(onDone, error => { onError(error.message) }),
    }))
    rerender()
  }
  open()
  return open
}
const assertMasked = input => {
  assert.ok(input.props.type === 'password' || input.props['data-masked'] === '')
  assert.equal(input.props.title, undefined)
}

test('the custom Address form checks rows before submitting a masked token and headers', async () => {
  const payloads = []
  const reopen = renderAdd(payload => { payloads.push(JSON.parse(JSON.stringify(payload))) })
  fill('Name', 'Fixture address')
  fill('Server address', 'https://mcp.example.test')
  assertMasked(customInput('Bearer token (optional)'))
  assert.equal(customInput('Header name'), undefined)
  click('Add header')
  setCustomInput('Value', 'synthetic-header-value')
  assertMasked(customInput('Value'))
  click('Add')
  assert.equal(formError(), 'Enter valid header names and values.')
  fill('Header name', 'authorization')
  fill('Bearer token (optional)', 'synthetic-token')
  click('Add')
  assert.equal(formError(), 'Use either the bearer token field or an Authorization header.')
  fill('Header name', 'X-Mode')
  click('Add header')
  setCustomInput('Header name', 'x-mode', 1)
  click('Add')
  assert.equal(formError(), 'Use each header name only once.')
  setCustomInput('Header name', 'X-Empty', 1)
  click('Add header')
  assert.deepEqual(payloads, [])
  click('Add')
  await flush()
  assert.deepEqual(payloads, [{
    name: 'Fixture address', url: 'https://mcp.example.test', token: 'synthetic-token',
    headers: { 'X-Mode': 'synthetic-header-value', 'X-Empty': '' },
  }])
  assert.equal(customInput('Name'), undefined)
  reopen()
  assert.equal(customInput('Bearer token (optional)').props.value, '')
  assert.equal(customInput('Header name'), undefined)
})

test('the custom Command form keeps argv lines and row identity and clears only on success or Cancel', async () => {
  const payloads = []
  const errors = []
  let attempt = Promise.withResolvers()
  const reopen = renderAdd(payload => {
    payloads.push(JSON.parse(JSON.stringify(payload)))
    return attempt.promise
  }, message => errors.push(message))
  fill('Bearer token (optional)', 'inactive-token')
  click('Add header')
  fill('Header name', 'X-Inactive')
  click('Command')
  fill('Name', 'Fixture command')
  fill('Command', 'node "inline words" --flag')
  setCustomInput('Arguments (one per line)', 'two words\r\n\r\n " literal " \n  ')
  click('Add variable')
  click('Add variable')
  setCustomInput('Variable name', 'FLAG', 0)
  setCustomInput('Variable name', 'FLAG', 1)
  setCustomInput('Value', ' padded ', 1)
  assertMasked(customInput('Value', 1))
  click('Add')
  assert.equal(formError(), 'Use each environment variable name only once.')
  const rows = () => collect(node => node.props?.role === 'group' && node.props['aria-label'] === 'Variable name')
  const kept = rows()[1].props.key
  const [remove] = within(rows()[0], node => node.type === 'button' && flatten(node).join('') === 'Remove')
  remove.props.onClick()
  assert.equal(rows()[0].props.key, kept)
  assert.equal(customInput('Value').props.value, ' padded ')
  click('Add variable')
  setCustomInput('Variable name', 'EMPTY', 1)
  const submit = customButton('Add').props.onClick
  submit()
  submit()
  assert.equal(customButton('Add').props.disabled, true)
  await flush()
  assert.deepEqual(payloads, [{
    name: 'Fixture command', command: 'node "inline words" --flag', args: ['two words', ' " literal " ', '  '],
    env: { FLAG: ' padded ', EMPTY: '' },
  }])
  attempt.reject(new Error('Fixture add failed'))
  await flush()
  assert.deepEqual(errors, ['Fixture add failed'])
  assert.equal(customInput('Value').props.value, ' padded ')
  assert.equal(customInput('Command').props.value, 'node "inline words" --flag')
  assert.equal(customButton('Add').props.disabled, false)

  attempt = Promise.withResolvers()
  click('Add')
  await flush()
  click('Cancel')
  reopen()
  assert.equal(customInput('Name').props.value, '')
  assert.equal(customInput('Bearer token (optional)').props.value, '')
  assert.equal(customInput('Header name'), undefined)
  attempt.resolve()
  await flush()
  assert.equal(customInput('Server address').props.value, '', 'a stale success leaves the new draft open')
  click('Command')
  assert.equal(customInput('Command').props.value, '')
  assert.equal(customInput('Arguments (one per line)').props.value, '')
  assert.equal(customInput('Variable name'), undefined)
})

test('custom 401 detail translates the nested message and offers retry and removal', t => {
  slots.length = 0
  let zh
  t.after(installLocale({
    register(_namespace, _lang, strings) { zh = strings },
    bind: () => (key, params) => (zh[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => params?.[name] ?? ''),
  }))
  const server = {
    ...customConnector('error', 'Remote fixture'), auth: { kind: 'custom' }, readOnly: false,
    error: 'Authentication failed (HTTP 401). Check the server token or headers.',
  }
  renderPage(officialPage({ connectors: [server] }))
  mainButton(server.name).props.onClick()
  const status = collect(node => node.props?.className === 'bt-connector-status')[0]
  assert.match(flatten(status).join(''), /身份验证失败（HTTP 401）。请检查服务器令牌或请求头。/)
  assert.ok(actionIn(concrete, zh['Try again']))
  assert.ok(actionIn(concrete, zh.Remove))
})
