// Settings > Apps shows Automagik products, official connectors and official roles, then ACP
// coding agents, then the services an official connector serves (Workit's Gmail, Drive, Docs,
// Word...), each a tile of that one connector. The grid also shows Custom servers and any
// upstream tiles enabled in official.js. Search covers the visible rows. A ready connector
// appears once in the Connected view if its tile is visible, and a Bot's connector request can
// still open its app directly.
import { createElement as h, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { CODING_AGENTS, OFFICIAL_APPS, OFFICIAL_CONNECTOR_APPS, OFFICIAL_ROLE_PROVIDERS, UPSTREAM_SHOWN_IDS } from '../host/connectors/official.js'
import { ConnectorMark, ConnectorRow, MailAccount, MailCatalogRow, MailPending, MailRules, AddMenu, openSignIn, SignInPanel } from './connectors.js'
import { PRODUCT_MARK_ART, ROLE_MARK_ART } from './clay-art.js'
import { AgentMark } from './marks.js'
import { useMorph } from './motion.js'
import { reserveWindow } from './open-window.js'
import { ChevronLeftIcon, ChevronRightIcon, CheckIcon, PlusIcon, SearchIcon } from './icons.js'
import { hostText, t } from './i18n.js'
import { rolesOn } from '../shared/roles.js'
import { rolePackageResult, useRolePackageAction } from './bot-settings.js'
import { RoleShopCard, RoleShopTiles, shopRoles } from './role-shop.js'
import { officialInstall } from './extend.js'

const NO_SUBSCRIBE = () => () => {}
const NO_VERSION = () => 0

const CATEGORIES = [['dev', 'Developer'], ['docs', 'Docs & files'], ['work', 'Work'], ['design', 'Design'], ['data', 'Data'], ['commerce', 'Commerce'], ['search', 'Search']]
const PREVIEW = 6

const matches = (query, ...texts) => query === '' || texts.join(' ').toLowerCase().includes(query.toLowerCase())

// The row that just turned ready plays one sweep; rows that load already
// connected stay still.
function useJustConnected(state) {
  const last = useRef(state)
  const [fresh, setFresh] = useState(false)
  useEffect(() => {
    const was = last.current
    last.current = state
    if (state !== 'ready' || was === 'ready') return undefined
    setFresh(true)
    const timer = setTimeout(() => setFresh(false), 1100)
    return () => clearTimeout(timer)
  }, [state])
  return fresh
}

// A service tile of an official connector draws that service's mark, not the connector's.
function AppIcon({ app, size = 36 }) {
  const connector = app.mark ? { id: app.mark, name: app.name } : app
  return h('span', { className: 'bt-app-icon', style: { width: size, height: size } }, h(ConnectorMark, { connector }))
}

function tileStatus(app) {
  if (app.state === 'ready') return app.account ?? null
  if (app.state === 'connecting') return app.pending ? t('Waiting for sign-in…') : t('Connecting…')
  if (app.state === 'needs-sign-in') return t('Sign in again')
  if (app.state === 'needs-client') return t('NOT SET UP')
  if (app.state === 'error') return t('Could not connect: {error}', { error: hostText(app.error ?? '') })
  return null
}

// A connect in flight and its failure, per connector id. The service tiles of one connector
// share one set, so a second tile cannot start a competing sign-in while the first is busy. The
// held ids are a ref as well as state, so two clicks before a render still see each other.
function useFlights() {
  const [flights, setFlights] = useState({})
  const held = useRef(new Set())
  const put = (id, value) => setFlights(current => ({ ...current, [id]: value }))
  return id => ({
    busy: flights[id]?.busy === true,
    error: flights[id]?.error ?? null,
    held: () => held.current.has(id),
    begin: () => { held.current.add(id); put(id, { busy: true, error: null }) },
    end: (error = null) => { held.current.delete(id); put(id, { busy: false, error }) },
    clear: () => { if (flights[id]?.error) put(id, { busy: flights[id].busy === true, error: null }) },
  })
}

// `onConnect` hears the tile's own Connect; `subtitle` is the line an idle tile shows; `flight`
// is the connector's shared in-flight state, when tiles share one connector.
function AppTile({ app, actions, onOpen, onConnect, flight: shared }) {
  const [ownBusy, setBusy] = useState(false)
  const [ownError, setError] = useState(null)
  const flight = shared ?? {
    busy: ownBusy,
    error: ownError,
    held: () => ownBusy,
    begin: () => { setBusy(true); setError(null) },
    end: (error = null) => { setBusy(false); setError(error) },
    clear: () => { if (ownError !== null) setError(null) },
  }
  const busy = flight.busy
  // A failure is stale once the connector is connected, or once it moves into a sign-in from
  // another state. A failure the sign-in reports while it is already connecting (a pasted
  // address it refuses) is news, so it stays until the next action. `was` is the state the
  // last effect saw, so the render that enters connecting hides the old failure at once.
  const was = useRef(app.state)
  const ready = app.state === 'ready'
  const entering = app.state === 'connecting' && was.current !== 'connecting'
  const error = ready || entering ? null : flight.error
  useEffect(() => {
    const before = was.current
    was.current = app.state
    if (ready || (app.state === 'connecting' && before !== 'connecting')) flight.clear()
  }, [app.state, flight.error])
  const fresh = useJustConnected(app.state)
  const run = (task, after, failed) => {
    flight.begin()
    return Promise.resolve(task).then((value) => { flight.end(); after?.(value) }, (failure) => { failed?.(); flight.end(failure?.message ?? String(failure)) })
  }
  // Connects in place when no form is needed; a browser sign-in gets its window
  // inside the click so it is not blocked.
  const connect = () => {
    if (flight.held()) return undefined
    onConnect?.()
    const auth = app.auth ?? {}
    // A choice to make (the machine's GitHub login, a token) opens the app's own view.
    if (app.id === 'mail' || auth.kind === 'key' || app.local?.login || (auth.kind === 'oauth' && auth.token && !auth.client?.id)) return onOpen()
    if (auth.kind === 'oauth') {
      const win = reserveWindow()
      return void run(actions.connectorConnect(app.id, {}), view => openSignIn(win, app.id, view), () => win.close())
    }
    return void run(actions.connectorConnect(app.id, {}))
  }
  const off = app.state === 'off'
  const status = error ? hostText(error) : tileStatus(app) ?? app.subtitle ?? null
  const label = busy ? t('Connecting…') : ready ? t('Connected') : off ? t('Connect') : app.state === 'error' ? t('Try again') : app.state === 'needs-sign-in' ? t('Sign in again') : t('Open')
  const press = () => {
    if (off) return connect()
    if (app.state === 'error') return flight.held() ? undefined : void run(actions.connectorRetry(app.id))
    return onOpen()
  }
  const signIn = app.pending?.kind
  const tile = useRef(null)
  useMorph(tile, signIn ?? '')
  return h('div', { ref: tile, className: 'bt-app', 'data-state': app.state, 'data-fresh': fresh ? '' : undefined, 'data-error': error ? '' : undefined, 'data-signing': signIn ? '' : undefined },
    h('button', { type: 'button', className: 'bt-app-main', onClick: onOpen },
      h(AppIcon, { app }),
      h('span', { className: 'bt-app-text' },
        h('span', { className: 'bt-app-name' }, app.name,
          app.custom ? h('span', { className: 'bt-tag' }, t('Added'))
            : app.via ? h('span', { className: 'bt-tag' }, app.via)
              : app.official ? h('span', { className: 'bt-tag' }, t('Official')) : null),
        status ? h('span', { className: 'bt-app-status' }, status) : null)),
    signIn ? null : h('button', { type: 'button', className: ready ? 'bt-app-btn bt-app-btn-done' : 'bt-app-btn', disabled: busy, onClick: press },
      ready ? h(CheckIcon) : null, label),
    signIn ? h(SignInPanel, { connector: app, actions, run }) : null)
}

// A tile connects in place; one with a sign-in pending draws the sign-in instead of the action.
function Grid({ apps, actions, open }) {
  return h('div', { className: 'bt-app-grid' }, apps.map(app => h(AppTile, {
    key: app.id, app, actions,
    onOpen: () => open(app.id),
  })))
}

function Section({ title, apps, actions, open, onAll }) {
  if (apps.length === 0) return null
  return h('section', { className: 'bt-app-section' },
    h('div', { className: 'bt-app-section-head' },
      h('h3', null, title),
      onAll && apps.length > PREVIEW ? h('button', { type: 'button', className: 'bt-app-all', onClick: onAll }, t('See all')) : null),
    h(Grid, { apps: onAll ? apps.slice(0, PREVIEW) : apps, actions, open }))
}

function Subview({ title, onBack, children }) {
  return h('div', { className: 'bt-app-sub' },
    h('div', { className: 'bt-app-sub-head' },
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back'), onClick: onBack }, h(ChevronLeftIcon)),
      h('h3', null, title)),
    children)
}

function ConnectedSummary({ apps, count, onClick }) {
  if (count === 0) return null
  return h('button', { type: 'button', className: 'bt-app-summary', onClick },
    h('span', { className: 'bt-app-stack' }, apps.slice(0, 3).map(app => h(AppIcon, { key: app.id, app, size: 22 }))),
    t('{count} connected', { count }), h(ChevronRightIcon))
}

// An Automagik product's installed state comes from the Bots on the roster. A coding
// agent's state comes from the models on its ACP route and their sign-in status.
function officialBot(app, roster, installer) {
  const bots = roster?.bots
  if (!Array.isArray(bots)) return undefined
  const own = bots.find(bot => bot.kind === app.id && bot.installed !== false)
  if (own !== undefined) return own
  // A linked Omni can use the Main Bot's chat while no installer row is pending.
  if (app.id === 'omni' && roster?.omniLinked === true && !installer?.pending?.('omni')) {
    const main = roster?.byId?.[roster.mainBotId]
    if (main && main.installed !== false) return main
  }
}

function officialAcp(app, roster) {
  if (roster?.ready === false || !Array.isArray(roster?.models)) return 'unknown'
  const models = roster.models.filter(model => (model.provider ?? String(model.ref ?? '').split('/')[0]) === app.route)
  if (models.length === 0) return 'missing'
  return models.some(model => model.needsSignIn === true) ? 'sign-in' : 'installed'
}

function officialState(app, roster, installer) {
  if (app.kind === 'acp') return { state: officialAcp(app, roster) }
  if (roster?.ready === false) return { state: 'unknown' }
  if (app.kind === 'agent') {
    if (!Array.isArray(roster?.bots)) return { state: 'unknown' }
    const bot = officialBot(app, roster, installer)
    return bot === undefined ? { state: 'missing' } : { state: 'installed', bot }
  }
  return { state: 'unknown' }
}

function officialStateText(state) {
  if (state === 'installed') return t('Installed')
  if (state === 'sign-in') return t('Sign-in needed')
  if (state === 'missing') return t('Not installed')
  return t('Unknown')
}

// Omni and Genie install in place through the welcome's officialInstall entry, using the
// team step's own power-on. Without the entry, the team step opens.
function officialAction(app, resolved, roster, actions, installer, info) {
  if (app.kind === 'acp') {
    if (typeof app.route !== 'string' || typeof actions.openSettings !== 'function') return null
    return {
      label: t('Open'), done: false,
      run: () => { actions.openSettings('plugin:acp-agents', app.route) },
    }
  }
  if (resolved.state === 'unknown') return null
  if (app.kind === 'agent') {
    if (resolved.state === 'installed') {
      const bot = resolved.bot
      if (bot === undefined) return null
      return {
        label: t('Installed'), done: true,
        run: () => {
          actions.closeSettings?.()
          if (typeof actions.openSession === 'function') actions.openSession(bot.id)
          else actions.openSettings?.('bots', bot.id)
        },
      }
    }
    if (info !== null) {
      const label = info.action === 'install' ? t('Install') : info.label
      if (label === null) return null
      return { label, done: false, run: () => installer.act(app.id, { roster, actions }) }
    }
    if (typeof actions.openHarnessOnboarding !== 'function') return null
    return {
      label: t('Install'), done: false,
      run: () => { actions.closeSettings?.(); actions.openHarnessOnboarding('omni-team') },
    }
  }
  return null
}

// Omni and Genie use their own brand marks. Official role rows use the 32px monochrome
// triskle. The marks use ink on light grounds and cream on dark grounds according to
// DSH's Appearance setting on body[data-ds-dark-theme].
const DARK = 'data-ds-dark-theme'
const isDark = () => typeof document !== 'undefined' && document.body.hasAttribute(DARK)
const watchDark = (changed) => {
  if (typeof document === 'undefined') return NO_SUBSCRIBE()
  const watch = new MutationObserver(changed)
  watch.observe(document.body, { attributes: true, attributeFilter: [DARK] })
  return () => watch.disconnect()
}
const useDarkGround = () => useSyncExternalStore(watchDark, isDark, () => false)

function BrandMark({ art }) {
  const dark = useDarkGround()
  return h('img', {
    className: 'bt-official-brand-mark', src: art[dark ? 'cream' : 'ink'],
    width: 32, height: 32, alt: '', 'aria-hidden': true, draggable: false,
  })
}

function OfficialMark({ app, size = 22 }) {
  if (app.mark === 'omni' || app.mark === 'genie') return h(BrandMark, { art: PRODUCT_MARK_ART[app.mark] })
  return h(AgentMark, { id: app.mark, name: app.name, size })
}

function OfficialButton({ action }) {
  if (action === null) return null
  return h('button', {
    type: 'button', className: action.done ? 'bt-app-btn bt-app-btn-done' : 'bt-app-btn', onClick: action.run,
  }, action.done ? h(CheckIcon) : null, action.label)
}

function OfficialTile({ app, official, resolved, info, action, expanded, onToggle }) {
  const text = info?.text ?? officialStateText(resolved.state)
  return h('div', {
    className: 'bt-app', 'data-state': resolved.state === 'installed' ? 'ready' : 'off',
    'data-error': info?.alert ? '' : undefined,
  },
    h('button', { type: 'button', className: 'bt-app-main', 'aria-expanded': expanded, onClick: onToggle },
      h('span', { className: 'bt-app-icon' }, h(OfficialMark, { app })),
      h('span', { className: 'bt-app-text' },
        h('span', { className: 'bt-app-name' }, app.name, official ? h('span', { className: 'bt-tag' }, t('Official')) : null),
        h('span', { className: 'bt-app-status' }, text))),
    h(OfficialButton, { action }))
}

function OfficialDetail({ app, official, resolved, info, action }) {
  const text = info?.text ?? officialStateText(resolved.state)
  return h('div', { className: 'bt-set-card bt-connectors-card bt-app-detail bt-app-expanded' },
    h('div', { className: 'bt-connector', 'data-state': resolved.state === 'installed' ? 'ready' : 'off' },
      h('div', { className: 'bt-connector-head' },
        h('span', { className: 'bt-connector-mark' }, h(OfficialMark, { app, size: 20 })),
        h('span', { className: 'bt-connector-text' },
          h('span', { className: 'bt-connector-name' }, app.name, official ? h('span', { className: 'bt-tag' }, t('Official')) : null),
          h('span', { className: 'bt-connector-status' }, t(app.about))),
        action === null ? null : h('span', { className: 'bt-connector-actions' }, h(OfficialButton, { action }))),
      h('div', { className: 'bt-set-row' },
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-bs-label' }, t('State')),
          h('span', { className: 'bt-set-hint' }, text))),
      info?.alert
        ? h('div', { className: 'bt-connector-error', role: 'alert' }, info.alert) : null))
}

const getInstaller = () => officialInstall.entries().findLast(entry => typeof entry.row === 'function') ?? null
const noInstaller = () => null

function OfficialSection({ title, hint, official = true, apps, children = null, roster, actions, expanded, onToggle }) {
  const hasAgent = apps.some(app => app.kind === 'agent')
  const snapshot = hasAgent ? getInstaller : noInstaller
  const installer = useSyncExternalStore(hasAgent ? officialInstall.source.subscribe : NO_SUBSCRIBE, snapshot, snapshot)
  const version = installer?.version ?? NO_VERSION
  useSyncExternalStore(installer?.subscribe ?? NO_SUBSCRIBE, version, version)
  useEffect(() => {
    if (installer) void installer.refresh?.()?.catch?.(() => {})
  }, [installer])
  const extra = (Array.isArray(children) ? children : [children]).flat().filter(Boolean)
  if (apps.length === 0 && extra.length === 0) return null
  const rows = apps.map((app) => {
    const resolved = officialState(app, roster, installer)
    const info = app.kind === 'agent' && resolved.state === 'missing'
      && installer?.kinds?.includes(app.id) ? installer.row(app.id, { roster, actions }) : null
    const action = officialAction(app, resolved, roster, actions, installer, info)
    return { app, official, resolved, info, action }
  })
  const open = rows.find(row => row.app.id === expanded)
  return h('section', { className: 'bt-app-section' },
    h('div', { className: 'bt-app-section-head' },
      h('h3', null, title),
      hint === undefined ? null : h('span', { className: 'bt-app-status' }, hint)),
    h('div', { className: 'bt-app-grid' }, rows.map(row => h(OfficialTile, {
      key: row.app.id, ...row, expanded: row.app.id === expanded, onToggle: () => onToggle(row.app.id),
    })), extra),
    open === undefined ? null : h(OfficialDetail, open))
}

const OFFICIAL_APP_IDS = new Set(OFFICIAL_APPS.map(app => app.id))
// Official connectors that show as the services they serve, not as a tile of their own.
const SERVICE_CONNECTOR_IDS = new Set(OFFICIAL_CONNECTOR_APPS.map(app => app.connectorId))
const OFFICIAL_PROVIDER_IDS = new Set(OFFICIAL_ROLE_PROVIDERS)

function officialRoleRows(roster) {
  return shopRoles(roster).filter((row) => {
    if (OFFICIAL_APP_IDS.has(row.id) || row.builtIn) return false
    if (row.provider) return OFFICIAL_PROVIDER_IDS.has(row.id)
    return Boolean(row.record || row.listed?.installable)
  })
}

function AppsPage({ roster, actions, id = null, upstream = UPSTREAM_SHOWN_IDS }) {
  const [query, setQuery] = useState('')
  const [selectedCategory, setCategory] = useState('')
  // A connector card opens straight on the app it asks for.
  const asked = typeof id === 'string' && id !== '' ? id : null
  const [view, setView] = useState(asked === null ? null : { app: asked })
  // Asked again while the page is already open: go to that app.
  const lastAsked = useRef(asked)
  useEffect(() => {
    if (asked === lastAsked.current) return
    lastAsked.current = asked
    if (asked !== null) setView({ app: asked })
  }, [asked])
  const [expanded, setExpanded] = useState(null)
  const [error, setError] = useState(null)
  // The service tile whose Connect started the sign-in draws it; the others only show the state.
  const [signInTile, setSignInTile] = useState(null)
  const flightOf = useFlights()
  const run = (task, onDone) => Promise.resolve(task).then((value) => { setError(null); onDone?.(value) }, failure => setError(failure?.message ?? String(failure)))
  const roleOperation = useRolePackageAction(run)
  const rolesEnabled = rolesOn(roster?.prefs)
  const requested = useRef(false)
  useEffect(() => {
    if (!rolesEnabled || requested.current || !actions.roleCatalog) return
    requested.current = true
    void run(actions.roleCatalog())
  }, [rolesEnabled, actions.roleCatalog])
  const roleRows = officialRoleRows(roster)
  const roleView = typeof view === 'string' && view.startsWith('role:')
  const shownRole = roleView ? roleRows.find(row => row.key === view) : undefined
  const resetRoles = roleView && !shownRole
  useEffect(() => {
    if (resetRoles) setView(null)
  }, [resetRoles])
  const data = roster?.connectors ?? { connectors: [], mail: { accounts: [], google: false } }
  const mail = data.mail ?? { accounts: [] }
  const accounts = mail.accounts ?? []
  const mailbox = {
    id: 'mail', name: t('Mailbox'), category: 'work', about: t('QQ, 163, 126, Gmail, iCloud, and other IMAP mail'),
    state: accounts.length > 0 ? 'ready' : (mail.pending?.length ?? 0) > 0 ? 'connecting' : 'off',
    account: accounts.length === 1 ? accounts[0].address : accounts.length > 1 ? t('{count} accounts', { count: accounts.length }) : null,
  }
  // Exclude Amap before both tile selection and direct connector links.
  const apps = [mailbox, ...(data.connectors ?? []).filter(c => c.id !== 'mail' && c.id !== 'amap')]
  const allowed = new Set(upstream)
  const mailAllowed = allowed.has('mail')
  const tiles = apps.filter(app => app.custom === true || allowed.has(app.id))
  // Automagik's own connectors (the host marks their rows) are always shown, in the official section.
  const officialConnectors = apps.filter(app => app.official === true && app.custom !== true)
  const shownCategories = CATEGORIES.filter(([id]) => tiles.some(app => app.category === id))
  const category = shownCategories.some(([id]) => id === selectedCategory) ? selectedCategory : ''
  useEffect(() => {
    if (category !== selectedCategory) setCategory('')
  }, [category, selectedCategory])
  const readyMailAccounts = mailAllowed ? accounts.filter(account => !account.error) : []
  const readyRows = [...officialConnectors, ...tiles].filter(app => app.id !== 'mail' && app.state === 'ready')
  const marks = [...readyMailAccounts.map(account => ({ id: 'mail-' + account.provider, name: account.address })), ...readyRows]
  const count = readyMailAccounts.length + readyRows.length
  const open = id => setView({ app: id })
  const back = () => setView(null)
  const banner = error ? h('div', { className: 'bt-connector-error bt-connector-banner', role: 'alert' }, hostText(error)) : null

  if (shownRole) {
    return h(Subview, { key: shownRole.key, title: shownRole.name, onBack: back }, banner,
      h(RoleShopCard, { row: shownRole, roster, actions, operation: roleOperation }),
      rolePackageResult(roleOperation.result))
  }
  if (view?.app === 'mail') {
    return h(Subview, { title: t('Mailbox'), onBack: back }, banner,
      h('div', { className: 'bt-set-card bt-connectors-card' },
        accounts.map(account => h(MailAccount, { key: account.id, account, actions, run })),
        (mail.pending ?? []).map(p => h(MailPending, { key: p.address ?? 'google', pending: p })),
        h(MailCatalogRow, { mail, actions }),
        h(MailRules, { mail, bots: roster?.bots, actions, run })))
  }
  const shown = view?.app ? apps.find(app => app.id === view.app) : null
  if (shown) {
    return h(Subview, { title: shown.name, onBack: back },
      h('div', { className: 'bt-set-card bt-connectors-card bt-app-detail' }, h(ConnectorRow, { key: shown.id, connector: shown, actions })),
      shown.about ? h('p', { className: 'bt-app-about' }, t(shown.about)) : null,
      shown.id === 'workit' && shown.official
        ? h('p', { className: 'bt-app-about' }, t('Connecting Workit once turns on Gmail, Google Drive, Docs, Sheets, Slides and Calendar, Microsoft 365 Outlook mail and calendar, and live Word (.docx) editing.'))
        : null)
  }
  if (view === 'connected') {
    return h(Subview, { title: t('Connected'), onBack: back }, banner,
      h('div', { className: 'bt-set-card bt-connectors-card' },
        count === 0 ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No apps connected'))) : null,
        readyRows.map(app => h(ConnectorRow, { key: app.id, connector: app, actions })),
        readyMailAccounts.map(account => h(MailAccount, { key: account.id, account, actions, run })),
        mailAllowed && readyMailAccounts.length > 0 ? h(MailRules, { mail, bots: roster?.bots, actions, run }) : null))
  }
  if (view === 'custom') {
    return h(Subview, { title: t('Other MCP server'), onBack: back }, banner,
      h('div', { className: 'bt-set-card bt-connectors-card' }, h(AddMenu, { actions, run, onClose: back })))
  }

  const inCategory = id => tiles.filter(app => app.category === id)
  const customRows = tiles.filter(app => app.custom === true)
  const queryText = query.trim()
  const searching = queryText !== ''
  // Products, roles and coding agents have no upstream category.
  const appMatches = app => matches(queryText, app.name, app.about, t(app.about))
  const official = category === '' ? OFFICIAL_APPS.filter(appMatches) : []
  const foundConnectors = category === '' ? officialConnectors.filter(app => !SERVICE_CONNECTOR_IDS.has(app.id) && appMatches(app)) : []
  const connectorTiles = foundConnectors.map(app => h(AppTile, { key: app.id, app, actions, onOpen: () => open(app.id) }))
  // The services an official connector serves: every tile shows that one connector's row.
  const foundServices = category === '' ? OFFICIAL_CONNECTOR_APPS.flatMap((service) => {
    const row = officialConnectors.find(app => app.id === service.connectorId)
    if (row === undefined) return []
    return matches(queryText, service.name, service.about, t(service.about), row.name, ...service.keywords) ? [{ service, row }] : []
  }) : []
  const signInAt = foundServices.find(({ service }) => service.id === signInTile) ?? foundServices[0]
  const serviceTiles = foundServices.map(({ service, row }) => h(AppTile, {
    key: service.id, actions, onOpen: () => open(row.id), onConnect: () => setSignInTile(service.id), flight: flightOf(row.id),
    app: {
      ...row, name: service.name, mark: service.mark, via: row.name, subtitle: t(service.about),
      ...(signInAt?.service === service ? {} : { pending: undefined }),
    },
  }))
  const servicesSection = serviceTiles.length === 0 ? null : h('section', { key: 'services', className: 'bt-app-section' },
    h('div', { className: 'bt-app-section-head' },
      h('h3', null, t('Workspace & Office')),
      h('span', { className: 'bt-app-status' }, t('Connect once with Workit'))),
    h('div', { className: 'bt-app-grid' }, serviceTiles))
  const codingAgents = category === '' ? CODING_AGENTS.filter(appMatches) : []
  const foundRoles = category === '' ? roleRows.filter(row =>
    matches(queryText, row.name, row.id, row.listed?.name, row.listed?.publisher, row.record?.publisher,
      row.record?.version, row.listed?.version, row.declarations?.description,
      row.listed ? t(row.listed.installable ? 'Official' : 'Community') : t('Installed'))) : []
  const roleTiles = foundRoles.length ? h(RoleShopTiles, {
    key: 'roles', rows: foundRoles, roster, actions, operation: roleOperation, open: setView,
    mark: h(BrandMark, { art: ROLE_MARK_ART }),
  }) : null
  const found = tiles.filter(app => (category === '' || app.category === category) && matches(queryText, app.name, app.about ?? ''))
  const toggle = id => setExpanded(current => (current === id ? null : id))
  const officialSection = h(OfficialSection, {
    key: 'official', title: t('Automagik official'), hint: t('Included with Automagik'), apps: official,
    roster, actions, expanded, onToggle: toggle,
  }, connectorTiles, roleTiles)
  const codingSection = h(OfficialSection, {
    key: 'coding-agents', title: t('Coding agents'), official: false, apps: codingAgents,
    roster, actions, expanded, onToggle: toggle,
  })
  let body
  if (searching || category !== '') {
    body = found.length === 0 && official.length === 0 && foundConnectors.length === 0 && foundServices.length === 0
      && foundRoles.length === 0 && codingAgents.length === 0
      ? h('p', { className: 'bt-app-empty' }, t('Nothing matches'))
      : [officialSection, codingSection, servicesSection, found.length === 0 ? null : h(Grid, { key: 'found', apps: found, actions, open })]
  } else {
    body = [
      officialSection,
      codingSection,
      servicesSection,
      h(Section, { key: 'custom', title: t('Custom'), apps: customRows, actions, open }),
      ...shownCategories.map(([id, label]) => h(Section, { key: id, title: t(label), apps: inCategory(id), actions, open, onAll: () => setCategory(id) })),
    ]
  }
  return h('div', { className: 'bt-apps' },
    banner,
    rolePackageResult(roleOperation.result),
    h('div', { className: 'bt-app-bar' },
      h('label', { className: 'bt-app-search' },
        h(SearchIcon),
        h('input', { type: 'search', 'aria-label': t('Search apps'), placeholder: t('Search apps'), value: query, onChange: e => setQuery(e.target.value) })),
      h('button', { type: 'button', className: 'bt-app-pill', onClick: () => setView('custom') }, h(PlusIcon), t('Custom')),
      h(ConnectedSummary, { apps: marks, count, onClick: () => setView('connected') })),
    shownCategories.length === 0 ? null : h('div', { className: 'bt-app-chips', role: 'group', 'aria-label': t('Category') },
      [['', 'All'], ...shownCategories].map(([id, label]) => h('button', { key: id || 'all', type: 'button', 'aria-pressed': category === id, onClick: () => setCategory(id) }, t(label)))),
    body)
}

// --- the mock behind ?mock-apps ------------------------------------------
//
// The preview shows sample states for products and coding agents. Each row expands in
// place, and the sample controls work without using the roster or calling host actions.

const MOCK_STATE = Object.freeze({
  omni: 'installed', genie: 'missing', claude: 'sign-in', codex: 'installed',
  antigravity: 'missing', grok: 'missing', hermes: 'installed', omp: 'missing',
})

const mockFlag = () => {
  try {
    const search = String(window.location?.search ?? '').replace(/^\?/, '')
    return search.split('&').some(part => part === 'mock-apps' || part.startsWith('mock-apps='))
  } catch {
    return false
  }
}

const mockRows = (apps, official, query) => apps.map((app) => {
  const state = MOCK_STATE[app.id] ?? 'missing'
  return {
    ...app, official, state, about: t(app.about), subtitle: officialStateText(state), done: official && state === 'installed',
    label: official ? (state === 'installed' ? t('Installed') : t('Install')) : t('Open'),
  }
}).filter(app => matches(query, app.name, app.about))

function MockTile({ app, expanded, onToggle }) {
  return h('div', { className: 'bt-app', 'data-state': app.state === 'installed' ? 'ready' : 'off' },
    h('button', { type: 'button', className: 'bt-app-main', 'aria-expanded': expanded, onClick: onToggle },
      h('span', { className: 'bt-app-icon' }, h(OfficialMark, { app })),
      h('span', { className: 'bt-app-text' },
        h('span', { className: 'bt-app-name' }, app.name, app.official ? h('span', { className: 'bt-tag' }, t('Official')) : null),
        h('span', { className: 'bt-app-status' }, app.subtitle))),
    // A sample control never touches the host: it opens the sample row like the row itself.
    h('button', { type: 'button', className: app.done ? 'bt-app-btn bt-app-btn-done' : 'bt-app-btn', onClick: onToggle },
      app.done ? h(CheckIcon) : null, app.label))
}

function MockDetail({ app }) {
  return h('div', { className: 'bt-set-card bt-connectors-card bt-app-detail bt-app-expanded' },
    h('div', { className: 'bt-connector', 'data-state': app.state === 'installed' ? 'ready' : 'off' },
      h('div', { className: 'bt-connector-head' },
        h('span', { className: 'bt-connector-mark' }, h(OfficialMark, { app, size: 20 })),
        h('span', { className: 'bt-connector-text' },
          h('span', { className: 'bt-connector-name' }, app.name, app.official ? h('span', { className: 'bt-tag' }, t('Official')) : null),
          h('span', { className: 'bt-connector-status' }, app.subtitle))),
      h('div', { className: 'bt-set-row' },
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-bs-label' }, t('SAMPLE DATA')),
          h('span', { className: 'bt-set-hint' }, t('Sample row: nothing is installed from this preview.'))))))
}

function MockSection({ title, hint, rows, expanded, onToggle }) {
  if (rows.length === 0) return null
  const open = rows.find(row => row.id === expanded)
  return h('section', { className: 'bt-app-section' },
    h('div', { className: 'bt-app-section-head' },
      h('h3', null, title),
      hint === undefined ? null : h('span', { className: 'bt-app-status' }, hint)),
    h('div', { className: 'bt-app-grid' }, rows.map(row => h(MockTile, {
      key: row.id, app: row, expanded: row.id === expanded, onToggle: () => onToggle(row.id),
    }))),
    open === undefined ? null : h(MockDetail, { app: open }))
}

function MockAppsPage() {
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState('genie')
  const queryText = query.trim()
  const official = mockRows(OFFICIAL_APPS, true, queryText)
  const codingAgents = mockRows(CODING_AGENTS, false, queryText)
  const toggle = id => setExpanded(current => (current === id ? null : id))
  return h('div', { className: 'bt-apps', 'data-mock': 'apps' },
    h('div', { className: 'bt-app-note', role: 'note' },
      h('span', { className: 'bt-tag' }, t('SAMPLE DATA')),
      h('span', null, t('A mock of the Apps page. Nothing here installs; click a row to expand it.'))),
    h('div', { className: 'bt-app-bar' },
      h('label', { className: 'bt-app-search' },
        h(SearchIcon),
        h('input', { type: 'search', 'aria-label': t('Search apps'), placeholder: t('Search apps'), value: query, onChange: e => setQuery(e.target.value) })),
      h('button', { type: 'button', className: 'bt-app-pill', onClick: () => {} }, h(PlusIcon), t('Custom'))),
    official.length === 0 && codingAgents.length === 0
      ? h('p', { className: 'bt-app-empty' }, t('Nothing matches'))
      : [
        h(MockSection, { key: 'official', title: t('Automagik official'), hint: t('Included with Automagik'), rows: official, expanded, onToggle: toggle }),
        h(MockSection, { key: 'coding-agents', title: t('Coding agents'), rows: codingAgents, expanded, onToggle: toggle }),
      ])
}

// The flag is read at render time, so without it the page is the real page, unchanged.
export function ConnectorsPage(props) {
  return mockFlag() ? h(MockAppsPage) : h(AppsPage, props)
}

export const CONNECTORS_PAGE_CSS = `
.bt-apps{display:flex;flex-direction:column;gap:14px;container-type:inline-size}
.bt-app-note{display:flex;align-items:center;gap:8px;min-height:24px;font-size:12px;line-height:16px;color:var(--bt-ink-3)}
.bt-app-note .bt-tag{max-width:none}
.bt-app-expanded{grid-column:1/-1;margin-top:4px}
.bt-app-bar{display:flex;align-items:center;gap:8px}
.bt-app-search{flex:1;min-width:0;display:flex;align-items:center;gap:8px;height:36px;padding:0 14px;border:1px solid var(--bt-line);border-radius:999px;background:var(--bt-card);color:var(--bt-ink-3);cursor:text}
.bt-app-search:focus-within{border-color:var(--bt-line-2)}
.bt-app-search svg{flex:none;width:15px;height:15px}
.bt-app-search input{flex:1;min-width:0;border:0;outline:none;background:none;color:var(--bt-ink);font:inherit;font-size:13px}
.bt-app-search input::-webkit-search-cancel-button{display:none}
@media (max-width:640px){
  .bt-app-bar{flex-wrap:wrap}
  .bt-app-search{flex-basis:12em}
}
.bt-app-pill,.bt-app-summary{flex:none;display:inline-flex;align-items:center;gap:6px;height:36px;padding:0 14px;border:1px solid var(--bt-line);border-radius:999px;background:var(--bt-card);color:var(--bt-ink);font:inherit;font-size:13px;cursor:pointer;transition:background-color .12s ease}
.bt-app-pill:hover,.bt-app-summary:hover{background:var(--bt-hover)}
.bt-app-pill svg{width:14px;height:14px}
.bt-app-summary{padding:0 10px 0 6px;border-color:transparent;background:none;color:var(--bt-ink-2)}
.bt-app-summary svg{width:12px;height:12px}
.bt-app-stack{display:inline-flex}
.bt-app-stack .bt-app-icon{border-radius:6px;box-shadow:0 0 0 1.5px var(--bt-main)}
.bt-app-stack .bt-app-icon+.bt-app-icon{margin-left:-6px}
.bt-app-stack .bt-app-icon svg,.bt-app-stack .bt-connector-mono{width:13px;height:13px;font-size:9px}
.bt-app-chips{display:flex;flex-wrap:wrap;gap:6px}
.bt-app-chips button{height:28px;padding:0 12px;border:0;border-radius:999px;background:var(--bt-hover);color:var(--bt-ink);font:inherit;font-size:13px;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-app-chips button:hover{background:var(--bt-active)}
.bt-app-chips button[aria-pressed=true]{background:var(--bt-ink);color:var(--bt-main)}
.bt-app-section{display:flex;flex-direction:column;gap:4px;margin-top:6px}
.bt-app-section-head{display:flex;align-items:center;justify-content:space-between;min-height:24px}
.bt-app-section-head h3{margin:0;font-size:14px;line-height:20px;font-weight:600}
.bt-app-all{border:0;background:none;padding:2px 4px;color:var(--bt-ink-3);font:inherit;font-size:12px;cursor:pointer}
.bt-app-all:hover{color:var(--bt-ink)}
.bt-app-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:28px;align-items:start}
@container (max-width:520px){.bt-app-grid{grid-template-columns:minmax(0,1fr)}}
.bt-app{position:relative;display:flex;align-items:center;gap:10px;min-height:60px;border-radius:12px}
.bt-app-main{flex:1;min-width:0;display:flex;align-items:center;gap:12px;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.bt-app-icon{--bt-mark-ink:var(--bt-ink);flex:none;display:inline-flex;align-items:center;justify-content:center;border-radius:10px;background:var(--bt-card);box-shadow:inset 0 0 0 .5px var(--bt-line-2)}
.bt-app-icon svg{width:22px;height:22px}
.bt-app-text{min-width:0;display:flex;flex-direction:column;gap:1px}
.bt-app-name{display:inline-flex;align-items:center;gap:6px;font-size:14px;line-height:20px;color:var(--bt-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-app-status{font-size:12px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-app[data-state=error] .bt-app-status,.bt-app[data-error] .bt-app-status{color:var(--st-bad-strong,var(--bt-danger))}
.bt-app-btn{flex:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;min-width:72px;height:28px;padding:0 14px;border:0;border-radius:999px;background:var(--bt-hover);color:var(--bt-ink);font:inherit;font-size:13px;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-app-btn:hover:not(:disabled){background:var(--bt-active)}
.bt-app-btn:disabled{opacity:.5;cursor:default}
.bt-app-btn svg{width:13px;height:13px}
.bt-app-btn-done{background:none;color:var(--bt-ink-2);box-shadow:inset 0 0 0 1px var(--bt-line)}
.bt-app-icon svg{transition:filter .6s ease,opacity .6s ease}
.bt-app:not([data-state=ready]) .bt-app-icon svg{filter:grayscale(1);opacity:.5}
.bt-app[data-fresh] .bt-app-icon{animation:bt-app-pop .5s cubic-bezier(.3,1.5,.5,1)}
.bt-app[data-fresh]::after{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(105deg,transparent 28%,color-mix(in srgb,var(--bt-ink) 7%,transparent) 44%,color-mix(in srgb,var(--bt-ink) 2%,transparent) 50%,color-mix(in srgb,var(--bt-ink) 7%,transparent) 56%,transparent 72%);background-size:300% 100%;border-radius:inherit;animation:bt-app-shine .9s cubic-bezier(.25,.8,.3,1) both}
.bt-app[data-fresh] .bt-app-btn-done{animation:bt-app-done .4s ease-out}
@keyframes bt-app-pop{0%{transform:scale(.86)}55%{transform:scale(1.07)}100%{transform:scale(1)}}
@keyframes bt-app-shine{0%{background-position:100% 0}100%{background-position:0 0}}
@keyframes bt-app-done{0%{opacity:.4;transform:scale(.94)}100%{opacity:1;transform:none}}
.bt-app[data-signing]{flex-wrap:wrap;padding-bottom:12px}
.bt-app[data-signing] .bt-app-main{flex-basis:100%;min-height:60px}
.bt-app[data-signing] .bt-connector-form{flex:1 0 100%;min-width:0}
.bt-app-empty{margin:24px 0;text-align:center;font-size:13px;color:var(--bt-ink-3)}
.bt-app-sub{display:flex;flex-direction:column;gap:12px}
.bt-app-sub-head{display:flex;align-items:center;gap:4px;margin-left:-6px}
.bt-app-sub-head h3{margin:0;font-size:14px;line-height:20px;font-weight:600}
.bt-app-about{margin:0 4px;font-size:13px;line-height:20px;color:var(--bt-ink-2)}
.bt-connector-mark{--bt-mark-ink:var(--bt-ink)}
.bt-official-brand-mark{object-fit:contain}
[data-bt-motion=off] .bt-app,[data-bt-motion=off] .bt-app *,[data-bt-motion=off] .bt-app::after{animation:none!important;transition:none!important}
@media (prefers-reduced-motion:reduce){.bt-app[data-fresh]::after,.bt-app[data-fresh] .bt-app-icon,.bt-app[data-fresh] .bt-app-btn-done{animation:none}}
`
