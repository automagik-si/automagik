import { createElement as h, useEffect, useRef, useState } from 'react'
import { CELL, DIRECTIONS, LOOK_ROW, ROWS, SLEEP } from './pet-poses.js'

// -------------------------------------------------------------------------
// The pet player: every live Bot mark is a pet in the Codex format (codex-pets.net, and
// Codex's ~/.codex/pets): one atlas of 192x208 cells, eight to a row, a row per animation.
// v1 has the nine rows below; v2 adds two rows of eight, the sixteen directions the pet
// looks in (0 is up, clockwise in 22.5° steps), which follow the pointer here. A pet may add
// the DSH extension's sleep strip (six cells, its own image). Where the pet comes from
// (a pet the team installed, Genie's, or a team character baked into an atlas: pet-bake.js)
// does not matter here.

// The atlas's cells and rows live with the poses (pet-poses.js), which have no React.
export { CELL, DIRECTIONS, LOOK_ROW, ROWS, SLEEP }
export const rowsOf = version => (version === 2 ? 11 : 9)
// Rows that play once, then hand back to the state's own loop.
export const ONCE = Object.freeze(['waving', 'jumping'])

// The poses DSH and Automagik Herdr agree on (handoffs/bot-system-unification.md, "Agreed"),
// as data so both play the same animation for a Bot's state. `row` is the loop a state rests
// in; `once` plays first, once, then hands over to `row`. The row 'sleep' is no ROWS entry:
// it is the SLEEP strip, the pet's own image. An event has only `once`, and the player then
// goes back to the state's loop.
export const STATE_ROWS = Object.freeze({
  working: Object.freeze({ row: 'running' }),
  idle: Object.freeze({ row: 'idle' }),
  'needs-you': Object.freeze({ once: 'waving', row: 'waiting' }),
  done: Object.freeze({ row: 'review' }),
  failed: Object.freeze({ row: 'failed' }),
  asleep: Object.freeze({ row: 'sleep' }),
})
export const EVENT_ROWS = Object.freeze({
  merged: Object.freeze({ once: 'jumping' }),
})

// What the Bot is doing (mark.js STATES), as the adoption contract maps it (the pet
// toolkit's FORMAT.md): every kind of work runs, searching reviews, work handed on is a
// quiet idle, a question or an approval waits for the person, the settle after a run jumps
// once and a poke waves once. Beyond it: a turn that failed is `failed`, a reply ready to read
// is Codex's own `review`, and asleep is the sleep strip (else a slow idle).
const ROW_OF_STATE = Object.freeze({
  idle: 'idle',
  thinking: 'running',
  working: 'running',
  sending: 'running',
  orbit: 'running',
  searching: 'review',
  waiting: 'idle',
  alert: 'waiting',
  review: 'review',
  done: 'jumping',
  failed: 'failed',
  'not-installed': 'idle',
  poked: 'waving',
  sleeping: 'idle',
})
export const petRowOf = state => ROW_OF_STATE[state] ?? 'idle'

/** The look direction (0 up, clockwise, 16 steps) for a pointer at dx, dy from the pet. */
export const directionOf = (dx, dy) => Math.round(((Math.atan2(dx, -dy) * 180 / Math.PI + 360) % 360) / (360 / DIRECTIONS)) % DIRECTIONS

/** The cell to show: { row, frame } for an animation row and frame, or a look direction. */
export function cellOf(row, frame, direction) {
  if (direction !== undefined) return { row: LOOK_ROW + Math.floor(direction / CELL.columns), frame: direction % CELL.columns }
  const { row: index, ms } = ROWS[row] ?? ROWS.idle
  return { row: index, frame: frame % ms.length }
}

// The person's last input anywhere in the window, for pets that fall asleep when nobody is
// there. One listener for every mark.
const DROWSY_MS = 10 * 60_000
let lastInput = Date.now()
let drowsyListening = false
const sleepers = new Set()
function listenForInput() {
  if (drowsyListening || typeof window === 'undefined') return
  drowsyListening = true
  const wake = () => {
    const was = Date.now() - lastInput > DROWSY_MS
    lastInput = Date.now()
    if (was) for (const set of sleepers) set(false)
  }
  for (const type of ['pointermove', 'keydown', 'pointerdown', 'wheel']) window.addEventListener(type, wake, { passive: true, capture: true })
  setInterval(() => { if (Date.now() - lastInput > DROWSY_MS) for (const set of sleepers) set(true) }, 30_000).unref?.()
}
/** True while nobody has touched the window for ten minutes. */
export function useDrowsy(enabled = true) {
  const [drowsy, setDrowsy] = useState(false)
  useEffect(() => {
    if (!enabled) return undefined
    listenForInput()
    sleepers.add(setDrowsy)
    return () => { sleepers.delete(setDrowsy) }
  }, [enabled])
  return enabled && drowsy
}

export const quiet = () => typeof document !== 'undefined' && (document.body?.dataset?.btMotion === 'quiet' || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true)

function usePageVisible() {
  const [visible, setVisible] = useState(() => (typeof document === 'undefined' ? true : !document.hidden))
  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
    const update = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener?.('visibilitychange', update)
  }, [])
  return visible
}

function useInView(ref, active) {
  const [inView, setInView] = useState(true)
  useEffect(() => {
    const node = ref.current
    if (!active || !node || typeof IntersectionObserver !== 'function') {
      setInView(true)
      return undefined
    }
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1]
      if (entry) setInView(entry.isIntersecting)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [active])
  return inView
}

// The pointer's direction from the pet, while it moves and visible; nothing once hidden or at rest.
function useLook(ref, enabled) {
  const [direction, setDirection] = useState(undefined)
  useEffect(() => {
    if (!enabled) { setDirection(undefined); return undefined }
    let frame = 0
    let rest
    let point = null
    const place = () => {
      frame = 0
      const node = ref.current
      if (!node || !point || (typeof document !== 'undefined' && document.hidden)) return
      const box = node.getBoundingClientRect()
      const dx = point.x - box.left - box.width / 2
      const dy = point.y - box.top - box.height / 2
      setDirection(Math.hypot(dx, dy) < box.width * 0.6 ? undefined : directionOf(dx, dy))
    }
    const onMove = (event) => {
      if (typeof document !== 'undefined' && document.hidden) return
      point = { x: event.clientX, y: event.clientY }
      if (!frame) frame = requestAnimationFrame(place)
      clearTimeout(rest)
      rest = setTimeout(() => setDirection(undefined), 2400)
    }
    const onHide = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        cancelAnimationFrame(frame)
        frame = 0
        clearTimeout(rest)
        setDirection(undefined)
      }
    }
    window.addEventListener('pointermove', onMove, { passive: true })
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', onHide)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(rest)
      window.removeEventListener('pointermove', onMove)
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') document.removeEventListener('visibilitychange', onHide)
    }
  }, [enabled])
  return direction
}

/**
 * A pet drawn at `size` (its 192x208 cell fit to the height, centered), playing the row for
 * `state`. `live` animates it (a still one shows its row's first cell, as a transcript keeps
 * still); `gaze` turns it toward the pointer at rest, on a pet with look rows. `onOnce`
 * hears a row that plays once (a wave, a jump) end.
 * `row` pins one atlas row (ROWS) whatever the state: the Pets page plays each row the pet has.
 * `frame` lets a shared clock choose the cell; `onFrame(index, row)` reports the cell shown.
 * `fluid` leaves sizing to CSS and positions the atlas or sleep strip in percentages.
 * `look` pins one look direction at rest, and `delay` staggers the first tick of the row.
 */
export function PetSprite({
  pet, size, fluid = false, state = 'idle', row: pinned, live = false, gaze = false, onOnce, frame: controlledFrame, onFrame, look, delay = 0,
}) {
  const ref = useRef(null)
  const asleep = state === 'sleeping' && pet.sleep !== undefined
  // A Bot that cannot run does not fidget: its mark stays on the idle frame (mark.js's
  // `not-installed`), greyscaled by the stylesheet, rather than pretending to be alive.
  const off = state === 'not-installed'
  const row = pinned !== undefined && Object.hasOwn(ROWS, pinned) ? pinned : petRowOf(state)
  const [frame, setFrame] = useState(0)
  const visible = usePageVisible()
  const inView = useInView(ref, live && !off)
  const active = live && visible && inView
  const pointerLook = useLook(ref, active && gaze && look === undefined && pet.version === 2)
  const resting = row === 'idle' && !asleep && !off
  const direction = resting && pet.version === 2 ? look ?? pointerLook : undefined
  const onceRef = useRef(onOnce)
  const frameRef = useRef(onFrame)
  const firstTick = useRef(true)
  onceRef.current = onOnce
  frameRef.current = onFrame
  const controlled = controlledFrame !== undefined
  useEffect(() => {
    firstTick.current = true
    if (!controlled) setFrame(0)
  }, [row, asleep, controlled])
  useEffect(() => {
    if (controlled || !active || off || direction !== undefined) return undefined
    const { ms } = asleep ? SLEEP : ROWS[row]
    // Reduced motion shows one frame: a loop rests on its first cell. A row that plays once
    // holds its first cell for the row's length and then hands back, so the mark is not left
    // in a wave or a jump that never ends.
    if (quiet()) {
      if (asleep || !ONCE.includes(row)) return undefined
      const held = setTimeout(() => onceRef.current?.(row), ms.reduce((sum, each) => sum + each, 0))
      return () => clearTimeout(held)
    }
    const slow = state === 'sleeping' && !asleep ? 3 : 1
    const stagger = firstTick.current && frame === 0 ? delay : 0
    const timer = setTimeout(() => {
      firstTick.current = false
      const next = frame + 1
      if (next >= ms.length && ONCE.includes(row)) { onceRef.current?.(row); return }
      setFrame(next % ms.length)
    }, ms[frame % ms.length] * slow + stagger)
    return () => clearTimeout(timer)
  }, [active, off, row, asleep, frame, direction, state, controlled, delay])
  const shownFrame = controlledFrame ?? frame
  const cell = cellOf(row, shownFrame, direction)
  const index = asleep ? shownFrame % SLEEP.ms.length : cell.frame
  const shownRow = asleep ? 'sleep' : direction !== undefined ? 'look' : row
  useEffect(() => { frameRef.current?.(index, shownRow) }, [shownRow, cell.row, index])
  let style
  if (fluid) {
    style = asleep
      ? { backgroundImage: `url("${pet.sleep}")`, backgroundSize: `${SLEEP.ms.length * 100}% 100%`, backgroundPosition: `${index * 100 / (SLEEP.ms.length - 1)}% 0%` }
      : { backgroundImage: `url("${pet.sheet}")`, backgroundSize: `${CELL.columns * 100}% ${rowsOf(pet.version) * 100}%`, backgroundPosition: `${cell.frame * 100 / (CELL.columns - 1)}% ${cell.row * 100 / (rowsOf(pet.version) - 1)}%` }
  } else {
    const scale = size / CELL.height
    const width = CELL.width * scale
    const background = asleep
      ? { backgroundImage: `url("${pet.sleep}")`, backgroundSize: `${width * SLEEP.ms.length}px ${size}px`, backgroundPosition: `${-index * width}px 0` }
      : { backgroundImage: `url("${pet.sheet}")`, backgroundSize: `${width * CELL.columns}px ${size * rowsOf(pet.version)}px`, backgroundPosition: `${-cell.frame * width}px ${-cell.row * size}px` }
    style = { width, height: size, ...background }
  }
  return h('span', { ref, className: 'bt-pet', 'data-row': shownRow, style: fluid ? undefined : { width: size, height: size } },
    h('span', { className: 'bt-pet-cell', style }))
}

export const PET_CSS = `
.bt-pet{position:relative;display:inline-flex;justify-content:center;align-items:flex-end;overflow:visible;flex:none}
.bt-pet-cell{display:block;flex:none;background-repeat:no-repeat;image-rendering:auto}
`
