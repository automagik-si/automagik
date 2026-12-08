import { createElement as h, useEffect, useRef } from 'react'
import { CloseIcon } from './icons.js'
import { t } from './i18n.js'
import { useEscape } from './overlay-hooks.js'

export function Sheet({ title, onClose, children }) {
  const ref = useRef(null)
  const closeBtn = useRef(null)
  const closed = useRef(false)
  const requestClose = () => {
    if (closed.current) return
    closed.current = true
    onClose()
  }
  useEscape(requestClose)
  useEffect(() => {
    const opener = typeof document !== 'undefined' ? document.activeElement : null
    const node = ref.current
    if (typeof node?.showModal === 'function' && !node.open) node.showModal()
    if (typeof document !== 'undefined' && node && (!document.activeElement || !node.contains?.(document.activeElement))) {
      closeBtn.current?.focus?.()
    }
    return () => {
      closed.current = true
      if (typeof node?.close === 'function' && node.open) node.close()
      if (opener && typeof opener.focus === 'function') opener.focus()
    }
  }, [])
  return h('dialog', { ref, className: 'bt-sheet', 'aria-label': title,
    onCancel: event => { event.preventDefault(); requestClose() }, onClose: requestClose },
    h('div', { className: 'bt-sheet-top' },
      h('span', { className: 'bt-sheet-title' }, title),
      h('button', { ref: closeBtn, type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close'), onClick: requestClose }, h(CloseIcon))),
    h('div', { className: 'bt-sheet-content' }, children))
}

export const SHEET_CSS = `
.bt-sx,.bt-sheet{--bt-sx-paper:var(--st-paper,var(--bt-card));--bt-sx-raised:var(--st-raised,var(--bt-sidebar));
  --bt-sx-sunk:var(--st-sunk,var(--bt-sidebar));--bt-sx-line:var(--st-line,var(--bt-line));--bt-sx-edge:var(--st-line-2,var(--bt-line-2));
  --bt-sx-muted:color-mix(in srgb,var(--bt-ink) 72%,transparent);
  --bt-sx-lilac:color-mix(in srgb,var(--st-lilac,var(--bt-active)) 72%,var(--bt-sx-paper));
  --bt-sx-cyan:color-mix(in srgb,var(--st-cyan,var(--bt-active)) 34%,var(--bt-sx-paper));
  --bt-sx-pink:color-mix(in srgb,var(--bt-user) 70%,var(--bt-sx-paper));--bt-sx-radius:28px}
body[data-ds-dark-theme] :is(.bt-sx,.bt-sheet){--bt-sx-cyan:color-mix(in srgb,var(--st-cyan,var(--bt-active)) 22%,var(--bt-sx-paper));
  --bt-sx-pink:color-mix(in srgb,var(--bt-user) 55%,var(--bt-sx-paper))}
.bt-sheet{color:var(--bt-ink);background:var(--bt-sx-paper);border:1px solid var(--bt-sx-edge);border-radius:var(--st-r-dialog,16px);
  box-shadow:var(--shadow-window,var(--st-lift,none));box-sizing:border-box;width:min(655px,calc(100% - 28px));max-height:calc(100dvh - 42px);padding:0;overflow:auto}
.bt-sheet[open]{animation:bt-sheet-rise .22s cubic-bezier(.2,.7,.3,1) both}
.bt-sheet::backdrop{background:rgba(0,0,0,.5);backdrop-filter:blur(3px);animation:bt-sheet-fade .22s ease-out both}
.bt-sheet-top{position:sticky;top:0;z-index:1;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 17px;background:var(--bt-sx-raised);border-bottom:1px solid var(--bt-sx-line)}
.bt-sheet-title{font:var(--bt-weight-strong,469) .74rem/1.3 var(--bt-head-font,var(--bt-font));letter-spacing:.12em;text-transform:uppercase;color:var(--bt-sx-muted)}
.bt-sheet-top .bt-icon-btn{width:36px;height:36px}
.bt-sheet-content{padding:clamp(16px,2.4vw,26px);display:grid;gap:15px;min-width:0;overflow-wrap:anywhere}
@keyframes bt-sheet-rise{from{opacity:.25;transform:translateY(14px) scale(.99)}to{opacity:1;transform:none}}
@keyframes bt-sheet-fade{from{opacity:0}}
body[data-bt-motion=quiet] .bt-sheet[open],body[data-bt-motion=quiet] .bt-sheet::backdrop{animation:none}
@media (prefers-reduced-motion:reduce){.bt-sheet[open],.bt-sheet::backdrop{animation:none}}
`
