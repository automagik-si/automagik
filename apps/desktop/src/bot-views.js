// The Bot browsers in the app window. Each Bot tab is one WebContentsView in its Bot's own
// persistent partition, laid over the rectangle the Bot browser panel reports (bots-dsh
// src/client/bot-browsers.js, through preload.cjs `dsBotApp.browser`); the owner steers them
// there, and the Bot drives the same views through the loopback CDP relay (bot-relay.js).
// Bot views are not the app's pages: harden() in main.js leaves them alone (`owns`), and they
// get the policy below instead. A page's new window becomes a new tab of the same Bot, nothing
// goes to the system browser, and a page gets no non-web scheme and not dsh's own port at a
// loopback address or name (localhost, *.localhost, 127.x, [::1]); a public name that resolves
// to loopback is not caught here, since the Bot team's executor resolves hosts and decides
// the rest. Saved tabs are dsh's (browser-profiles/<botId>); these views only reopen what dsh
// or the panel asks for.
//
// Ported from DS Bot's app, app/src/bot-views.mjs and app/src/bot-browser.mjs at
// 4a7b55069ad300eae8be42a74f31bc170b40ead7 (https://github.com/Fei2411/DS-Bot, Apache-2.0;
// see NOTICE): the relay moved to bot-relay.js, the view-state file left out, dialogs reach
// the Bot, and a crashed page loads again.
import { createHash, randomUUID } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

const BOT_ID = /^session-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
export const isBotId = value => typeof value === 'string' && BOT_ID.test(value)
export const isTabId = value => typeof value === 'string' && value.length > 0 && value.length <= 200

/** A Bot's persistent partition: the same Bot keeps the same storage (and sign-ins) across restarts. */
export const partitionOf = botId => `persist:ds-bot-browser-${createHash('sha256').update(`bot:${botId}`).digest('hex').slice(0, 32)}`

const LOOPBACK = new Set(['localhost', '0.0.0.0', '[::1]', '[::]', '[::ffff:7f00:1]'])
const METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata.goog', 'instance-data'])
function parseIpv6Groups(raw) {
  let host = raw.toLowerCase()
  const zone = host.indexOf('%')
  if (zone !== -1) host = host.slice(0, zone)
  if (host.includes('.')) {
    const lastColon = host.lastIndexOf(':')
    if (lastColon === -1) return null
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host.slice(lastColon + 1))
    if (!v4) return null
    const octets = v4.slice(1).map(Number)
    if (octets.some(n => n > 255)) return null
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    host = `${host.slice(0, lastColon)}:${hi}:${lo}`
  }
  const halves = host.split('::')
  if (halves.length > 2) return null
  const parsePart = part => (part === '' ? [] : part.split(':'))
  const left = parsePart(halves[0])
  const right = halves.length === 2 ? parsePart(halves[1]) : []
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null
  const full = [...left, ...Array(missing).fill('0'), ...right]
  if (full.length !== 8 || full.some(g => !/^[0-9a-f]{1,4}$/.test(g))) return null
  return full.map(g => parseInt(g, 16))
}
const isMetadataIpv4 = (a, b, c, d) => (a === 169 && b === 254) || (a === 100 && b === 100 && c === 100 && d === 200)
// Cloud IPv6 metadata endpoints: AWS IMDSv6 (fd00:ec2::254) and GCP (fd20:ce::254).
// Do not block all fc00::/7 or fe80::/10, which breaks Tailscale (fd7a:115c:a1e0::/48)
// and IPv6 private/mDNS LANs.
const METADATA_IPV6 = [
  [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254],
  [0xfd20, 0x00ce, 0, 0, 0, 0, 0, 0x0254],
]
const isMetadataIpv6 = groups => METADATA_IPV6.some(target => target.every((value, index) => groups[index] === value))
const WILDCARD_DNS_SUFFIX = /\.(?:nip\.io|sslip\.io|xip\.io|traefik\.me|localtest\.me|lvh\.me)$/u
function isWildcardMetadataDomain(host) {
  if (!WILDCARD_DNS_SUFFIX.test(host)) return false
  if (/(?:^|[.-])169[.-]254[.-]\d{1,3}[.-]\d{1,3}(?:\.|$)/u.test(host)) return true
  if (/(?:^|[.-])100[.-]100[.-]100[.-]200(?:\.|$)/u.test(host)) return true
  if (/(?:^|[.-])a9fe[0-9a-f]{4}(?:\.|$)/u.test(host)) return true
  if (/(?:^|[.-])646464c8(?:\.|$)/u.test(host)) return true
  return false
}
function isBlockedMetadataHost(rawHostname) {
  let host = String(rawHostname ?? '').toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  host = host.replace(/\.+$/u, '')
  if (host === '') return false
  if (METADATA_HOSTS.has(host) || host.endsWith('.metadata.google.internal') || host.endsWith('.metadata.goog') || host.endsWith('.instance-data')) return true
  if (isWildcardMetadataDomain(host)) return true
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number)
    return isMetadataIpv4(a, b, c, d)
  }
  if (!host.includes(':')) return false
  const groups = parseIpv6Groups(host)
  if (!groups) return false
  if (isMetadataIpv6(groups)) return true
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
    return isMetadataIpv4(groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff)
  }
  return false
}

/** Whether a URL reaches dsh itself: its port answers under every loopback name. */
export function isAppHost(url, origin) {
  if (!origin) return false
  const host = new URL(origin)
  if (url.port !== host.port) return false
  const raw = url.hostname.toLowerCase()
  const name = (raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw).replace(/\.+$/u, '')
  const originName = host.hostname.toLowerCase().replace(/\.+$/u, '')
  if (name === originName || LOOPBACK.has(raw.replace(/\.+$/u, '')) || LOOPBACK.has(name) || name.endsWith('.localhost') || /^127\./u.test(name)) return true
  if (name.includes(':')) {
    const groups = parseIpv6Groups(name)
    if (groups && groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
      return (groups[6] >> 8) === 127
    }
  }
  return false
}

const credentialFree = url => url.username === '' && url.password === ''

/** Where a Bot page may go, or open a new tab to: http(s) without credentials, never dsh or metadata. */
export function allowedNavigation(value, origin) {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return (url.protocol === 'http:' || url.protocol === 'https:') && credentialFree(url) && !isAppHost(url, origin) && !isBlockedMetadataHost(url.hostname)
}

/** Every request of a Bot page: network ones as navigations allow, else only inert local schemes. */
export function requestAllowed(value, origin) {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  if (['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return credentialFree(url) && !isAppHost(url, origin) && !isBlockedMetadataHost(url.hostname)
  return ['about:', 'data:', 'blob:'].includes(url.protocol)
}

async function resolvedDestinationAllowed(url, origin, lookup) {
  const raw = url.hostname.toLowerCase()
  const host = (raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw).replace(/\.+$/u, '')
  if (host === '') return false
  if (isIP(host) !== 0) return !isBlockedMetadataHost(host) && !isAppHost(url, origin)
  let entries
  try {
    entries = await lookup(host, { all: true, verbatim: true })
  } catch {
    return false
  }
  const addresses = Array.isArray(entries) ? entries.map(entry => String(entry?.address ?? '')).filter(Boolean) : []
  if (addresses.length === 0) return false
  for (const address of addresses) {
    if (isBlockedMetadataHost(address)) return false
    const resolvedUrl = new URL(url.href)
    resolvedUrl.hostname = address.includes(':') ? `[${address}]` : address
    if (isAppHost(resolvedUrl, origin)) return false
  }
  return true
}

/** Async navigation check: validates static rules plus resolved DNS destination against metadata and dsh's port. */
export async function allowedNavigationAsync(value, origin, { lookup = dnsLookup } = {}) {
  if (!allowedNavigation(value, origin)) return false
  return resolvedDestinationAllowed(new URL(value), origin, lookup)
}

/** Async request check: validates static rules plus resolved DNS destination (including redirects). */
export async function requestAllowedAsync(value, origin, { lookup = dnsLookup } = {}) {
  if (!requestAllowed(value, origin)) return false
  const url = new URL(value)
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return true
  return resolvedDestinationAllowed(url, origin, lookup)
}

// The panel's rectangle in its page's CSS pixels.
const rectOf = rect => ({
  x: Math.max(0, Math.round(Number(rect?.left) || 0)),
  y: Math.max(0, Math.round(Number(rect?.top) || 0)),
  width: Math.max(1, Math.round(Number(rect?.width) || 800)),
  height: Math.max(1, Math.round(Number(rect?.height) || 600)),
})
// A tab the panel never placed takes this much of dsh's page.
const UNPLACED = { width: 1280, height: 900 }

export class BotViews {
  #window
  #WebContentsView
  #session
  #origin
  #page
  #devTools
  #onChange
  #lookup
  #views = new Map()
  #held = new Set()
  // The Bot partitions' sessions opened here: a webContents in one of them is a Bot view.
  #storages = new WeakSet()
  #configured = new Set()
  /** The CDP relay (bot-relay.js), told about each view's life. */
  relay = null
  /** The Bot's agent cursor (bot-cursor.js), told when a Bot's tabs move, show, attach or hold. */
  cursor = null

  /**
   * @param {{ window: () => any, WebContentsView: any, session: any, origin: () => string | undefined, page?: () => ({ x: number, y: number, width: number, height: number, zoom: number, radius?: number } | null), devTools?: boolean, onChange?: (change: object) => void }} options
   * `page` is where dsh's page sits in the window (null until it is laid in), since the panel
   * reports its rectangle in that page; a tab takes the page's corner radius.
   */
  constructor({ window, WebContentsView, session, origin, page = () => null, devTools = false, onChange = () => {}, lookup = dnsLookup }) {
    this.#window = window
    this.#WebContentsView = WebContentsView
    this.#session = session
    this.#origin = origin
    this.#page = page
    this.#devTools = devTools
    this.#onChange = onChange
    this.#lookup = lookup
  }

  /** Whether a webContents is a Bot view's: its session is a Bot partition opened here. */
  owns(contents) {
    try {
      return this.#storages.has(contents.session)
    } catch {
      return false
    }
  }

  /** A Bot's partition, its permissions and requests set before any view opens in it. */
  storageOf(botId) {
    const partition = partitionOf(botId)
    const storage = this.#session.fromPartition(partition)
    if (!this.#configured.has(partition)) {
      this.#configured.add(partition)
      this.#storages.add(storage)
      // Nothing a site asks for is granted: no camera, location, notifications or devices.
      storage.setPermissionRequestHandler((_contents, _permission, callback) => { callback(false) })
      storage.setPermissionCheckHandler(() => false)
      storage.setDevicePermissionHandler(() => false)
      storage.setDisplayMediaRequestHandler((_request, callback) => { callback({}) })
      storage.on('will-download', (event, item, source) => {
        const entry = [...this.#views.values()].find(value => value.botId === botId && value.contents === source)
        if (entry && this.relay) this.relay.download(entry, event, item)
        else event.preventDefault()
      })
      storage.webRequest.onBeforeRequest((details, callback) => {
        if (!requestAllowed(details.url, this.#origin())) {
          callback({ cancel: true })
          return
        }
        void requestAllowedAsync(details.url, this.#origin(), { lookup: this.#lookup })
          .then(allowed => callback({ cancel: !allowed }), () => callback({ cancel: true }))
      })
    }
    return { partition, storage }
  }

  create(botId, { url = 'about:blank', createdByBot = false, openerId, tabId: requested } = {}) {
    const tabId = requested ?? randomUUID()
    const existing = this.#views.get(tabId)
    if (existing) {
      if (existing.botId !== botId) throw new Error('Browser tab belongs to another Bot')
      return existing
    }
    const { partition } = this.storageOf(botId)
    const view = new this.#WebContentsView({
      webPreferences: {
        partition, nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
        contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
        webviewTag: false, plugins: false, navigateOnDragDrop: false, spellcheck: false,
        // A hidden tab keeps its timers: the Bot works in tabs the panel does not show.
        backgroundThrottling: false, devTools: this.#devTools,
      },
    })
    // The tab's contents, kept: once they are destroyed, `view.webContents` answers with others.
    const entry = { tabId, botId, view, contents: view.webContents, createdByBot, openerId, requestedUrl: url, favicon: null, error: null, rect: null, shown: false }
    this.#views.set(tabId, entry)
    this.#window()?.contentView.addChildView(view)
    this.#lay(entry)
    const contents = entry.contents
    const publish = () => this.#publish(entry)
    for (const name of ['did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-start-loading', 'did-stop-loading']) contents.on(name, publish)
    // dsh's page draws the tab's icon: only a self-contained one, never an address it would fetch.
    contents.on('page-favicon-updated', (_event, favicons) => {
      const favicon = favicons?.find(icon => typeof icon === 'string' && icon.startsWith('data:'))
      entry.favicon = favicon ?? null
      publish()
    })
    contents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) { entry.error = description; publish() }
    })
    contents.on('did-start-navigation', (event) => {
      if (event.isMainFrame && !event.isSameDocument) { entry.error = null; publish() }
    })
    const away = (event, target) => { if (!allowedNavigation(target, this.#origin())) event.preventDefault() }
    contents.on('will-navigate', away)
    contents.on('will-redirect', away)
    contents.on('will-frame-navigate', (event) => {
      const allow = event.isMainFrame
        ? allowedNavigation(event.url, this.#origin())
        : requestAllowed(event.url, this.#origin())
      if (!allow) event.preventDefault()
    })
    // A page's new window is a new tab of the same Bot; a form posted to a new window is not.
    contents.setWindowOpenHandler(({ url: target, postBody }) => {
      if (postBody === undefined && allowedNavigation(target, this.#origin())) {
        this.create(botId, { url: target, createdByBot: this.relay?.attached(entry) === true, openerId: tabId })
      }
      return { action: 'deny' }
    })
    contents.on('will-attach-webview', event => event.preventDefault())
    // HTTP authentication is refused: the Bot signs in through the page, the owner through a handoff.
    contents.on('login', (event, _details, _auth, callback) => { event.preventDefault(); callback() })
    // A page that closes itself (a sign-in popup, say) is gone like a tab closed from the panel.
    contents.once('destroyed', () => this.#gone(entry))
    // A crashed page drops the Bot's connection (dsh opens a new one at its next call) and loads again.
    contents.on('render-process-gone', (_event, details) => {
      if (this.#views.get(tabId) !== entry || details?.reason === 'clean-exit') return
      this.relay?.drop(botId)
      entry.error = 'The page crashed. It is loading again.'
      publish()
      setTimeout(() => { if (!contents.isDestroyed()) contents.reload() }, 0)
    })
    this.relay?.created(entry)
    this.#onChange({ type: 'created', ...this.#state(entry) })
    const loadInitial = target => contents.loadURL(target).catch((error) => {
      if (!contents.isDestroyed()) {
        entry.error = String(error?.message ?? error)
        publish()
      }
    })
    if (allowedNavigation(url, this.#origin())) {
      void allowedNavigationAsync(url, this.#origin(), { lookup: this.#lookup })
        .then(
          allowed => (!contents.isDestroyed() ? loadInitial(allowed ? url : 'about:blank') : undefined),
          () => (!contents.isDestroyed() ? loadInitial('about:blank') : undefined),
        )
    } else {
      void loadInitial('about:blank')
    }
    return entry
  }

  place(tabId, rect, visible = rect !== null) {
    const entry = this.#views.get(tabId)
    if (!entry) return false
    if (rect !== null) entry.rect = rectOf(rect)
    entry.shown = visible === true
    this.#lay(entry)
    return true
  }

  /** Every view off screen, as when dsh's page loads again and its panel is gone. */
  hideAll() {
    for (const entry of this.#views.values()) {
      entry.shown = false
      this.#lay(entry)
    }
  }

  /** dsh's page moved or was laid in: every view follows it. */
  relayout() {
    for (const entry of this.#views.values()) this.#lay(entry)
  }

  // Where a tab goes: over the panel's rectangle, else over the start of dsh's page, with the
  // page's corners. A shown tab sits on top of the page (which may have been laid in after
  // it); the others are hidden, still at that size, so the Bot's pages keep their layout.
  #lay(entry) {
    const page = this.#page()
    const zoom = page?.zoom > 0 ? page.zoom : 1
    const box = entry.rect ?? { x: 0, y: 0, width: Math.min(UNPLACED.width, page?.width ?? UNPLACED.width), height: Math.min(UNPLACED.height, page?.height ?? UNPLACED.height) }
    const scale = entry.rect ? zoom : 1
    entry.view.setBounds({
      x: Math.round((page?.x ?? 0) + box.x * scale),
      y: Math.round((page?.y ?? 0) + box.y * scale),
      width: Math.max(1, Math.round(box.width * scale)),
      height: Math.max(1, Math.round(box.height * scale)),
    })
    entry.radius = page?.radius ?? 0
    entry.view.setBorderRadius(entry.radius)
    if (entry.shown) this.#window()?.contentView.addChildView(entry.view)
    entry.view.setVisible(entry.shown)
    this.cursor?.update()
  }

  async operate(botId, action, payload = {}) {
    const entry = this.#owned(botId, payload.tabId)
    const contents = entry.contents
    const history = contents.navigationHistory
    switch (action) {
      case 'navigate': {
        const url = String(payload.url)
        if (!(await allowedNavigationAsync(url, this.#origin(), { lookup: this.#lookup }))) throw new Error('This address is not allowed')
        return contents.loadURL(url)
      }
      case 'command':
        if (payload.command === 'back' && history.canGoBack()) history.goBack()
        else if (payload.command === 'forward' && history.canGoForward()) history.goForward()
        else if (payload.command === 'reload') contents.reload()
        else if (payload.command === 'stop') contents.stop()
        return true
      case 'focus': contents.focus(); return true
      case 'read': return contents.executeJavaScript(String(payload.script))
      case 'close': return this.close(botId, payload.tabId)
      default: throw new Error('Unknown browser view operation')
    }
  }

  async close(botId, tabId) {
    const entry = this.#owned(botId, tabId)
    this.#gone(entry)
    if (!entry.contents.isDestroyed()) entry.contents.close()
    return true
  }

  // A tab leaves: its Bot sessions end, and the view leaves the window too (closing only its
  // contents would keep the child view).
  #gone(entry) {
    if (this.#views.get(entry.tabId) !== entry) return
    this.relay?.closing(entry)
    this.#views.delete(entry.tabId)
    this.#window()?.contentView.removeChildView(entry.view)
    this.cursor?.update()
    this.#onChange({ type: 'closed', botId: entry.botId, tabId: entry.tabId })
  }

  /** A deleted Bot: its tabs close and its partition's storage (its sign-ins) is cleared. */
  async forget(botId) {
    for (const entry of [...this.#views.values()]) if (entry.botId === botId) await this.close(botId, entry.tabId)
    this.relay?.drop(botId)
    this.#held.delete(botId)
    const { storage } = this.storageOf(botId)
    await storage.clearStorageData()
    await storage.clearCache()
  }

  /**
   * The owner takes the Bot's browser (a takeover, a login handoff) or gives it back. While
   * held, the Bot's relay connection is closed and no new one is issued; the views stay and
   * take the owner's input, and the Bot's cursor hides until the Bot's next session.
   */
  async hold(botId, held) {
    if (held) {
      this.#held.add(botId)
      this.relay?.drop(botId)
    } else this.#held.delete(botId)
    this.cursor?.update()
    return true
  }

  isHeld(botId) {
    return this.#held.has(botId)
  }

  sync(botId) {
    return this.entriesOf(botId).map(entry => this.#state(entry))
  }

  entriesOf(botId) {
    return [...this.#views.values()].filter(entry => entry.botId === botId)
  }

  /** The tabs on screen, over the panel. */
  shown() {
    return [...this.#views.values()].filter(entry => entry.shown)
  }

  entry(tabId) {
    return this.#views.get(tabId)
  }

  /**
   * Where the Bot tab that has the keyboard sits in dsh's page: the centre of its panel, in the
   * page's CSS pixels (the rectangle the panel reported). Null when no shown, placed Bot tab is
   * focused. Cmd+W uses it to close the pane the person is in (pane-close.js).
   */
  focusedPoint() {
    const entry = this.shown().find((value) => {
      try {
        return value.rect !== null && !value.contents.isDestroyed() && value.contents.isFocused()
      } catch {
        return false
      }
    })
    if (!entry) return null
    return { x: entry.rect.x + entry.rect.width / 2, y: entry.rect.y + entry.rect.height / 2 }
  }

  /** The view's state changed (a Bot attached or left). */
  changed(entry) {
    this.#publish(entry)
    this.cursor?.update()
  }

  dispose() {
    for (const entry of this.#views.values()) if (!entry.contents.isDestroyed()) entry.contents.close()
    this.#views.clear()
  }

  #owned(botId, tabId) {
    const entry = this.#views.get(tabId)
    if (!entry || entry.botId !== botId) throw new Error('Browser tab does not belong to this Bot')
    return entry
  }

  #state(entry) {
    const contents = entry.contents
    const history = contents.navigationHistory
    return {
      botId: entry.botId, tabId: entry.tabId, createdByBot: entry.createdByBot,
      // Before its first load a tab shows the address it was opened for.
      url: contents.getURL() || entry.requestedUrl, title: contents.getTitle(), loading: contents.isLoading(),
      canGoBack: history.canGoBack(), canGoForward: history.canGoForward(),
      favicon: entry.favicon, error: entry.error, live: true,
      botAttached: this.relay?.attached(entry) === true,
    }
  }

  #publish(entry) {
    if (this.#views.get(entry.tabId) === entry && !entry.contents.isDestroyed()) this.#onChange({ type: 'changed', ...this.#state(entry) })
  }
}
