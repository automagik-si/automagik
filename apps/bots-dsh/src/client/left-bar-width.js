// Seed the wide sidebar once. DSH owns drag persistence and restoration.
export const DSH_WIDTH = 280
export const BAR_WIDTH = 336
export const WIDTH_KEY = 'dsh.layout.widths'

const COLUMN = '[class*="_sidebarCol"]'
const FRAME = '[class*="_frame"]'
const HANDLE = '[class*="_handle"][data-side="sidebar"]'

/** The width a person chose, if one was kept and DSH would take it; else null. */
export function keptWidth(storage) {
  try {
    const value = JSON.parse(storage?.getItem(WIDTH_KEY) ?? 'null')?.sidebar
    return Number.isFinite(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

/**
 * How far to move the handle, in px, or 0. Only an open, wide column standing at DSH's own width
 * moves, and only before DSH has a saved preference.
 */
export function widthMove({ width, kept, drawer, collapsed, dragging }) {
  if (drawer || collapsed || dragging) return 0
  if (Math.round(width) !== DSH_WIDTH) return 0
  return kept == null ? BAR_WIDTH - DSH_WIDTH : 0
}

/** Watches the shell's frame and moves its sidebar handle as widthMove says. Returns the disposer. */
export function installBarWidth({ doc = globalThis.document, storage = globalThis.localStorage } = {}) {
  // Where the page cannot drive the handle (no pointer events, no frames, no observers: a test's
  // stand-in document), the column stays DSH's and nothing else is touched.
  const view = doc?.defaultView
  if (!doc?.body || ['PointerEvent', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame'].some(name => typeof view?.[name] !== 'function')) return () => {}
  let frame = 0
  let sized = null
  let watched = null
  // The width a press already started from: a handle whose release leaves the column there must
  // not be pressed again every frame. A fold and reopen, or a real drag, starts the drive fresh.
  let tried = null
  const parts = () => {
    const shell = doc.querySelector(FRAME)
    return { shell, column: shell?.querySelector(COLUMN), handle: shell?.querySelector(HANDLE) }
  }
  const apply = () => {
    frame = 0
    const { shell, column, handle } = parts()
    if (!shell || !column) return
    watch(shell, column)
    const width = column.getBoundingClientRect().width
    const collapsed = shell.hasAttribute('data-sidebar-collapsed')
    // A fold and reopen puts the column back at DSH's own width: the drive may try once more.
    if (collapsed) tried = null
    const move = widthMove({
      width,
      kept: keptWidth(storage),
      drawer: shell.hasAttribute('data-sidebar-drawer'),
      collapsed,
      dragging: shell.hasAttribute('data-dragging') || shell.hasAttribute('data-animating'),
    })
    if (move === 0 || !handle) return
    // One press per stay at this width: a handle that flips its state on press and release wakes
    // the bar again, and without this it would be pressed every frame.
    if (tried === Math.round(width)) return
    tried = Math.round(width)
    // DSH's handle (AppFrame.tsx DragHandle): a press, then a release `move` px away, sets the
    // column through the layout's own setSidebar, so the right column and the composer follow.
    const x = handle.getBoundingClientRect().left + 4
    const at = { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0 }
    handle.dispatchEvent(new view.PointerEvent('pointerdown', { ...at, buttons: 1, clientX: x }))
    handle.dispatchEvent(new view.PointerEvent('pointerup', { ...at, buttons: 0, clientX: x + move }))
  }
  const later = () => { frame ||= view.requestAnimationFrame(apply) }
  // Until the shell's frame is there, the page is watched for it; then only the frame's state
  // and the column's width are. The width settles after DSH's own fold and open animation.
  const arrival = new view.MutationObserver(later)
  arrival.observe(doc.body, { subtree: true, childList: true })
  const states = new view.MutationObserver(later)
  const watch = (shell, column) => {
    if (watched === column) return
    watched = column
    arrival.disconnect()
    states.disconnect()
    states.observe(shell, { attributes: true, attributeFilter: ['data-sidebar-collapsed', 'data-sidebar-drawer', 'data-dragging', 'data-animating'] })
    // A frame DSH draws again (another surface) is found again.
    arrival.observe(shell.parentNode ?? doc.body, { childList: true })
    sized?.disconnect()
    if (typeof view.ResizeObserver !== 'function') return
    sized = new view.ResizeObserver(later)
    sized.observe(column)
  }
  later()
  return () => {
    if (frame) view.cancelAnimationFrame(frame)
    arrival.disconnect()
    states.disconnect()
    sized?.disconnect()
  }
}
