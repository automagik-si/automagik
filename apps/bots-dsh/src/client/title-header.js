import { createElement as h } from 'react'

export function titleHeader({ key, title, count, back, action }) {
  return h('header', { ...(key === undefined ? {} : { key }), className: 'bt-app-section-head', 'data-title-head': '' },
    h('div', { className: 'bt-app-sub-head' },
      back,
      h('h1', null, title),
      count === undefined ? null : h('span', { className: 'bt-tag' }, String(count))),
    action)
}

export const TITLE_HEADER_CSS = `
.bt-app-section-head[data-title-head]{display:flex;flex:none;align-items:center;justify-content:space-between;gap:12px;min-height:0;
  margin:0;padding:18px calc(var(--bt-title-inset,0px) + var(--bt-title-end-extra,0px)) 18px var(--bt-title-inset,0px);
  background:none;border:0;box-shadow:none}
.bt-settings-scroll [data-title-head]{--bt-title-end-extra:36px}
[data-title-head]>.bt-app-sub-head{display:flex;align-items:center;min-width:0;margin:0;gap:10px}
[data-title-head]>.bt-app-sub-head>h1{margin:0;min-width:0;color:var(--bt-ink);text-align:start;
  font:var(--bt-weight-title,536) clamp(28px,3.4vw,40px)/1.12 var(--bt-head-font,var(--bt-font));letter-spacing:-.02em}
[data-title-head]>.bt-app-sub-head>.bt-tag{min-width:30px;min-height:30px;padding:4px 8px;border-radius:999px;box-sizing:border-box;
  display:grid;place-items:center;background:var(--st-paper,var(--bt-card));border:1px solid var(--st-line,var(--bt-line));
  color:var(--bt-ink);font:var(--bt-weight-strong,469) 16px/1.2 var(--bt-head-font,var(--bt-font))}
[data-title-head]>:not(.bt-app-sub-head){flex:none}
.bt-setcard-body [data-title-head]{display:none}
`
