// The system tray: recent Bot status at a glance, the way back to a hidden window, and an explicit Quit entry.
import { execFile as execFileCallback } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const VALID_STATES = new Set(['waiting', 'working', 'unread', 'idle'])
const MAX_BOTS = 8
const MAX_ICON_CACHE = 64
const MAX_STATE_BYTES = 8 * 1024 * 1024

/** Where the app keeps its tray / keep-running-when-closed preference (RFC 0007 slice 6). */
export const traySettingsFileOf = home => join(home, 'tray.json')

/**
 * Whether closing the window keeps DSH running in the tray: off by default (opt-in) until
 * RFC 0007 idle shutdown and token rotation land.
 */
export function readKeepRunningWhenClosed(file, read = readFileSync) {
  try {
    return JSON.parse(read(file, 'utf8'))?.keepRunningWhenClosed === true
  } catch {
    return false
  }
}

/** Persist the keep-running-when-closed preference atomically, preserving sibling keys. */
export function writeKeepRunningWhenClosed(file, on) {
  let settings = {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) settings = parsed
  } catch {}
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify({ ...settings, keepRunningWhenClosed: on === true }, null, 2)}\n`)
  renameSync(temporary, file)
  return on === true
}

function execFilePromise(file, args, options) {
  return new Promise((resolve, reject) => {
    execFileCallback(file, args, options, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

/**
 * Detect whether a StatusNotifierWatcher tray host is registered on the Linux session D-Bus
 * (e.g. KDE Plasma, GNOME with AppIndicator extension, Waybar). Non-Linux platforms always
 * resolve true; missing D-Bus tools, headless sessions, or absent hosts resolve false so close
 * never hides the window to an invisible tray.
 */
export async function detectLinuxTrayHost({
  platform = process.platform,
  execFile,
  env = process.env,
  timeoutMs = 1000,
} = {}) {
  if (platform !== 'linux') return true
  const run = async (file, args) => {
    const options = { encoding: 'utf8', timeout: timeoutMs, env }
    if (execFile === undefined) return execFilePromise(file, args, options)
    const result = await execFile(file, args, options)
    return typeof result === 'string' ? result : result?.stdout ?? ''
  }
  const probes = [
    {
      file: 'gdbus',
      args: [
        'call', '--session',
        '--dest', 'org.kde.StatusNotifierWatcher',
        '--object-path', '/StatusNotifierWatcher',
        '--method', 'org.freedesktop.DBus.Properties.Get',
        'org.kde.StatusNotifierWatcher', 'IsStatusNotifierHostRegistered',
      ],
      match: output => /\btrue\b/i.test(output),
    },
    {
      file: 'dbus-send',
      args: [
        '--session',
        '--dest=org.kde.StatusNotifierWatcher',
        '--print-reply',
        '/StatusNotifierWatcher',
        'org.freedesktop.DBus.Properties.Get',
        'string:org.kde.StatusNotifierWatcher',
        'string:IsStatusNotifierHostRegistered',
      ],
      match: output => /\bboolean\s+true\b/i.test(output),
    },
  ]
  for (const probe of probes) {
    try {
      return probe.match(await run(probe.file, probe.args))
    } catch (error) {
      if (error?.code !== 'ENOENT') return false
    }
  }
  return false
}

/**
 * Whether closing the window may hide to tray instead of quitting: requires an active tray,
 * a confirmed tray host on Linux, explicit keep-running opt-in, and a live non-closing window.
 */
export function canHideWindowToTray({
  tray,
  trayHostAvailable = true,
  keepRunning,
  closing = false,
  quitting = false,
  window,
} = {}) {
  return Boolean(tray)
    && trayHostAvailable === true
    && keepRunning === true
    && !closing
    && !quitting
    && Boolean(window)
    && (typeof window.isDestroyed !== 'function' || !window.isDestroyed())
}

/**
 * Derive recent Bot statuses and attention badge count from `<home>/bots/state.json` and the
 * live `busy.json` reading (`{ running }`) for the system tray menu and tooltip.
 */
export function readTraySnapshot({ stateFile, busy = null, maxBots = MAX_BOTS, read = readFileSync } = {}) {
  const running = Number.isInteger(busy?.running) && busy.running > 0 ? busy.running : 0
  let state = null
  if (typeof stateFile === 'string' && stateFile !== '') {
    try {
      const text = read(stateFile, 'utf8')
      if (typeof text === 'string' && text.length <= MAX_STATE_BYTES) {
        const parsed = JSON.parse(text)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) state = parsed
      }
    } catch {}
  }
  if (!state || !state.bots || typeof state.bots !== 'object') {
    return { bots: [], badge: 0 }
  }
  const waitingIds = new Set()
  if (state.questions && typeof state.questions === 'object') {
    for (const id of Object.keys(state.questions)) waitingIds.add(id)
  }
  if (state.requests && typeof state.requests === 'object') {
    for (const req of Object.values(state.requests)) {
      if (req && typeof req === 'object' && typeof req.botId === 'string') waitingIds.add(req.botId)
    }
  }
  const workingIds = new Set()
  if (state.works && typeof state.works === 'object') {
    for (const work of Object.values(state.works)) {
      if (!work || typeof work !== 'object' || work.open === false) continue
      if (typeof work.to === 'string') workingIds.add(work.to)
      if (typeof work.botId === 'string') workingIds.add(work.botId)
    }
  }
  const mainIds = new Set(Array.isArray(state.mainBotIds) ? state.mainBotIds.filter(id => typeof id === 'string') : [])
  const entries = Object.entries(state.bots)
    .filter(([key, bot]) => bot && typeof bot === 'object' && typeof bot.name === 'string' && bot.name.trim() !== '' && (typeof (bot.id ?? key) === 'string'))
    .map(([key, bot]) => {
      const id = typeof bot.id === 'string' && bot.id.trim() !== '' ? bot.id : key
      const botState = waitingIds.has(id) ? 'waiting' : workingIds.has(id) ? 'working' : 'idle'
      const rank = botState === 'waiting' ? 0 : botState === 'working' ? 1 : mainIds.has(id) ? 2 : 3
      const stamp = Number(bot.updatedAt ?? bot.createdAt ?? 0) || 0
      return { id, name: bot.name, role: typeof bot.role === 'string' ? bot.role : '', state: botState, rank, stamp }
    })
  // When busy.json reports active turns without explicit Bot-to-Bot works, surface the main
  // (or first) Bot as working so the tray tooltip and menu reflect active background turns.
  if (running > 0 && workingIds.size === 0 && entries.length > 0) {
    const target = entries.find(entry => mainIds.has(entry.id) && entry.state === 'idle')
      ?? entries.find(entry => entry.state === 'idle')
    if (target) {
      target.state = 'working'
      target.rank = 1
    }
  }
  entries.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : b.stamp - a.stamp))
  const bots = entries.slice(0, maxBots).map(({ id, name, role, state: botState }) => ({ id, name, role, state: botState }))
  const badge = waitingIds.size
  return { bots, badge }
}

function sanitizeLine(value, max) {
  const clean = String(value ?? '')
    .replace(/[\r\n\t\u0000-\u001f\u007f-\u009f\p{Cf}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  const points = [...clean]
  if (points.length <= max) return clean
  return `${points.slice(0, Math.max(1, max - 1)).join('')}…`
}

function hashText(text) {
  let value = 2166136261
  for (let i = 0; i < text.length; i += 1) value = Math.imul(value ^ text.charCodeAt(i), 16777619)
  return (value >>> 0).toString(36)
}

function botsSignature(bots, labels) {
  const rowPart = bots.map((entry) => {
    const iconTag = entry.icon ? `${entry.icon.length}:${hashText(entry.icon)}` : ''
    return `${entry.id}\0${entry.name}\0${entry.role}\0${entry.state}\0${iconTag}`
  }).join('\n')
  return `${rowPart}\u001f${JSON.stringify(labels)}`
}

/** Electron `MenuItem.sublabel` requires macOS 14.4+ (Darwin kernel 23.4+). */
export function supportsTraySublabel(platform, osRelease) {
  if (platform !== 'darwin') return false
  if (typeof osRelease !== 'string' || osRelease.trim() === '') return true
  const match = /^(\d+)\.(\d+)/u.exec(osRelease.trim())
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 23 || (major === 23 && minor >= 4)
}

function formatBotBase(entry) {
  const name = sanitizeLine(entry.name, 24) || 'Bot'
  const role = sanitizeLine(entry.role, 16)
  return role ? `${name} · ${role}` : name
}

function formatBotMenuItem(entry, statusLabelOf, useSublabel) {
  const base = formatBotBase(entry)
  if (useSublabel) {
    const sublabel = entry.state === 'idle' ? '' : sanitizeLine(statusLabelOf(entry.state), 24)
    return sublabel ? { label: base, sublabel } : { label: base }
  }
  if (entry.state === 'waiting') {
    const tag = sanitizeLine(statusLabelOf('waiting'), 20)
    return { label: tag ? `• ${base} · ${tag}` : `• ${base}` }
  }
  if (entry.state === 'working') {
    const tag = sanitizeLine(statusLabelOf('working'), 20)
    return { label: tag ? `• ${base} · ${tag}` : `• ${base}` }
  }
  if (entry.state === 'unread') return { label: `• ${base}` }
  return { label: base }
}

function normalizeBots(input) {
  const list = Array.isArray(input) ? input : Array.isArray(input?.bots) ? input.bots : []
  const bots = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 120) : ''
    const name = sanitizeLine(raw.name, 80)
    if (!id || !name) continue
    const role = sanitizeLine(raw.role, 60)
    const state = VALID_STATES.has(raw.state) ? raw.state : 'idle'
    const icon = typeof raw.icon === 'string' && raw.icon.startsWith('data:image/png;base64,') && raw.icon.length <= 16384
      ? raw.icon
      : ''
    bots.push({ id, name, role, state, icon })
    if (bots.length >= MAX_BOTS) break
  }
  const rawLabels = !Array.isArray(input) && input?.labels && typeof input.labels === 'object' ? input.labels : null
  const labels = {}
  if (rawLabels) {
    for (const key of ['recentBots', 'working', 'waiting', 'unread', 'open', 'settings', 'quit']) {
      if (typeof rawLabels[key] === 'string' && rawLabels[key].trim() !== '') {
        labels[key] = sanitizeLine(rawLabels[key], 40)
      }
    }
  }
  return { bots, labels }
}

/**
 * @param {{
 *   Tray: new (image: object) => object,
 *   Menu: { buildFromTemplate: (template: object[]) => object },
 *   platform: string,
 *   osRelease?: string,
 *   image: object,
 *   tooltip: string,
 *   open: { label: string, run: () => void },
 *   settings?: { label: string, accelerator?: string, run: () => void },
 *   keepRunning?: { label: string, checked: () => boolean, run: (next: boolean) => void },
 *   quit: { label: string, run: () => void },
 *   bots?: {
 *     header?: () => string,
 *     statusLabel?: (state: string) => string,
 *     onOpen: (id: string) => void,
 *     createIcon?: (dataUrl: string) => object | undefined,
 *   },
 *   log?: Pick<Console, 'warn'>,
 * }} options the mark, the tooltip and the entries of the menu
 * @returns {{
 *   tray: object,
 *   relabel: () => void,
 *   setBots: (payload: object | object[]) => void,
 *   setBadge: (count: number) => void,
 *   dispose: () => void,
 * }}
 */
export function createTray({ Tray, Menu, platform, osRelease, image, tooltip = 'Automagik', open, settings, keepRunning, quit, bots, log = console }) {
  const tray = new Tray(image)
  const useSublabel = supportsTraySublabel(platform, osRelease)
  let disposed = false
  let botRows = []
  let labelOverrides = {}
  let botsKey = botsSignature([], {})
  let badge = 0
  const iconCache = new Map()

  const iconOf = (dataUrl) => {
    if (!dataUrl || typeof bots?.createIcon !== 'function') return undefined
    if (iconCache.has(dataUrl)) {
      const hit = iconCache.get(dataUrl)
      iconCache.delete(dataUrl)
      iconCache.set(dataUrl, hit)
      return hit
    }
    let created
    try { created = bots.createIcon(dataUrl) } catch { created = undefined }
    if (iconCache.size >= MAX_ICON_CACHE) {
      const oldest = iconCache.keys().next().value
      if (oldest !== undefined) iconCache.delete(oldest)
    }
    iconCache.set(dataUrl, created)
    return created
  }

  const statusLabelOf = (state) => {
    if (state === 'waiting') return labelOverrides.waiting ?? bots?.statusLabel?.('waiting') ?? 'Waiting'
    if (state === 'working') return labelOverrides.working ?? bots?.statusLabel?.('working') ?? 'Working'
    if (state === 'unread') return labelOverrides.unread ?? bots?.statusLabel?.('unread') ?? 'Unread'
    return ''
  }

  const tooltipText = () => {
    const waiting = botRows.filter(entry => entry.state === 'waiting').length
    const working = botRows.filter(entry => entry.state === 'working').length
    const parts = []
    if (waiting > 0) parts.push(`${waiting} ${statusLabelOf('waiting')}`)
    if (working > 0) parts.push(`${working} ${statusLabelOf('working')}`)
    return parts.length > 0 ? `${tooltip} · ${parts.join(', ')}` : tooltip
  }

  const updateTitle = () => {
    if (platform !== 'darwin' || typeof tray.setTitle !== 'function') return
    const title = badge > 0 ? (badge > 99 ? '99+' : String(badge)) : ''
    try { tray.setTitle(title, { fontType: 'monospacedDigit' }) } catch {
      try { tray.setTitle(title) } catch { /* unsupported */ }
    }
  }

  const relabel = () => {
    tray.setToolTip(tooltipText())
    const recentItems = botRows.length > 0 && bots
      ? [
          { label: labelOverrides.recentBots ?? bots.header?.() ?? 'Recent Bots', enabled: false },
          ...botRows.map((entry) => {
            const icon = iconOf(entry.icon)
            const item = {
              ...formatBotMenuItem(entry, statusLabelOf, useSublabel),
              click: () => { bots.onOpen(entry.id) },
            }
            if (icon !== undefined) item.icon = icon
            return item
          }),
          { type: 'separator' },
        ]
      : []

    const appItems = [
      { label: labelOverrides.open ?? open.label, click: () => { open.run() } },
    ]
    if (settings) {
      const settingsItem = {
        label: labelOverrides.settings ?? settings.label,
        click: () => { settings.run() },
      }
      if (settings.accelerator) settingsItem.accelerator = settings.accelerator
      appItems.push(settingsItem)
    }
    if (keepRunning && (typeof keepRunning.visible !== 'function' || keepRunning.visible() === true)) {
      appItems.push({
        label: keepRunning.label,
        type: 'checkbox',
        checked: keepRunning.checked() === true,
        click: () => {
          keepRunning.run(keepRunning.checked() !== true)
          if (!disposed) relabel()
        },
      })
    }

    tray.setContextMenu(Menu.buildFromTemplate([
      ...recentItems,
      ...appItems,
      { type: 'separator' },
      { label: labelOverrides.quit ?? quit.label, click: () => { quit.run() } },
    ]))
  }
  // macOS opens the menu on click instead of raising the window directly.
  if (platform !== 'darwin') tray.on('click', () => { open.run() })
  relabel()
  return {
    tray,
    relabel,
    /** Recent/active Bots shown in the tray menu, with optional localized copy overrides. */
    setBots(payload) {
      const normalized = normalizeBots(payload)
      const nextKey = botsSignature(normalized.bots, normalized.labels)
      if (nextKey === botsKey) return
      botsKey = nextKey
      botRows = normalized.bots
      labelOverrides = normalized.labels
      if (!disposed) relabel()
    },
    /** Unread/waiting count mirrored beside the macOS menu bar icon. */
    setBadge(count) {
      const n = Number.isFinite(Number(count)) ? Math.max(0, Math.floor(Number(count))) : 0
      if (n === badge) return
      badge = n
      if (!disposed) updateTitle()
    },
    /** Take the icon away; the app leaves no dead icon behind. */
    dispose() {
      if (disposed) return
      disposed = true
      iconCache.clear()
      try { tray.destroy() } catch (error) { log.warn(`Automagik: the tray icon did not go away: ${error instanceof Error ? error.message : String(error)}`) }
    },
  }
}
