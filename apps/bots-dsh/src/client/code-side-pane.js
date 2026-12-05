// The Code side's renderer, in its own client chunk (RFC 0030 delivery 1): nothing of this
// file, xterm.js or its stylesheet loads until the view's Terminal face is pressed. The host
// serves it as `client.pane.js` beside `client.js`; code-side.js asks the module loader for it
// on the first render of the pane.
//
// It draws the team tree the host read from the registry and the two ledgers, and the
// herdr-core terminals watched in the app. The watch stream is observe-only, and typing
// uses a separate session.
import { createElement as h, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { t } from './i18n.js'
import { installStyles } from './styles.js'
import { ChevronRightIcon } from './icons.js'
import { MAX_PANES, paneDetails, statusKey, validGrid } from './code-side-model.js'
import { pasteBytes } from './code-side-paste.js'
import XTERM_CSS from '@xterm/xterm/css/xterm.css'

const WORD = { working: () => t('Working'), 'needs-you': () => t('Needs you'), idle: () => t('Idle'), 'not-running': () => t('Not running') }

/** One tree status as the words the bar uses. */
export const statusLabel = status => WORD[statusKey(status)]()

const decode = (text) => {
  if (typeof text !== 'string' || text === '') return new Uint8Array()
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** The pane's ground: the first ancestor with a painted background, so no default black shows through. */
function groundOf(element) {
  for (let node = element; node; node = node.parentElement) {
    const background = getComputedStyle(node).backgroundColor
    if (background && background !== 'rgba(0, 0, 0, 0)' && background !== 'transparent') return background
  }
  return getComputedStyle(document.body).backgroundColor || 'Canvas'
}

// Each pane has a distinct viewer within the window.
const WINDOW_VIEWER = (() => {
  try { return crypto.randomUUID() } catch { return `viewer-${Math.random().toString(36).slice(2)}` }
})()
let hubCount = 0
let typingIntent = 0
let cancelTyping = null
const MIN_FONT_SIZE = 7
const MAX_FONT_SIZE = 12
const OVERLAY_SCROLLBAR_ALLOWANCE = 12

const base64Of = (bytes) => {
  let binary = ''
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  return btoa(binary)
}

/** JSON over the plugin's own exact routes; resolves { status, body }, never the request. */
async function post(path, payload) {
  if (globalThis.__AUTOMAGIK_VIEW__ !== undefined) return { status: 403, body: { error: 'desktop-only' } }
  const answer = await fetch(`api/omni-ui/code/${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  let body = null
  try { body = await answer.json() } catch { body = null }
  return { status: answer.status, body }
}

/** One EventSource for a view. Each shown pane keeps its viewer through stream changes. */
function createPaneHub() {
  const id = `${WINDOW_VIEWER}.${++hubCount}`
  const listeners = new Map()
  let panes = []
  let viewerCount = 0
  let source = null

  const close = () => {
    const previous = source
    source = null
    previous?.close()
  }
  const fail = () => {
    close()
    for (const { key } of panes) listeners.get(key)?.end('failed')
  }
  const start = () => {
    if (source || !panes.length || panes.some(({ key }) => !listeners.has(key))) return
    const multi = panes.length > 1
    const params = new URLSearchParams()
    for (const { botId, worker, viewer } of panes) {
      params.append('bot', botId)
      if (multi || worker) params.append('worker', worker ?? '')
      params.append('viewer', viewer)
    }
    const watch = new EventSource(`api/omni-ui/code/stream?${params}`)
    source = watch
    const ended = new Set()
    for (const name of ['pane', 'data', 'reset', 'close']) {
      watch.addEventListener(name, (event) => {
        if (source !== watch || (!event.data && name !== 'close')) return
        let data = event.data
        if (multi || (name !== 'data' && name !== 'close')) {
          try { data = JSON.parse(data) } catch {
            if (multi || name !== 'pane') return
            data = null
          }
        }
        const p = multi ? data?.p : 0
        if (!Number.isInteger(p) || !panes[p] || ended.has(p)) return
        const listener = listeners.get(panes[p].key)
        if (name === 'close') {
          ended.add(p)
          listener?.end('ended')
          if (ended.size === panes.length) close()
        } else {
          listener?.[name](multi && name === 'data' ? data.d : data)
        }
      })
    }
    // EventSource would retry on its own. Leave recovery to Reconnect.
    watch.onerror = () => { if (source === watch) fail() }
  }
  const reset = () => {
    for (const { key, viewer } of panes) listeners.get(key)?.streamReset(viewer)
    start()
  }
  return {
    setPanes(next) {
      const viewers = new Map(panes.map(({ key, viewer }) => [key, viewer]))
      if (next.length === panes.length && next.every(({ key }) => viewers.has(key))) return
      close()
      panes = next.map(pane => ({ ...pane, viewer: viewers.get(pane.key) ?? `${id}.${++viewerCount}` }))
      reset()
    },
    subscribe(key, listener) {
      listeners.set(key, listener)
      const pane = panes.find(pane => pane.key === key)
      if (pane) listener.streamReset(pane.viewer)
      start()
      return () => {
        listeners.delete(key)
        if (panes.some(pane => pane.key === key)) close()
      }
    },
    reconnect() { close(); reset() },
    fail,
  }
}

/**
 * The terminal pane draws events from its hub in xterm.js. It watches by default. A click
 * takes the pane, and its keys go to the host in small batches until typing ends.
 * No key, batch or paste is ever written to a log or a record here.
 */
export function TerminalPane({ botId, worker, title, refusal, hub, faces, paneKey = `${botId}:${worker ?? 'seat'}` }) {
  const host = useRef(null)
  const [standaloneHub] = useState(() => hub ? null : createPaneHub())
  const stream = hub ?? standaloneHub
  const [phase, setPhase] = useState('connecting')
  const [mode, setMode] = useState('view')
  const [pasteNote, setPasteNote] = useState(false)
  // 'paused': an input batch hit a lost session; 'back': a take succeeded.
  const [resumeNote, setResumeNote] = useState(false)
  const takeRef = useRef(null)
  useEffect(() => {
    const element = host.current
    if (!element) return undefined
    let disposed = false
    let term = null
    let unsubscribe
    let viewer
    let generation = 0
    let pendingPaint = null
    let observer = null
    let fitFrame = 0
    let cleanupPaste = null
    let intent = null
    let streamPhase = 'connecting'
    let typingMode = 'view'
    let session = null
    let queue = []
    let timer = 0
    let flushing = Promise.resolve()
    const setModeNow = (next) => { typingMode = next; setMode(next) }
    const setPhaseNow = (next) => { streamPhase = next; setPhase(next) }

    const fitNow = () => {
      if (disposed) return
      cancelAnimationFrame(fitFrame)
      const measure = (pass) => {
        const screen = element.querySelector('.xterm-screen')?.getBoundingClientRect()
        if (!screen?.width || !screen.height) return
        const style = getComputedStyle(element)
        // clientWidth/clientHeight already exclude any layout space used by scrollbars.
        let width = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
        let height = element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
        // Overlay scrollbars take no layout space but can cover the grid's trailing cells.
        if (screen.height > height && element.offsetWidth === element.clientWidth) width -= OVERLAY_SCROLLBAR_ALLOWANCE
        if (screen.width > width && element.offsetHeight === element.clientHeight) height -= OVERLAY_SCROLLBAR_ALLOWANCE
        if (width <= 0 || height <= 0) return
        const scale = Math.min(width / screen.width, height / screen.height)
        const size = term.options.fontSize
        if (pass > 0 && (scale >= 1 || size === MIN_FONT_SIZE)) return
        let next = Math.round(size * scale * 10) / 10
        if (scale < 1 && next >= size) next = (Math.round(size * 10) - 1) / 10
        next = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, next))
        if (next === size) return
        term.options.fontSize = next
        if (pass < 2) fitFrame = requestAnimationFrame(() => measure(pass + 1))
      }
      fitFrame = requestAnimationFrame(() => measure(0))
    }
    const sendQueue = async (current) => {
      if (session !== current || queue.length === 0) return
      const chunks = queue
      queue = []
      const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0))
      let at = 0
      for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length }
      const answer = await post('input', { session: current, data: base64Of(bytes) }).catch(() => ({ status: 0 }))
      if (disposed || session !== current) return
      if (answer.status === 401 || answer.status === 409) {
        // The lost batch is never replayed.
        session = null
        // A signed-out page closes its watcher to tell the host to release the attaches.
        if (answer.status === 401) stream.fail()
        else void stopTyping('ended')
      }
    }
    const enqueue = (bytes) => {
      if (bytes.length === 0) return
      queue.push(bytes)
      if (timer) return
      const current = session
      timer = setTimeout(() => {
        timer = 0
        flushing = flushing.then(() => sendQueue(current))
      }, 20)
    }
    const clearIntent = () => {
      document.removeEventListener('pointerdown', onOutside, true)
      document.removeEventListener('keydown', onEscape, true)
      if (cancelTyping === stopTyping) cancelTyping = null
      intent = null
    }
    const release = id => post('release', { session: id }).catch(() => {})
    const stopTyping = (next = 'view') => {
      if (intent === typingIntent) typingIntent += 1
      clearIntent()
      const current = session
      session = null
      clearTimeout(timer)
      timer = 0
      queue = []
      flushing = Promise.resolve()
      if (!disposed) {
        setModeNow(next)
        setPasteNote(false)
        setResumeNote(next === 'ended' ? 'paused' : false)
      }
      if (term) term.options.disableStdin = true
      if (current) return release(current)
    }
    const onOutside = (event) => { if (!element.contains(event.target)) void stopTyping() }
    const onEscape = (event) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      void stopTyping()
    }
    // The waking key/paste is dropped. A late reply cannot enable input or steal focus.
    const take = async () => {
      if (streamPhase !== 'open' || typingMode === 'taking' || typingMode === 'typing') return
      const requested = ++typingIntent
      void cancelTyping?.()
      intent = requested
      cancelTyping = stopTyping
      document.addEventListener('pointerdown', onOutside, true)
      document.addEventListener('keydown', onEscape, true)
      setModeNow('taking')
      const answer = await post('take', { bot: botId, worker: worker ?? null, viewer }).catch(() => ({ status: 0 }))
      const accepted = answer.status === 200 && answer.body?.session
      if (disposed || requested !== typingIntent || streamPhase !== 'open' || intent !== requested) {
        if (accepted) void release(accepted)
        if (!disposed && intent === requested) void stopTyping()
        return
      }
      if (accepted) {
        session = accepted
        setModeNow('typing')
        setResumeNote('back')
        term.options.disableStdin = false
        term.focus()
        return
      }
      void stopTyping(answer.status === 409 && answer.body?.error === 'typing-elsewhere' ? 'elsewhere' : 'view')
    }
    takeRef.current = take

    const resize = ({ cols, rows }) => {
      term.resize(cols, rows)
      fitNow()
    }
    const start = async () => {
      const { Terminal } = await import('@xterm/xterm')
      if (disposed) return
      const background = groundOf(element)
      const foreground = getComputedStyle(element).color || 'inherit'
      term = new Terminal({
        cols: 80,
        rows: 24,
        convertEol: false,
        cursorBlink: false,
        disableStdin: true,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: MAX_FONT_SIZE,
        lineHeight: 1.25,
        scrollback: 5000,
        theme: { background, foreground },
      })
      term.open(element)
      fitNow()
      observer = new ResizeObserver(fitNow)
      observer.observe(element)
      term.attachCustomKeyEventHandler((event) => {
        if (event.type !== 'keydown' || typingMode !== 'ended' || streamPhase !== 'open') return true
        if (['Control', 'Shift', 'Alt', 'Meta', 'Escape'].includes(event.key)) return true
        event.preventDefault()
        void take()
        return false
      })
      term.onData((data) => {
        if (typingMode !== 'typing' || !session) return
        setResumeNote(false)
        enqueue(new TextEncoder().encode(data))
      })
      // Bypass xterm's paste handling, which turns line breaks into Enter.
      const onPaste = (event) => {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (typingMode === 'ended') { void take(); return }
        if (typingMode !== 'typing' || !session) return
        const pasted = pasteBytes(event.clipboardData?.getData('text/plain') ?? '')
        setPasteNote(pasted.note ?? false)
        setResumeNote(false)
        enqueue(pasted.bytes)
      }
      element.addEventListener('paste', onPaste, true)
      cleanupPaste = () => element.removeEventListener('paste', onPaste, true)

      const paint = (apply) => {
        if (pendingPaint) pendingPaint.push(apply)
        else apply()
      }
      if (!hub) stream.setPanes([{ key: paneKey, botId, worker }])
      unsubscribe = stream.subscribe(paneKey, {
        streamReset(nextViewer) {
          generation += 1
          setPhaseNow('connecting')
          void stopTyping()
          if (viewer) {
            // Finish old writes before clearing the screen and applying the new history.
            const pending = []
            pendingPaint = pending
            term.write(new Uint8Array(0), () => {
              if (disposed || pendingPaint !== pending) return
              pendingPaint = null
              term.reset()
              resize({ cols: 80, rows: 24 })
              for (const apply of pending) apply()
            })
          } else {
            term.reset()
          }
          viewer = nextViewer
        },
        pane: size => paint(() => {
          if (validGrid(size)) resize(size)
          if (streamPhase === 'connecting') setPhaseNow('open')
        }),
        data: data => paint(() => { if (data) term.write(decode(data)) }),
        reset: size => paint(() => {
          if (!validGrid(size)) return
          const current = generation
          term.write(new Uint8Array(0), () => {
            if (disposed || current !== generation) return
            term.reset()
            resize(size)
          })
        }),
        end(next) {
          setPhaseNow(next)
          void stopTyping()
        },
      })
    }
    void start()
    return () => {
      disposed = true
      takeRef.current = null
      void stopTyping()
      cancelAnimationFrame(fitFrame)
      cleanupPaste?.()
      observer?.disconnect()
      unsubscribe?.()
      try { term?.dispose() } catch { /* already gone */ }
      element.replaceChildren()
    }
  }, [botId, worker, hub, stream, paneKey])
  const watching = phase === 'open' ? t('Watching · view only') : phase === 'ended' ? t('This terminal ended') : phase === 'failed' ? t('The terminal could not be reached') : t('Opening the terminal…')
  const stateWord = mode === 'typing' ? t('Typing · Esc to stop')
    : mode === 'taking' ? t('Taking the pane…')
      : mode === 'elsewhere' ? t('Typing elsewhere · view only')
        : mode === 'ended' ? t('Your session ended · view only')
          : phase === 'open' ? t('View only · click to type') : watching
  const retryable = phase === 'ended' || phase === 'failed'
  return h('div', { className: 'cs-pane' },
    h('div', { className: 'cs-pane-head' },
      h('span', { className: 'cs-pane-title', title }, title),
      faces,
      h('span', { className: 'cs-pane-note', role: 'status', 'data-mode': mode }, stateWord),
      refusal ? h('span', { className: 'cs-paste-note', role: 'status', 'data-wrap': '' }, refusal)
        : resumeNote === 'paused' ? h('span', { className: 'cs-paste-note', role: 'status' }, t('Typing paused after 60 s idle. Press any key to resume'))
        : resumeNote === 'back' ? h('span', { className: 'cs-paste-note', role: 'status' }, t('Typing is back: type again'))
          : pasteNote ? h('span', { className: 'cs-paste-note', role: 'status' }, pasteNote === 'controls-stripped' ? t('Control characters were removed from the paste') : t('Line breaks were removed from the paste')) : null,
      retryable ? h('button', { type: 'button', className: 'cs-btn', onClick: stream.reconnect }, t('Reconnect')) : null),
    h('div', { ref: host, className: 'cs-screen', role: 'button', tabIndex: 0, 'aria-label': stateWord, 'data-code-mode': mode, style: { overflow: 'auto' }, onClick: () => { void takeRef.current?.() } }))
}

const onMac = () => /^mac/i.test(globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || '')
const besideKey = event => event.ctrlKey || event.metaKey

export function TreeRow({ label, status, depth = 0, current, note, title, onClick, action }) {
  const keyboardPick = useRef(false)
  const hint = onMac() ? t('⌘-click to show beside') : t('Ctrl-click to show beside')
  return h('div', null, h('button', {
    type: 'button', className: 'cs-row', 'data-depth': depth, 'aria-current': current ? 'true' : undefined,
    title: title ? `${title}\n${hint}` : hint,
    onClick: (event) => {
      const duplicate = keyboardPick.current && event.detail === 0
      keyboardPick.current = false
      if (!duplicate) onClick({ beside: besideKey(event) })
    },
    onKeyDown: (event) => {
      if (event.key !== 'Enter' || !besideKey(event)) { keyboardPick.current = false; return }
      event.preventDefault()
      keyboardPick.current = true
      if (!event.repeat) onClick({ beside: true })
    },
  },
  h('span', { className: 'cs-row-label' }, label),
  note ? h('span', { className: 'cs-row-note' }, note) : null,
  h('span', { className: `cs-mark cs-mark-${status}`, title: statusLabel(status) }, h('span', { className: 'cs-mark-word' }, statusLabel(status)))),
  action)
}

function herdrAction(herdr, botId) {
  return h('button', {
    type: 'button',
    className: 'cs-btn cs-row-note',
    'aria-label': t('Open in Herdr'),
    title: t('Code: open this Bot’s folder in Herdr'),
    disabled: herdr.busy,
    onPointerEnter: herdr.refresh,
    onClick: (event) => {
      event.stopPropagation()
      herdr.openRow(botId)
    },
  }, t('Herdr'))
}

const TreeFold = ({ label, title, open, onClick }) => h('button', {
  type: 'button', className: 'lb-row', title, 'aria-expanded': open, onClick,
},
  h('span', { className: 'lb-name' }, label),
  h('span', { className: open ? 'lb-chev lb-chev-open' : 'lb-chev' }, h(ChevronRightIcon)))

export function CodeTree({ current, onSelect, sidebar = false, herdr, newControl = null, newStatus = null }) {
  const { tree, loading, error, selected, beside = [] } = current
  const shown = [selected, ...beside].filter(Boolean)
  const isCurrent = (botId, worker = null) => shown.some(pane => pane.botId === botId && (pane.worker ?? null) === worker)
  const [folded, setFolded] = useState(() => new Set())
  const toggle = key => setFolded((before) => {
    const next = new Set(before)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    return next
  })
  const machine = tree?.machine?.name || t('This computer')
  const projects = tree?.projects ?? []
  const canOpenRow = herdr?.visible()
  const machineOpen = !folded.has(null)
  const treeRows = machineOpen ? projects.map((project) => {
    const label = project.global === true ? t('Global Bots') : project.name ?? project.folder
    const key = project.global === true ? 'global' : project.folder
    const title = project.global === true ? label : project.folder
    const open = !folded.has(key)
    return h('section', { key, className: 'cs-project' },
      sidebar ? h(TreeFold, { label, title, open, onClick: () => toggle(key) })
        : h('div', { className: 'cs-project-name', title }, label),
      open ? project.bots.map(bot => h('div', { key: bot.id, className: 'cs-bot' },
        h(TreeRow, {
          label: bot.name,
          status: bot.status,
          current: isCurrent(bot.id),
          note: sidebar ? bot.agent ?? (bot.main ? t('lead') : null) : bot.main ? t('lead') : null,
          onClick: options => onSelect({ botId: bot.id, worker: null }, options),
          action: canOpenRow ? herdrAction(herdr, bot.id) : null,
        }),
        bot.workers.map(worker => h(TreeRow, {
          key: worker.terminal,
          label: worker.role ?? worker.agent ?? worker.terminal,
          status: worker.status,
          depth: 1,
          current: isCurrent(bot.id, worker.terminal),
          title: [worker.role, worker.branch?.replace(/^refs\/heads\//, '')].filter(Boolean).join(' · '),
          onClick: options => onSelect({ botId: bot.id, worker: worker.terminal }, options),
          action: canOpenRow ? herdrAction(herdr, bot.id) : null,
        })))) : null)
  }) : null
  return h('nav', { className: sidebar ? 'lb-rows' : 'cs-tree', 'aria-label': t('Code team') },
    herdr?.notices,
    sidebar && tree?.machine ? h('div', { className: 'cs-machine-line' }, h(TreeFold, { label: machine, open: machineOpen, onClick: () => toggle(null) }), newControl) : null,
    sidebar ? newStatus : null,
    error || (sidebar && tree?.reason === 'no-core') ? h('p', { className: 'cs-empty' }, t('The Code side could not read this computer’s team.')) : null,
    !error && projects.length === 0 && !loading && (!sidebar || tree?.reason !== 'no-core') ? h('p', { className: 'cs-empty' }, t('No project has a Bot on this computer yet.')) : null,
    loading && !tree ? h('p', { className: 'cs-empty' }, t('Reading this computer’s team…')) : null,
    treeRows)
}

/** The chosen terminals, shared by the seat face and the bar's main Code panel. */
export function CodeTerminal({ tree, selected, beside = [], refused, loading, code }) {
  const [hub] = useState(createPaneHub)
  const panes = []
  for (const pane of [selected, ...beside].slice(0, MAX_PANES)) {
    const details = paneDetails(pane, tree)
    if (details) panes.push({ ...pane, ...details, key: `${pane.botId}:${pane.worker ?? 'seat'}:${details.terminal}` })
  }
  useEffect(() => { hub.setPanes(panes) })
  useEffect(() => () => hub.setPanes([]), [hub])
  if (panes.length === 0) return h('div', { className: 'cs-empty cs-empty-view' },
    loading ? t('Reading this computer’s team…') : t('No terminal for this Bot yet'))

  const refusal = refused && (onMac()
    ? t('Four terminals are shown: {names}. ⌘-click one of them to close it, then add another.', { names: refused.join(', ') })
    : t('Four terminals are shown: {names}. Ctrl-click one of them to close it, then add another.', { names: refused.join(', ') }))
  return h('div', { className: 'cs-panes', 'data-count': panes.length }, panes.map(({ botId, worker, key, title, terminal }, index) => {
    const faces = worker == null && code?.seatForPane?.(botId, terminal)
      ? h(code.FaceSwitch, { face: 'terminal', onFace: () => code.openSeatFace(botId, terminal) }) : null
    return h(TerminalPane, { key, paneKey: key, hub, botId, worker, title, faces, refusal: index === 0 ? refusal : null })
  }))
}

/** The seat's Terminal face: keep its own tree next to its terminal. */
export function CodeBody({ code }) {
  const current = useSyncExternalStore(code.subscribe, code.snapshot, code.snapshot)
  const { tree, loading, error, selected, beside, refused } = current
  const { loadTree, selectPane, herdr, newControl = null, newStatus = null } = code
  useEffect(() => {
    if (!tree && !loading && !error) void loadTree()
  }, [loadTree, tree, loading, error])
  const realProjects = (tree?.projects ?? []).filter(project => project.global !== true)
  const projectCount = realProjects.length === 1 ? t('1 project') : t('{n} projects', { n: realProjects.length })
  return h('div', { className: 'cs-host' },
    h('div', { className: 'cs-top' },
      h('span', { className: 'cs-machine' }, tree?.machine?.name ?? t('This computer')),
      h('span', { className: 'cs-count' }, projectCount),
      newStatus,
      tree?.machine ? newControl : null),
    h('div', { className: 'cs-body' },
      h(CodeTree, { current, onSelect: selectPane, herdr }),
      h('section', { className: 'cs-view' }, h(CodeTerminal, { tree, selected, beside, refused, loading }))))
}

// The pane's sheet: the bar's own sizes and type (left-bar-css.js tokens), so the tree reads
// beside the Team rows rather than under them. The pane's ground is the theme's card; xterm
// paints its own cell area over it, and a painted theme background keeps its gap from going black.
export const CODE_SIDE_CSS = `
.cs-host{display:flex;flex:1;flex-direction:column;min-height:0;height:100%;color:var(--bt-ink);font:var(--bt-weight-label,500) 14px/1.3 var(--bt-font)}
[data-conversation-scroll]:has(.cs-host){overflow:hidden}
[data-conversation-scroll]>[data-slot='conversation.session']{display:flex;flex:1 1 auto;min-height:0}
[data-conversation-scroll]:has(.cs-host)>[data-slot='conversation.session']{flex:1 1 100%}
[data-conversation-scroll]:has(.cs-host)>[data-slot='conversation.session']~*{display:none}
.cs-top{display:flex;align-items:center;gap:10px;padding:6px 12px;border-bottom:1px solid var(--lb-line,var(--bt-line));background:var(--bt-main);flex:none}
.cs-machine{font:var(--bt-weight-title,600) 13px/1.3 var(--bt-head-font,var(--bt-font))}
.cs-count{color:var(--lb-muted,color-mix(in srgb,var(--bt-ink) 72%,transparent));font:400 12.5px/1.3 var(--bt-font)}
.cs-btn{margin-left:auto;height:26px;padding:0 12px;border:1px solid var(--lb-line,var(--bt-line));border-radius:999px;background:none;color:var(--bt-ink);font:var(--bt-weight-label,500) 13px/1 var(--bt-head-font,var(--bt-font));cursor:pointer}
.cs-btn:disabled{opacity:.55;cursor:default}
.cs-machine-line{display:flex;align-items:center;gap:6px}
.cs-machine-line>.lb-row{flex:1;min-width:0}
.cs-start-menu button:disabled{color:var(--bt-ink-3);cursor:default;background:none}
.cs-start-menu .bt-folder-path[data-wrap]{white-space:normal}
.cs-body{display:flex;flex:1;min-height:0}
.cs-tree{width:var(--lb-list-w,264px);min-width:184px;max-width:42%;overflow:auto;padding:8px;border-right:1px solid var(--lb-line,var(--bt-line));background:var(--bt-card);flex:none}
.cs-project{margin:0 0 10px}
.cs-project-name{padding:6px 10px 5px;color:var(--lb-muted,color-mix(in srgb,var(--bt-ink) 72%,transparent));font:var(--bt-weight-title,600) 10.5px/1.3 var(--bt-head-font,var(--bt-font));letter-spacing:.16em;text-transform:uppercase;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cs-bot{display:block}
.cs-bot>div:has(>.cs-btn){display:flex;align-items:center}
.cs-bot .cs-btn{flex:none}
.cs-bot .cs-btn:focus-visible{outline:3px solid var(--st-ring,var(--bt-accent));outline-offset:-3px}
.lb-rows .cs-row:has(+.cs-btn) .cs-mark-word{display:none}
.cs-row:has(+.cs-btn) .cs-mark{min-width:0}
.cs-row:has(+.cs-btn) .cs-mark::before{flex:none}
.cs-tree>.bt-code-notes[data-code-row],.lb-rows>.bt-code-notes[data-code-row]{position:sticky;top:0;width:auto;max-width:none}
.cs-row{display:flex;align-items:center;gap:var(--lb-art-gap,10px);width:100%;min-width:0;height:var(--lb-row-h,34px);padding:0 10px 0 8px;margin:0;border:0;border-radius:var(--lb-row-r,8px);background:none;color:var(--bt-ink);font:var(--bt-weight-label,500) 15px/1.3 var(--bt-head-font,var(--bt-font));letter-spacing:-.005em;text-align:left;cursor:pointer}
.cs-row[data-depth='1']{height:var(--lb-channel-h,26px);padding-left:calc(8px + var(--lb-art,28px) + var(--lb-art-gap,10px));color:var(--lb-muted,color-mix(in srgb,var(--bt-ink) 72%,transparent));font:400 13.5px/1.3 var(--bt-font);letter-spacing:0}
.cs-row:hover{background:var(--bt-hover)}
.cs-row[aria-current='true']{background:var(--lb-open,var(--bt-active))}
.cs-row:focus-visible{outline:3px solid var(--st-ring,var(--bt-accent));outline-offset:-3px}
.cs-row-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-row-note{color:var(--lb-muted,color-mix(in srgb,var(--bt-ink) 72%,transparent));font:400 11.5px/1.3 var(--bt-font);max-width:92px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-mark{display:inline-flex;align-items:center;gap:6px;font:400 12px/1 var(--bt-font);color:var(--lb-muted,color-mix(in srgb,var(--bt-ink) 72%,transparent));white-space:nowrap;text-transform:lowercase}
.cs-mark::before{content:'';width:var(--lb-mark,12px);height:var(--lb-mark,12px);border-radius:999px;background:currentColor}
.cs-mark-working::before{background:var(--st-ok,var(--bt-accent))}
.cs-mark-needs-you{color:var(--lb-needs-ink,var(--st-warn,var(--bt-ink)))}
.cs-mark-needs-you::before{background:var(--st-warn,var(--bt-accent))}
.cs-mark-not-running{color:var(--lb-muted,color-mix(in srgb,var(--bt-ink) 62%,transparent))}
.cs-mark-not-running::before{background:transparent;box-shadow:inset 0 0 0 1px currentColor}
.cs-mark-word{overflow:hidden;text-overflow:ellipsis}
.cs-view{display:flex;flex:1;min-width:0;flex-direction:column;background:var(--bt-card)}
.cs-panes{display:grid;flex:1;min-height:0;min-width:0;grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr)}
.cs-panes:not([data-count='1']){grid-template-columns:repeat(2,minmax(0,1fr))}
.cs-panes[data-count='3'],.cs-panes[data-count='4']{grid-template-rows:repeat(2,minmax(0,1fr))}
.cs-pane{display:flex;flex:1;flex-direction:column;min-height:0}
.cs-pane-head{display:flex;align-items:center;gap:10px;padding:6px 12px;border-bottom:1px solid var(--lb-line,var(--bt-line));flex:none}
.cs-pane-title{font:var(--bt-weight-title,600) 13.5px/1.3 var(--bt-head-font,var(--bt-font));min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-paste-note{color:var(--lb-needs-ink,var(--st-warn,var(--bt-ink)));font:400 12px/1.3 var(--bt-font);white-space:nowrap}
.cs-paste-note[data-wrap]{white-space:normal}
.cs-pane-note{margin-left:auto;color:var(--lb-muted,color-mix(in srgb,var(--bt-ink) 72%,transparent));font:400 12.5px/1.3 var(--bt-font);white-space:nowrap}
.cs-screen{flex:1;min-height:0;padding:6px 8px 0;background:var(--bt-card);contain:strict;cursor:text}
.cs-screen[data-code-mode='typing']{cursor:text}
.cs-screen[data-code-mode='view']{cursor:pointer}
.cs-screen .xterm{height:100%}
.cs-screen .xterm-viewport{background:transparent!important}
.cs-empty{margin:0;padding:14px 12px;color:var(--lb-muted,color-mix(in srgb,var(--bt-ink) 68%,transparent));font:400 13px/1.45 var(--bt-font)}
.cs-empty-view{display:flex;align-items:center;justify-content:center;flex:1;padding:24px;text-align:center}
@media (max-width:700px){
  .cs-body{flex-direction:column}
  .cs-tree{width:auto;max-width:none;max-height:38%;min-width:0;border-right:0;border-bottom:1px solid var(--lb-line,var(--bt-line))}
  .cs-panes:not([data-count='1']){grid-template-columns:minmax(0,1fr);grid-template-rows:none;grid-auto-rows:minmax(120px,1fr);overflow-y:auto}
}
`

if (typeof document !== 'undefined') {
  installStyles(CODE_SIDE_CSS, 'code-side')
  installStyles(XTERM_CSS, 'xterm')
}
