import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { FLOOR, CELL, ROWS, SLEEP } from './pet-poses.js'
import { quiet } from './pet.js'
import { STORAGE } from './storage.js'
import { allThemes } from './themes.js'

export function themeFor(id) {
  const themes = allThemes()
  try { id ??= JSON.parse(localStorage.getItem(STORAGE.prefs))?.theme } catch { /* A saved theme is optional. */ }
  return Object.hasOwn(themes, id) ? themes[id] : themes.deepseek
}

function resetKeyLight(event) {
  event.currentTarget.style.removeProperty('--key-x')
  event.currentTarget.style.removeProperty('--key-y')
}

export function PetStage({ mood, dim, backdrop, style, className, children, onPointerMove, ...props }) {
  const move = (event) => {
    if (!quiet()) {
      const stage = event.currentTarget
      const box = stage.getBoundingClientRect()
      const x = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) - 0.5
      const y = Math.min(1, Math.max(0, (event.clientY - box.top) / box.height)) - 0.5
      stage.style.setProperty('--key-x', `calc(50% + ${x * 12}px)`)
      stage.style.setProperty('--key-y', `calc(38% + ${y * 12}px)`)
    }
    onPointerMove?.(event)
  }
  return h('div', {
    ...props, className: ['bt-pstage', className].filter(Boolean).join(' '), style,
    'data-mood': mood, 'data-dim': dim, 'data-backdrop': backdrop, onPointerMove: move, onPointerLeave: resetKeyLight,
  }, h('i', { className: 'bt-pstage-key', 'aria-hidden': true }),
  h('i', { className: 'bt-pstage-horizon', 'aria-hidden': true }), children)
}

const JUMP_SCALE = [1, 0.84, 0.72, 0.88, 1.04]
const JUMP_OPACITY = [1, 0.80, 0.64, 0.85, 1]

export function StagePet({ row, frame = 0, size, dip, children }) {
  let scale = 1
  let opacity = 1
  if (!quiet()) {
    if (row === 'jumping') {
      scale = JUMP_SCALE[frame] ?? 1
      opacity = JUMP_OPACITY[frame] ?? 1
    } else if (row?.startsWith('running')) {
      scale = frame % 2 === 0 ? 0.96 : 1.03
      opacity = 0.92
    } else if (row === 'idle') {
      scale = 1 + Math.sin(frame / 6 * Math.PI * 2) * 0.015
    }
  }
  return h('span', { className: 'bt-pstage-pet', 'data-dip': dip || undefined },
    h('i', { className: 'bt-pstage-back', 'aria-hidden': true }),
    h('i', { className: 'bt-pstage-shadow', 'aria-hidden': true, style: {
      width: Math.min(144, Math.max(44, size * 0.72)),
      bottom: size * (CELL.height - FLOOR) / CELL.height - 8,
      '--shadow-scale': scale, opacity,
    } }), children)
}

export const poseTimes = row => (row === 'sleep' ? SLEEP : ROWS[row] ?? ROWS.idle).ms

export function usePoseClock(row, { running, once = false, onOnce }) {
  const [frame, setFrame] = useState(0)
  const [visible, setVisible] = useState(() => !document.hidden)
  const [, refreshMotion] = useState(0)
  const onceRef = useRef(onOnce)
  onceRef.current = onOnce
  useLayoutEffect(() => { setFrame(0) }, [row])
  useEffect(() => {
    const media = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')
    const visibility = () => setVisible(!document.hidden)
    const motion = () => refreshMotion(value => value + 1)
    document.addEventListener('visibilitychange', visibility)
    media?.addEventListener?.('change', motion)
    return () => {
      document.removeEventListener('visibilitychange', visibility)
      media?.removeEventListener?.('change', motion)
    }
  }, [])
  const paused = quiet()
  useEffect(() => {
    if (!row || !running || !visible || paused) return undefined
    const ms = poseTimes(row)
    const timer = setTimeout(() => {
      if (document.hidden || quiet()) return
      const next = frame + 1
      if (once && next >= ms.length) onceRef.current?.()
      else setFrame(next % ms.length)
    }, ms[frame % ms.length])
    return () => clearTimeout(timer)
  }, [row, frame, running, once, visible, paused])
  return [frame, setFrame]
}

export function useScrub(length, frame, setFrame, setScrubbing, onTap) {
  const drag = useRef(null)
  const wrap = index => ((index % length) + length) % length
  const stop = (event, tapped) => {
    const active = drag.current
    if (!active || active.pointer !== event.pointerId) return
    drag.current = null
    if (active.moved) setScrubbing(false)
    else if (tapped) onTap?.()
  }
  return {
    onPointerDown(event) {
      if (event.button !== 0 || drag.current || event.target.closest('button, input, textarea')) return
      drag.current = { pointer: event.pointerId, x: event.clientX, frame, moved: false }
      event.currentTarget.setPointerCapture?.(event.pointerId)
    },
    onPointerMove(event) {
      const active = drag.current
      if (!active || active.pointer !== event.pointerId) return
      const steps = Math.trunc((event.clientX - active.x) / 8)
      if (steps !== 0 && !active.moved) {
        active.moved = true
        setScrubbing(true)
      }
      if (active.moved) setFrame(wrap(active.frame + steps))
    },
    onPointerUp: event => stop(event, true),
    onPointerCancel: event => stop(event, false),
    onLostPointerCapture: event => stop(event, false),
    onKeyDown(event) {
      if (event.target !== event.currentTarget || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
      event.preventDefault()
      setFrame(wrap(frame + (event.key === 'ArrowLeft' ? -1 : 1)))
    },
  }
}

export const PET_STAGE_CSS = `
.bt-pstage{position:relative;isolation:isolate;overflow:hidden;background:var(--st-stage,var(--bt-bubble));
  --key-x:50%;--key-y:38%;--key-w:68%;--key-op:1;--stage-light:1;--stage-saturation:1;
  filter:brightness(var(--stage-light)) saturate(var(--stage-saturation));transition:filter .22s ease}
.bt-pstage-key,.bt-pstage-horizon{position:absolute;inset:0;z-index:-1;pointer-events:none;transition:opacity .22s ease}
.bt-pstage-key{opacity:var(--key-op);background:radial-gradient(ellipse var(--key-w) 60% at var(--key-x) var(--key-y),var(--st-spot,transparent) 0%,transparent 72%)}
.bt-pstage-horizon{background:linear-gradient(180deg,transparent 61%,color-mix(in srgb,var(--st-paper,var(--bt-card)) 42%,transparent) 73%,
  color-mix(in srgb,var(--st-paper,var(--bt-card)) 68%,transparent) 100%)}
body[data-ds-dark-theme] .bt-pstage-horizon{background:linear-gradient(180deg,transparent 61%,var(--st-spot,transparent) 73%,
  color-mix(in srgb,var(--st-sunk,var(--bt-main)) 38%,transparent) 100%)}
.bt-pstage[data-mood=sleep]{--stage-light:.88;--stage-saturation:.86;--key-w:42%}
body[data-ds-dark-theme] .bt-pstage[data-mood=sleep]{--stage-light:.80;--stage-saturation:.88}
.bt-pstage[data-mood=failed]{--stage-light:.94;--stage-saturation:.88;--key-op:.78}
.bt-pstage[data-dim="1"]{--stage-light:.95;--key-w:58%}
.bt-pstage[data-dim="2"]{--stage-light:.91;--key-w:50%}
.bt-pstage[data-dim="3"]{--stage-light:.87;--key-w:44%}
.bt-pstage[data-dim="4"]{--stage-light:.84;--key-w:38%}
.bt-pstage:is([data-backdrop=light],[data-backdrop=dark]) :is(.bt-pstage-horizon,.bt-pstage-key){opacity:.14}
.bt-pstage-pet{position:relative;isolation:isolate;display:inline-flex;justify-content:center;align-items:flex-end}
.bt-pstage-back,.bt-pstage-shadow{position:absolute;z-index:-1;pointer-events:none}
.bt-pstage-back{inset:-18%;opacity:0;background:radial-gradient(circle,color-mix(in srgb,var(--st-spot,transparent) 90%,transparent) 0%,
  color-mix(in srgb,var(--bt-accent) 10%,transparent) 42%,transparent 70%)}
body[data-ds-dark-theme] .bt-pstage-back,.bt-pstage[data-backdrop=dark] .bt-pstage-back{opacity:1}
body .bt-pstage[data-backdrop=light] .bt-pstage-back{opacity:0}
.bt-pstage-shadow{left:50%;height:16px;border-radius:50%;background:var(--st-cast,rgba(0,0,0,.26));
  filter:blur(6px);transform:translateX(-50%) scaleX(var(--shadow-scale))}
.bt-pstage-pet>.bt-pet{transition:opacity 60ms ease,transform .22s cubic-bezier(.3,1.5,.5,1)}
.bt-pstage-pet[data-dip]>.bt-pet{opacity:.68;transform:scale(.97)}
.bt-pstage-tag{padding:4px 12px;border-radius:999px;background:var(--st-tag,var(--bt-card));color:var(--bt-ink);
  font-family:var(--bt-head-font,var(--bt-font));font-weight:var(--bt-weight-strong,600)}
html body .bt-soft.bt-pets-primary{background:var(--bt-ink);color:var(--bt-main);border-color:transparent}
html body .bt-soft.bt-pets-primary:hover:not(:disabled){background:color-mix(in srgb,var(--bt-ink),var(--st-ring,var(--bt-accent)) 10%);color:var(--bt-main);border-color:transparent}

.bt-pshelf{display:flex;align-items:center;align-content:center;justify-content:center;flex-wrap:wrap;gap:16px;
  min-height:392px;padding:24px 12px;border-radius:var(--st-r-dialog,22px);
  box-shadow:inset 0 -6px 0 color-mix(in srgb,var(--st-paper,var(--bt-card)) 28%,transparent),inset 0 -1px 0 var(--st-cast,rgba(0,0,0,.26))}
.bt-pshelf>[data-pet-row]{display:flex;flex-direction:column;align-items:center;gap:6px;border:0;border-radius:12px;background:none;
  color:inherit;font:inherit;padding:8px;cursor:pointer;transition:transform .22s cubic-bezier(.3,1.5,.5,1)}
.bt-pshelf>[data-pet-row]:is(:hover,:focus-visible){transform:translateY(-4px)}
.bt-pshelf>[data-pet-row]:is(:hover,:focus-visible) .bt-pet{transform:scale(1.06);filter:drop-shadow(0 0 1.5px var(--bt-ink))}
.bt-pshelf>[data-pet-row]:focus-visible,.bt-pet-hero:focus-visible,.bt-pet-deck button:focus-visible{outline:3px solid var(--st-ring,var(--bt-accent));outline-offset:3px}
.bt-pshelf-painter{display:grid;justify-items:center;gap:6px;width:112px;color:var(--bt-ink-2)}
.bt-pshelf-painter>.bt-img-paint{position:relative;width:112px;height:112px}
.bt-pshelf-notes{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-top:10px}
.bt-pshelf-notes article{padding:12px;border:1px solid var(--st-line,var(--bt-line));border-radius:12px;
  background:var(--st-paper,var(--bt-card));color:var(--bt-ink);overflow-wrap:anywhere}
.bt-pshelf-notes p,.bt-pet-description{color:var(--bt-ink-2);margin:4px 0 0}
.bt-setcard .bt-pshelf-notes{grid-template-columns:1fr}
@media(max-width:640px){.bt-pshelf-notes{grid-template-columns:1fr}}

.bt-app-sub[data-pet-view] .bt-app-sub-head{flex-wrap:wrap}
.bt-app-sub[data-pet-view] .bt-app-sub-head .bt-actions{margin-inline-start:auto}
.bt-app-sub form[data-pet-library]{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:12px;border-radius:12px;
  border:1px solid var(--st-line,var(--bt-line));background:var(--st-paper,var(--bt-card))}
.bt-pet-hero{height:318px;border-radius:var(--st-r-dialog,22px);display:grid;place-items:center;cursor:ew-resize;touch-action:pan-y;user-select:none}
.bt-pet-hero-top{position:absolute;inset:12px 12px auto;z-index:1;display:flex;align-items:flex-start;justify-content:space-between;gap:8px;flex-wrap:wrap}
.bt-pet-hero-top .bt-seg{margin-inline-start:auto;border-radius:var(--st-r-seg,8px)}
.bt-pet-hero-top .bt-pstage-tag,.bt-pet-hero-top .bt-seg{background:var(--st-tag,var(--bt-card));color:var(--bt-ink)}
.bt-pet-hero:is([data-backdrop=light],[data-backdrop=dark]) .bt-pet-hero-top :is(.bt-pstage-tag,.bt-seg){background:var(--pet-proof-card);color:inherit}
.bt-pet-hero:is([data-backdrop=light],[data-backdrop=dark]) .bt-seg button{color:inherit}
.bt-pet-hero:is([data-backdrop=light],[data-backdrop=dark]) .bt-seg>.bt-thumb,
.bt-pet-hero:is([data-backdrop=light],[data-backdrop=dark]) .bt-seg:not([data-glide]) button[aria-pressed=true]{background:var(--pet-proof-selected)}
.bt-pet-dots{position:absolute;inset:auto 12px 14px;display:flex;justify-content:center;gap:5px}
.bt-pet-dots i{width:6px;height:6px;border-radius:999px;background:var(--bt-ink-2);opacity:.55;transition:width .14s ease}
.bt-pet-dots i[data-current]{width:16px;background:var(--bt-accent);opacity:1}
.bt-pet-deck{display:flex;justify-content:center;flex-wrap:wrap;gap:8px}
.bt-pet-deck button{display:grid;justify-items:center;gap:4px;width:142px;padding:6px;
  border:1px solid var(--st-line,var(--bt-line));border-radius:12px;background:var(--st-paper,var(--bt-card));
  color:var(--bt-ink);font:inherit;cursor:pointer}
.bt-pet-deck button[aria-pressed=true]{background:var(--bt-bubble);border-color:var(--bt-accent)}

body[data-bt-motion=quiet] :is(.bt-pstage,.bt-pstage-key,.bt-pstage-horizon,.bt-pstage-pet>.bt-pet,.bt-pet-dots i,.bt-pshelf>[data-pet-row]){transition:none}
body[data-bt-motion=quiet] .bt-pshelf>[data-pet-row]:is(:hover,:focus-visible),
body[data-bt-motion=quiet] .bt-pshelf>[data-pet-row]:is(:hover,:focus-visible) .bt-pet{transform:none}
@media(prefers-reduced-motion:reduce){
  :is(.bt-pstage,.bt-pstage-key,.bt-pstage-horizon,.bt-pstage-pet>.bt-pet,.bt-pet-dots i,.bt-pshelf>[data-pet-row]){transition:none}
  .bt-pshelf>[data-pet-row]:is(:hover,:focus-visible),.bt-pshelf>[data-pet-row]:is(:hover,:focus-visible) .bt-pet{transform:none}}
`
