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
      stage.style.setProperty('--key-y', `calc(26% + ${y * 12}px)`)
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

// The list card's contact shadow for the cell shown: [scale, opacity].
export const cardShadow = (row, frame) => (quiet() ? [1, 1]
  : row === 'jumping' ? [JUMP_SCALE[frame] ?? 1, JUMP_OPACITY[frame] ?? 1]
    : row === 'waving' ? [0.92, 0.72]
      : row === 'idle' ? [1 + Math.sin(frame * Math.PI / 3) * 0.015, 1] : [1, 1])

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
      '--shadow-scale': scale, '--shadow-opacity': opacity,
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
  --key-x:50%;--key-y:26%;--key-w:68%;--key-op:1;--stage-light:1;--stage-saturation:1;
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
.bt-pstage-back{inset:-4% -6% 4%;opacity:0;background:radial-gradient(circle,color-mix(in srgb,var(--bt-ink) 18%,transparent) 0%,
  color-mix(in srgb,var(--bt-accent) 7%,transparent) 42%,transparent 68%)}
body[data-ds-dark-theme] .bt-pstage-back,:is(.bt-pstage,.bt-cs-proof)[data-backdrop=dark] .bt-pstage-back{opacity:1}
body :is(.bt-pstage,.bt-cs-proof)[data-backdrop=light] .bt-pstage-back{opacity:0}
.bt-pstage-shadow{left:50%;height:16px;border-radius:50%;background:var(--st-cast,rgba(0,0,0,.26));
  filter:blur(6px);transform:translateX(-50%) scaleX(var(--shadow-scale));opacity:var(--shadow-opacity)}
.bt-pstage-pet>.bt-pet{transition:opacity 60ms ease,transform .22s cubic-bezier(.3,1.5,.5,1)}
.bt-pstage-pet[data-dip]>.bt-pet{opacity:.68;transform:scale(.97)}
.bt-pstage-tag{display:inline-flex;align-items:center;padding:5px 14px;border-radius:999px;border:1px solid var(--st-line,var(--bt-line));
  background:var(--st-tag,var(--bt-card));color:var(--bt-ink);font:var(--bt-weight-title,536) 14px/20px var(--bt-head-font,var(--bt-font));
  letter-spacing:-.01em;box-shadow:0 3px 12px -5px var(--st-cast,rgba(0,0,0,.25))}
html body .bt-soft.bt-pets-primary{height:38px;padding:0 18px;border-radius:12px;background:var(--bt-ink);color:var(--bt-main);border-color:transparent;
  font:var(--bt-weight-strong,600) 14px/20px var(--bt-head-font,var(--bt-font));box-shadow:0 2px 0 rgba(0,0,0,.18),0 10px 22px -12px var(--st-cast,rgba(0,0,0,.45))}
html body .bt-soft.bt-pets-primary:hover:not(:disabled){background:color-mix(in srgb,var(--bt-ink),var(--st-ring,var(--bt-accent)) 10%);
  color:var(--bt-main);border-color:transparent;transform:translateY(-1px)}

.bt-settings-scroll:has(>.bt-pets-list){gap:0;scrollbar-width:none}
.bt-settings-scroll:has(>.bt-pets-list)::-webkit-scrollbar{display:none}
.bt-settings-scroll:has(>.bt-pets-list){overflow-x:clip}
.bt-pets-list{container-type:inline-size;display:grid;gap:12px;
  --muted:rgba(60,48,73,.72);--stage-cyan:#d3eff4;--stage-lilac:#e4dcf5;--stage-pink:#f7d9ea;--ease-pet:cubic-bezier(.3,1.5,.5,1);
  --plist-inner-r:calc(var(--st-r-dialog,24px) - 1px);
  --floor:linear-gradient(180deg,transparent 61%,color-mix(in srgb,var(--st-paper,var(--bt-card)) 42%,transparent) 73%,color-mix(in srgb,var(--st-paper,var(--bt-card)) 68%,transparent) 100%);
  --stage-band:linear-gradient(90deg,color-mix(in srgb,var(--stage-cyan) 74%,transparent),color-mix(in srgb,var(--stage-lilac) 63%,transparent) 55%,color-mix(in srgb,var(--stage-pink) 74%,transparent))}
body[data-ds-dark-theme] .bt-pets-list{--muted:rgba(243,233,221,.72);--stage-cyan:#173840;--stage-lilac:#2a2440;--stage-pink:#3d2234;
  --floor:linear-gradient(180deg,transparent 61%,var(--st-spot,transparent) 73%,color-mix(in srgb,var(--st-sunk,var(--bt-main)) 38%,transparent) 100%)}

/* FL:73,83-85: the prototype's base, inside the list only, at the prototype's specificity */
:where(.bt-pets-list) *,:where(.bt-pets-list) *::before,:where(.bt-pets-list) *::after{box-sizing:border-box}
:where(.bt-pets-list) button{font:inherit;color:inherit;cursor:pointer}
.bt-pets-list :focus-visible{outline:3px solid var(--st-ring,var(--bt-accent));outline-offset:3px}

/* FL:166-180 */
.bt-plist-bar{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:8px 12px;min-height:38px}
.bt-plist-bar>h3{grid-column:1;grid-row:1;margin:0;font:var(--bt-weight-strong,600) 15px/22px var(--bt-head-font,var(--bt-font))}
.bt-plist-create{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px 12px}
.bt-plist-create:only-child{grid-column:1/-1}
/* FL:181-203 */
.bt-plist-control{display:inline-flex;justify-content:center;align-items:center;gap:5px;min-height:38px;width:fit-content;padding:0 14px;
  border:1px solid var(--st-line-2,var(--bt-line-2));border-radius:12px;background:var(--st-paper,var(--bt-card));
  font:var(--bt-weight-strong,600) 14px/20px var(--bt-head-font,var(--bt-font))}
.bt-plist-control:hover{border-color:var(--st-ring,var(--bt-accent))}
.bt-plist-primary{padding-inline:18px;border-color:transparent;color:var(--bt-main);background:var(--bt-ink);
  box-shadow:0 2px 0 rgba(0,0,0,.18),0 10px 22px -12px var(--st-cast,rgba(0,0,0,.26))}
.bt-plist-primary:hover{background:color-mix(in srgb,var(--bt-ink),var(--st-ring,var(--bt-accent)) 10%)}
.bt-plist-control:active{transform:translateY(1px)}
/* FL:204-224 */
.bt-plist-copy{margin:0;color:var(--muted);font-size:13px;line-height:19px;overflow-wrap:anywhere}
.bt-plist-strip{display:flex;align-items:center;flex-wrap:wrap;gap:10px 16px;padding:10px 12px 10px 15px;background:var(--st-raised,var(--bt-sidebar));
  border:1px solid var(--st-line,var(--bt-line));border-radius:var(--st-r-menu,14px)}
.bt-plist-strip .bt-plist-copy{flex:1 1 220px}
.bt-plist-strip.bt-plist-error{background:var(--st-paper,var(--bt-card));border-inline-start:3px solid var(--st-bad-strong,var(--bt-danger))}
.bt-plist-error .bt-plist-copy{color:var(--st-bad-strong,var(--bt-danger))}
.bt-plist-loading{margin-inline:2px}

/* FL:226-255 */
.bt-plist-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:18px 14px}
.bt-plist-tile{--sprite-size:156px;--stage-height:184px;--stage-position:50%;display:grid;grid-template-rows:var(--stage-height) minmax(min-content,1fr);
  min-width:0;min-height:282px;padding:0;position:relative;text-align:start;color:var(--bt-ink);border:1px solid var(--st-line,var(--bt-line));
  border-radius:var(--st-r-dialog,24px);background:var(--st-paper,var(--bt-card));box-shadow:0 4px 12px -8px var(--st-cast,rgba(0,0,0,.26))}
.bt-plist-grid>.bt-plist-tile:nth-child(4n+1){--stage-position:0%}
.bt-plist-grid>.bt-plist-tile:nth-child(4n+2){--stage-position:33.333%}
.bt-plist-grid>.bt-plist-tile:nth-child(4n+3){--stage-position:66.667%}
.bt-plist-grid>.bt-plist-tile:nth-child(4n+4){--stage-position:100%}
.bt-plist-card{cursor:pointer;transition:transform .22s var(--ease-pet),box-shadow .22s ease,border-color .16s ease}
/* FL:256-284 */
.bt-plist-window{position:relative;isolation:isolate;display:block;min-width:0;border-radius:var(--plist-inner-r) var(--plist-inner-r) 0 0;overflow:hidden;
  background:var(--floor),var(--stage-band),var(--st-stage,var(--bt-bubble));background-size:100% 100%,400% 100%,100% 100%;
  background-position:0 0,var(--stage-position) 0,0 0;box-shadow:inset 0 1px 0 var(--st-spot,transparent)}
.bt-plist-window::before{content:"";position:absolute;inset:0;
  background:radial-gradient(ellipse 68% 60% at var(--key-x,50%) var(--key-y,26%),var(--st-spot,transparent),transparent 72%);opacity:.85;transition:opacity .2s ease}
.bt-plist-window::after{content:"";position:absolute;inset:auto 0 0;height:8px;border-top:1px solid var(--st-spot,transparent);
  background:linear-gradient(180deg,var(--st-spot,transparent),transparent);pointer-events:none}
/* FL:285-323 */
.bt-plist-actor{position:absolute;inset:auto 0 12px;height:var(--sprite-size);display:grid;justify-items:center;align-items:end;isolation:isolate}
.bt-plist-glow{position:absolute;inset:0;
  background:radial-gradient(ellipse 60% 74% at 50% 54%,color-mix(in srgb,var(--bt-ink) 18%,transparent),color-mix(in srgb,var(--bt-accent) 7%,transparent) 42%,transparent 78%);opacity:0}
body[data-ds-dark-theme] .bt-plist-glow{opacity:1}
.bt-plist-shadow{width:calc(var(--sprite-size) * .68);height:13px;position:absolute;inset-block-end:2px;border-radius:50%;background:var(--st-cast,rgba(0,0,0,.26));
  filter:blur(5px);opacity:calc(var(--shadow-opacity,1) * var(--lift-opacity,1));transform:scaleX(calc(var(--shadow-scale,1) * var(--lift-scale,1)));
  transition:opacity 120ms ease,transform 120ms ease}
.bt-plist-actor .bt-pet-cell{display:block;position:relative;height:var(--sprite-size);aspect-ratio:192 / 208;background-repeat:no-repeat;
  transform-origin:50% 87%;transition:transform .22s var(--ease-pet)}
/* FL:324-342 */
.bt-plist-caption{display:block;min-width:0;padding:14px 15px 16px;border-top:1px solid var(--st-line,var(--bt-line));
  border-radius:0 0 var(--plist-inner-r) var(--plist-inner-r)}
.bt-plist-name,.bt-plist-desc{display:block;overflow-wrap:anywhere}
.bt-plist-name{color:var(--bt-ink);font:var(--bt-weight-title,536) 18px/23px var(--bt-head-font,var(--bt-font));letter-spacing:-.01em}
.bt-plist-desc{margin-top:5px;color:var(--muted);font:400 13.5px/19px var(--bt-font);white-space:pre-wrap}
/* FL:343-365 */
.bt-plist-card:focus-visible{--lift-opacity:.82;--lift-scale:.94;z-index:1;transform:translateY(-3px);box-shadow:var(--st-lift,none);border-color:var(--st-ring,var(--bt-accent))}
.bt-plist-card:focus-visible .bt-pet-cell{transform:translateY(-5px) scale(1.06)}
.bt-plist-card:focus-visible .bt-plist-window::before{opacity:1}
@media(hover:hover){
  .bt-plist-card:hover{--lift-opacity:.82;--lift-scale:.94;z-index:1;transform:translateY(-3px);box-shadow:var(--st-lift,none);border-color:var(--st-ring,var(--bt-accent))}
  .bt-plist-card:hover .bt-pet-cell{transform:translateY(-5px) scale(1.06)}
  .bt-plist-card:hover .bt-plist-window::before{opacity:1}
}
.bt-plist-card:is(:active,[data-key-press]){transform:translateY(1px);box-shadow:var(--st-hollow,none);transition-duration:80ms}
.bt-plist-card:is(:active,[data-key-press]) .bt-pet-cell{transform:scale(1.03,.96);transition-duration:80ms}
.bt-plist-card[data-arriving] .bt-plist-window::before{animation:bt-plist-arrival 1.2s ease-out both}
@keyframes bt-plist-arrival{0%{opacity:.85}30%{opacity:1;transform:scale(1.2)}100%{opacity:.85}}

/* FL:367-390 */
.bt-plist-painter-tile{border-style:dashed;border-color:var(--st-line-2,var(--bt-line-2))}
.bt-plist-painter-tile .bt-plist-caption{display:grid;align-content:center;justify-items:center}
.bt-plist-painter{position:absolute;inset:50% auto auto 50%;translate:-50% -50%;width:112px;height:88px;display:grid;place-items:center}
.bt-plist-painter img{animation:bt-plist-sway 2s ease-in-out infinite}
.bt-plist-painter i{position:absolute;width:11px;height:9px;border-radius:50%;box-shadow:var(--st-clay,none)}
.bt-plist-painter i:nth-child(1){inset:20px auto auto 8px;background:var(--st-cyan,var(--bt-accent))}
.bt-plist-painter i:nth-child(2){inset:auto 9px 15px auto;background:var(--st-lilac,var(--bt-bubble))}
.bt-plist-painter i:nth-child(3){inset:12px 13px auto auto;background:var(--bt-user)}
.bt-plist-painter i:nth-child(4){inset:auto auto 11px 16px;background:var(--st-paper,var(--bt-card))}
@keyframes bt-plist-sway{0%,100%{transform:rotate(-8deg) translateY(0)}50%{transform:rotate(8deg) translateY(-5px)}}

/* FL:392-408 */
.bt-plist-empty{grid-template-columns:minmax(0,205px) minmax(0,1fr);grid-template-rows:auto;min-height:158px}
.bt-plist-empty .bt-plist-window{border-radius:var(--plist-inner-r) 0 0 var(--plist-inner-r)}
.bt-plist-empty .bt-plist-caption{display:grid;align-content:center;border-top:0;border-inline-start:1px solid var(--st-line,var(--bt-line));
  border-radius:0 var(--plist-inner-r) var(--plist-inner-r) 0;padding:16px 20px;font:var(--bt-weight-strong,600) 15px/22px var(--bt-head-font,var(--bt-font))}
.bt-plist-ghost .bt-plist-window{background:var(--st-raised,var(--bt-sidebar));box-shadow:var(--st-hollow,none)}
.bt-plist-ghost .bt-plist-window::before,.bt-plist-ghost .bt-plist-window::after{content:none}

/* FL:421-458: three, two, one column; the container is .bt-pets-list */
@container (max-width:759px){
  .bt-plist-grid{grid-template-columns:repeat(3,minmax(0,1fr))}
  .bt-plist-grid>.bt-plist-tile:nth-child(n){--sprite-size:146px}
  .bt-plist-grid>.bt-plist-tile:nth-child(3n+1){--stage-position:0%}
  .bt-plist-grid>.bt-plist-tile:nth-child(3n+2){--stage-position:50%}
  .bt-plist-grid>.bt-plist-tile:nth-child(3n+3){--stage-position:100%}
}
@container (max-width:559px){
  .bt-plist-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
  .bt-plist-grid>.bt-plist-tile:nth-child(2n+1){--stage-position:0%}
  .bt-plist-grid>.bt-plist-tile:nth-child(2n+2){--stage-position:100%}
}
@container (max-width:399px){
  .bt-plist-grid{grid-template-columns:minmax(0,1fr);gap:10px}
  .bt-plist-tile{grid-template-columns:min(116px,34%) minmax(0,1fr);grid-template-rows:minmax(116px,auto);min-height:118px}
  .bt-plist-grid>.bt-plist-tile:nth-child(n){--sprite-size:clamp(56px,22cqi,88px)}
  .bt-plist-grid>.bt-plist-tile:nth-child(4n+1){--stage-position:0%}
  .bt-plist-grid>.bt-plist-tile:nth-child(4n+2){--stage-position:33.333%}
  .bt-plist-grid>.bt-plist-tile:nth-child(4n+3){--stage-position:66.667%}
  .bt-plist-grid>.bt-plist-tile:nth-child(4n+4){--stage-position:100%}
  .bt-plist-window{border-radius:var(--plist-inner-r) 0 0 var(--plist-inner-r)}
  .bt-plist-actor{inset-block-end:calc(50% - var(--sprite-size) * .46)}
  .bt-plist-caption{display:grid;align-content:center;padding:12px 15px;border-top:0;border-inline-start:1px solid var(--st-line,var(--bt-line));
    border-radius:0 var(--plist-inner-r) var(--plist-inner-r) 0}
  .bt-plist-empty{--sprite-size:88px}
  .bt-plist-name{font-size:17px;line-height:22px}
  .bt-plist-painter{width:min(106px,100%)}
}
/* FL:479-483, and the same for the app's Motion: Quiet (pet.js:98 treats both alike) */
@media(prefers-reduced-motion:reduce){
  .bt-pets-list *,.bt-pets-list *::before,.bt-pets-list *::after{animation:none!important;transition:none!important}
  .bt-plist-card,.bt-plist-card .bt-pet-cell,.bt-plist-control{transform:none!important}
  .bt-plist-card{--lift-opacity:1!important;--lift-scale:1!important}
}
body[data-bt-motion=quiet] .bt-pets-list *,body[data-bt-motion=quiet] .bt-pets-list *::before,body[data-bt-motion=quiet] .bt-pets-list *::after{animation:none!important;transition:none!important}
body[data-bt-motion=quiet] :is(.bt-plist-card,.bt-plist-card .bt-pet-cell,.bt-plist-control){transform:none!important}
body[data-bt-motion=quiet] .bt-plist-card{--lift-opacity:1!important;--lift-scale:1!important}
/* FL:484-487 */
@media(forced-colors:active){
  .bt-plist-card,.bt-plist-control,.bt-plist-strip{border-color:ButtonText}
  .bt-pets-list :focus-visible{outline-color:Highlight}
}

.bt-pet-hero{border:1px solid var(--st-line,var(--bt-line));border-radius:var(--st-r-dialog,22px);
  box-shadow:inset 0 2px 0 color-mix(in srgb,var(--st-paper,var(--bt-card)) 55%,transparent),
    inset 0 -4px 10px color-mix(in srgb,var(--st-cast,rgba(0,0,0,.2)) 35%,transparent),0 18px 34px -22px var(--st-cast,rgba(0,0,0,.45))}
body[data-ds-dark-theme] .bt-pet-hero{box-shadow:inset 0 1px 0 var(--st-spot,transparent),
  inset 0 -4px 12px rgba(0,0,0,.38),0 20px 36px -20px rgba(0,0,0,.7)}
.bt-pet-hero:focus-visible,.bt-pet-deck button:focus-visible{outline:3px solid var(--st-ring,var(--bt-accent));outline-offset:3px}

.bt-app-sub[data-pet-view] .bt-app-sub-head{flex-wrap:wrap;gap:10px;margin-left:0}
.bt-app-sub[data-pet-view] .bt-app-sub-head>.bt-icon-btn{width:34px;height:34px;border-radius:10px;
  border:1px solid var(--st-line,var(--bt-line));background:var(--st-paper,var(--bt-card));color:var(--bt-ink)}
.bt-app-sub[data-pet-view] .bt-app-sub-head h3{font:var(--bt-weight-title,536) 22px/28px var(--bt-head-font,var(--bt-font));letter-spacing:-.015em}
.bt-app-sub[data-pet-view] .bt-app-sub-head .bt-actions{margin-inline-start:auto}
html body .bt-app-sub[data-pet-view] .bt-app-sub-head .bt-soft:not(.bt-pets-primary){height:36px;padding:0 14px;border-radius:10px;
  background:var(--st-paper,var(--bt-card));font:var(--bt-weight-strong,600) 13px/20px var(--bt-head-font,var(--bt-font))}
html body .bt-app-sub[data-pet-view] .bt-app-sub-head .bt-soft:last-child:not(.bt-pets-primary){background:transparent;
  border-color:var(--st-line,var(--bt-line));color:var(--bt-ink-2)}
html body .bt-app-sub[data-pet-view] .bt-app-sub-head .bt-soft:last-child:not(.bt-pets-primary):hover:not(:disabled){color:var(--st-bad-strong,var(--bt-danger));
  border-color:color-mix(in srgb,var(--st-bad,var(--bt-danger)) 45%,transparent);background:color-mix(in srgb,var(--st-bad,var(--bt-danger)) 8%,transparent)}
.bt-app-sub form[data-pet-library]{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:12px;border-radius:12px;
  border:1px solid var(--st-line,var(--bt-line));background:var(--st-paper,var(--bt-card));box-shadow:var(--st-lift,none)}
.bt-app-sub form[data-pet-library]:has(>.bt-note){border-color:color-mix(in srgb,var(--st-bad,var(--bt-danger)) 48%,var(--st-line,var(--bt-line)));
  background:color-mix(in srgb,var(--st-bad,var(--bt-danger)) 7%,var(--st-paper,var(--bt-card)))}
.bt-pet-hero{height:318px;display:grid;place-items:center;cursor:ew-resize;touch-action:pan-y;user-select:none}
.bt-pet-hero-top{position:absolute;inset:14px 18px auto;z-index:1;display:flex;align-items:flex-start;justify-content:space-between;gap:8px;flex-wrap:wrap}
.bt-pet-hero-top .bt-pstage-tag{font-size:12px;line-height:16px;padding:4px 11px}
html body .bt-pet-hero-top .bt-seg{margin-inline-start:auto;padding:2px;border-radius:999px;
  border:1px solid var(--st-line,var(--bt-line));background:var(--st-tag,var(--bt-card))}
html body .bt-pet-hero-top .bt-seg button{flex:none;height:24px;padding:0 10px;white-space:nowrap;border-radius:999px;
  font:var(--bt-weight-strong,600) 11.5px/24px var(--bt-head-font,var(--bt-font))}
html body .bt-pet-hero-top .bt-seg>.bt-thumb{border-radius:999px}
.bt-pet-hero-top .bt-seg:not([data-glide]) button[aria-pressed=true]{border-radius:999px}
.bt-pet-hero:is([data-backdrop=light],[data-backdrop=dark]) .bt-pet-hero-top :is(.bt-pstage-tag,.bt-seg){background:var(--pet-proof-card);color:inherit}
.bt-pet-hero:is([data-backdrop=light],[data-backdrop=dark]) .bt-seg button{color:inherit}
.bt-pet-hero:is([data-backdrop=light],[data-backdrop=dark]) .bt-seg>.bt-thumb,
.bt-pet-hero:is([data-backdrop=light],[data-backdrop=dark]) .bt-seg:not([data-glide]) button[aria-pressed=true]{background:var(--pet-proof-selected)}
.bt-pet-dots{position:absolute;inset:auto 18px 16px;display:flex;justify-content:flex-start;gap:5px}
.bt-pet-dots i{width:6px;height:6px;border-radius:999px;background:var(--bt-ink-2);opacity:.55;transition:width .14s ease}
.bt-pet-dots i[data-current]{width:16px;background:var(--bt-accent);opacity:1}
.bt-pet-description{font-size:12.5px;line-height:18px;color:var(--bt-ink-2);margin:0}
.bt-pet-deck{display:flex;justify-content:center;flex-wrap:wrap;gap:8px}
.bt-pet-deck button{display:grid;justify-items:center;gap:5px;width:clamp(118px,calc((100% - 40px)/6),136px);padding:9px 6px 8px;
  border:1.5px solid var(--st-line,var(--bt-line));border-radius:16px;background:var(--st-paper,var(--bt-card));
  color:var(--bt-ink);font:var(--bt-weight-strong,600) 12px/16px var(--bt-head-font,var(--bt-font));cursor:pointer;
  transition:transform .16s ease,background-color .16s ease,border-color .16s ease,box-shadow .16s ease}
.bt-pet-deck button:hover{transform:translateY(-2px);border-color:var(--st-line-2,var(--bt-line-2));box-shadow:0 8px 18px -12px var(--st-cast,rgba(0,0,0,.3))}
.bt-pet-deck button[aria-pressed=true]{background:var(--bt-bubble);border-color:var(--bt-accent);
  box-shadow:inset 0 0 0 2px color-mix(in srgb,var(--bt-accent) 22%,transparent),var(--st-lift,0 0 transparent)}

body[data-bt-motion=quiet] :is(.bt-pstage,.bt-pstage-key,.bt-pstage-horizon,.bt-pstage-pet>.bt-pet,.bt-pet-dots i,.bt-pet-deck button),
html body[data-bt-motion=quiet] .bt-soft.bt-pets-primary{transition:none}
html body[data-bt-motion=quiet] .bt-soft.bt-pets-primary:hover:not(:disabled),
body[data-bt-motion=quiet] .bt-pet-deck button:hover{transform:none}
@media(prefers-reduced-motion:reduce){
  :is(.bt-pstage,.bt-pstage-key,.bt-pstage-horizon,.bt-pstage-pet>.bt-pet,.bt-pet-dots i,.bt-pet-deck button),
  html body .bt-soft.bt-pets-primary{transition:none}
  html body .bt-soft.bt-pets-primary:hover:not(:disabled),.bt-pet-deck button:hover{transform:none}
}
`
