import { CLAIM_ASSETS } from './gate-claim-assets.mjs'

// Only self-hosted pages serve fonts from the gate's asset routes.
const FONT_FACES = `
/* docs/brand/tokens/tokens.css, with local font URLs and automatic theme selection. */
@font-face{font-family:"Fredoka";font-style:normal;font-weight:300 700;font-display:swap;size-adjust:105%;src:url("/_gate/assets/fredoka-latin.woff2") format("woff2")}
@font-face{font-family:"DM Sans";font-style:normal;font-weight:100 1000;font-display:swap;src:url("/_gate/assets/dm-sans-latin.woff2") format("woff2")}`
const STYLES = `
:root{color-scheme:light;--bt-main:#f6eee2;--st-paper:#fffdf9;--st-raised:#fbf6ee;--st-sunk:#efe5d6;--bt-sidebar:#fbf6ee;--bt-card:#fffdf9;--bt-ink:#3c3049;--muted:rgba(60,48,73,.72);--bt-accent:#007087;--st-ring:#a73d83;--st-line:rgba(60,48,73,.13);--st-line-2:rgba(60,48,73,.24);--bt-hover:rgba(60,48,73,.06);--bt-active:rgba(60,48,73,.1);--st-cyan:#8fdcec;--st-cyan-ink:#1d4753;--st-lilac:#e6dcf6;--st-lilac-ink:#4b3a73;--bt-user:#f6d8ec;--bt-user-ink:#3c3049;--bt-bubble:#dcf0f3;--st-spot:rgba(255,253,249,.62);--st-tag:rgba(255,253,249,.92);--st-cast:rgba(91,59,34,.26);--glow:rgba(255,253,249,.55);--st-ok:#047960;--st-okdot:#04ae84;--st-bad:#90040a;--st-warn:#945e06;--st-warndot:#e39a1f;--st-work:#00859d;--bt-danger:#90040a;--bt-green:#047960;--plum:#2a2033;--plum-2:#3a2a45;--on-plum:#f6eee2;--on-plum-muted:#d9cde3;--code-bg:#17141c;--bg:var(--bt-main);--paper:var(--st-paper);--raised:var(--st-raised);--text:var(--bt-ink);--line:var(--st-line);--line-2:var(--st-line-2);--accent:var(--bt-accent);--ring:var(--st-ring);--st-lift:0 1px 0 rgba(91,59,34,.06),0 14px 32px -12px rgba(91,59,34,.32);--st-clay:inset 2px 2px 3px rgba(255,255,255,.6),inset -2px -3px 5px rgba(91,59,34,.16),0 2px 0 rgba(91,59,34,.15),0 10px 22px -8px rgba(111,81,53,.36);--st-hollow:inset 1px 2px 4px rgba(91,59,34,.12);--shadow-window:0 1px 0 rgba(91,59,34,.06),0 30px 70px -28px rgba(60,48,73,.45)}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bt-main:#1e1923;--st-paper:#2b2431;--st-raised:#262029;--st-sunk:#18141c;--bt-sidebar:#262029;--bt-card:#2b2431;--bt-ink:#f3e9dd;--muted:rgba(243,233,221,.72);--bt-accent:#7fd8ea;--st-ring:#f2a6dc;--st-line:rgba(243,233,221,.12);--st-line-2:rgba(243,233,221,.22);--bt-hover:rgba(255,240,225,.07);--bt-active:rgba(255,240,225,.12);--st-cyan:#5cbdd1;--st-cyan-ink:#0d262c;--st-lilac:#4a3d61;--st-lilac-ink:#f1e9ff;--bt-user:#5c3556;--bt-user-ink:#fdf0f8;--bt-bubble:#22414a;--st-spot:rgba(255,245,235,.1);--st-tag:rgba(255,245,235,.14);--st-cast:rgba(0,0,0,.45);--glow:rgba(255,245,235,.07);--st-ok:#91f1be;--st-okdot:#71e8a8;--st-bad:#e8695f;--st-warn:#f4cc7e;--st-warndot:#f4bb43;--st-work:#3faec2;--bt-danger:#e8695f;--bt-green:#91f1be;--plum:#2f2238;--plum-2:#432c4f;--on-plum:#f6eee2;--on-plum-muted:#d9cde3;--code-bg:#17141c;--bg:var(--bt-main);--paper:var(--st-paper);--raised:var(--st-raised);--text:var(--bt-ink);--line:var(--st-line);--line-2:var(--st-line-2);--accent:var(--bt-accent);--ring:var(--st-ring);--st-lift:0 1px 0 rgba(0,0,0,.3),0 14px 32px -12px rgba(0,0,0,.6);--st-clay:inset 2px 2px 3px rgba(255,255,255,.25),inset -2px -3px 5px rgba(0,0,0,.35),0 2px 0 rgba(0,0,0,.35),0 10px 22px -8px rgba(0,0,0,.6);--st-hollow:inset 1px 2px 4px rgba(0,0,0,.35);--shadow-window:0 1px 0 rgba(0,0,0,.4),0 30px 70px -24px rgba(0,0,0,.75)}}
:root{--max:1200px;--radius:28px;--st-r-stage:26px;--st-r-dialog:24px;--st-r-menu:14px;--st-r-seg:9px;--gutter:clamp(20px,4.4vw,56px);--font-head:Fredoka, "DM Sans", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;--font-body:"DM Sans", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;--font-mono:ui-monospace, SFMono-Regular, Menlo, monospace;--weight-title:536;--weight-strong:469;--weight-label:402;--heading-1-letter-spacing:-0.02em;--heading-2-letter-spacing:-0.016em;--heading-3-letter-spacing:-0.01em}
/* Stage wash and tints from docs/brand/components/bundle.css. */
:root {
  --st-stage: linear-gradient(170deg, rgb(211 239 244) 0%, rgb(228 220 245) 55%, rgb(247 217 234) 100%);
  --tile-lilac: color-mix(in srgb, var(--st-lilac) 72%, var(--st-paper));
  --tile-cyan: color-mix(in srgb, var(--st-cyan) 34%, var(--st-paper));
}
@media (prefers-color-scheme: dark) {
  :root {
    --st-stage: linear-gradient(170deg, rgb(23 56 64) 0%, rgb(42 36 64) 55%, rgb(61 34 52) 100%);
    --tile-cyan: color-mix(in srgb, var(--st-cyan) 22%, var(--st-paper));
  }
}

*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
:focus-visible { outline: 3px solid var(--st-ring); outline-offset: 3px; }

body {
  min-height: 100vh;
  min-height: 100dvh;
  margin: 0;
  display: grid;
  place-items: center;
  padding: clamp(18px, 5vh, 56px) clamp(16px, 4vw, 28px);
  isolation: isolate;
  background: var(--bt-main);
  color: var(--bt-ink);
  font: 400 1rem/1.55 var(--font-body);
}

body::before {
  content: "";
  position: fixed;
  z-index: -1;
  inset: 0;
  pointer-events: none;
  background: var(--st-stage);
  opacity: .72;
  mask-image: radial-gradient(ellipse min(720px, 104vw) min(670px, 92vh) at 50% 9%,
    var(--bt-ink) 4%, transparent 100%);
}

h1, h2, p, ul { margin: 0; }
h1, h2 { text-wrap: balance; }
p { text-wrap: pretty; }
button, a { -webkit-tap-highlight-color: var(--bt-hover); }

.card {
  width: 100%;
  max-width: 460px;
  min-width: 0;
  border: 1px solid var(--st-line);
  border-radius: var(--radius);
  background: var(--st-paper);
  box-shadow: var(--shadow-window);
  transition: max-width .24s ease;
}
.card:has(#settings:not([hidden]), #backup:not([hidden])) { max-width: 660px; }
.card-inner { padding: clamp(28px, 5vw, 40px) clamp(22px, 5vw, 40px) 30px; }

.card-header { text-align: center; }
.lockup {
  --mark: 34px;
  display: block;
  height: calc(var(--mark) * 264 / 222);
  width: auto;
  max-width: 100%;
  object-fit: contain;
  margin: 0 auto clamp(28px, 4vw, 36px);
}

.eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 999px;
  background: var(--st-lilac);
  color: var(--st-lilac-ink);
  font: var(--weight-title) .69rem/1.35 var(--font-head);
  letter-spacing: .11em;
  text-transform: uppercase;
}
.eyebrow .icon { width: 13px; height: 13px; }

h1 {
  margin-top: 12px;
  font: var(--weight-title) clamp(2.25rem, 5vw, 2.85rem)/1.04 var(--font-head);
  letter-spacing: -.02em;
}
.intro { max-width: 34ch; margin: 10px auto 0; color: var(--muted); }

.icon { width: 18px; height: 18px; flex: none; }
.button, .text-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 9px;
  min-height: 44px;
  border: 1px solid transparent;
  border-radius: var(--st-r-menu);
  color: var(--text);
  font: var(--weight-strong) .95rem/1.2 var(--font-head);
  text-decoration: none;
  cursor: pointer;
  transition: background-color .16s ease, border-color .16s ease,
    box-shadow .16s ease, transform .16s ease;
}
.button { padding: 9px 13px; }
.primary {
  min-height: 52px;
  padding: 13px 18px;
  background: var(--text);
  color: var(--bg);
  box-shadow: var(--st-clay);
}
.primary:enabled:hover {
  background: color-mix(in srgb, var(--text) 94%, var(--st-ring));
  transform: translateY(-1px);
}
.primary:enabled:active { box-shadow: var(--st-hollow); transform: translateY(1px); }
.button:disabled { cursor: wait; opacity: .72; }
.button[aria-busy="true"] .icon { display: none; }
.button[aria-busy="true"]::before {
  content: "";
  width: 16px;
  height: 16px;
  border: 2px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: spin .8s linear infinite;
}
@keyframes spin { to { transform: rotate(1turn); } }
.secondary { border-color: var(--st-line-2); background: var(--st-paper); }
.secondary:hover { background: var(--st-raised); border-color: var(--muted); }
.secondary:active { box-shadow: var(--st-hollow); }
.text-link { padding: 6px 10px; color: var(--bt-accent); }
.text-link .icon { width: 15px; height: 15px; }
.text-link:hover { background: var(--bt-hover); text-decoration: underline; text-underline-offset: .2em; }

.actions { display: grid; justify-items: stretch; gap: 7px; margin-top: 24px; }
.actions > .text-link { justify-self: center; }

.message:not(:empty) { margin-top: 20px; }
.status {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid color-mix(in srgb, var(--status-ink) 22%, var(--st-line));
  border-radius: var(--st-r-menu);
  background: color-mix(in srgb, var(--status-ink) 6%, var(--st-paper));
  font-size: .875rem;
}
.status[data-kind="error"] { --status-ink: var(--st-bad); }
.status[data-kind="success"] { --status-ink: var(--st-ok); }
.status > .icon { margin-top: 1px; color: color-mix(in srgb, var(--status-ink) 84%, var(--text)); }
.status-label {
  color: color-mix(in srgb, var(--status-ink) 84%, var(--text));
  font: var(--weight-strong) .95rem/1.3 var(--font-head);
}
.status p + p { margin-top: 2px; }

.nav-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 2px;
  padding: 8px clamp(8px, 2vw, 16px);
  border-top: 1px solid var(--st-line);
  border-radius: 0 0 calc(var(--radius) - 1px) calc(var(--radius) - 1px);
  background: var(--st-raised);
  color: var(--muted);
}
.nav-strip a {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  padding: 7px clamp(6px, 2vw, 12px);
  border-radius: 999px;
  color: inherit;
  font: var(--weight-label) .84rem/1.2 var(--font-head);
  text-decoration: none;
}
.nav-strip a:hover { color: var(--text); background: var(--bt-hover); }
.nav-strip .nav-current { color: var(--st-lilac-ink); background: var(--st-lilac); }
.nav-strip .nav-current:hover { color: var(--st-lilac-ink); background: var(--tile-lilac); }

.code-form { display: grid; gap: 16px; margin-top: 24px; }
.code-form label { display: block; margin-bottom: 6px; font: var(--weight-strong) .94rem/1.3 var(--font-head); }
.field { position: relative; }
.field input {
  width: 100%;
  min-height: 54px;
  padding: 10px 90px 10px 14px;
  border: 1px solid var(--st-line-2);
  border-radius: var(--st-r-menu);
  background: var(--st-sunk);
  color: var(--text);
  font: 400 1rem/1.3 var(--font-body);
  box-shadow: var(--st-hollow);
}
.field input::placeholder { color: var(--muted); opacity: 1; }
.visibility {
  position: absolute;
  inset: 5px 6px 5px auto;
  padding: 4px 8px;
  border-radius: var(--st-r-seg);
  background: transparent;
  color: var(--muted);
  font-size: .85rem;
  gap: 5px;
}
.visibility:hover { background: var(--bt-hover); color: var(--text); }
.visibility .icon { width: 16px; height: 16px; }

.backup {
  padding: clamp(12px, 3vw, 18px);
  border: 1px solid var(--st-line);
  border-radius: 18px;
  background: var(--st-raised);
}
.card-inner > .backup { margin-top: 24px; }
h2 { font: var(--weight-strong) 1.25rem/1.2 var(--font-head); letter-spacing: -.01em; }
.detail { margin-top: 5px; color: var(--muted); font-size: .89rem; }

.codes {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, calc(35ch + 12px)), 1fr));
  gap: 6px;
  margin: 14px 0 12px;
  padding: 0;
  list-style: none;
  font: 400 .75rem/1.5 var(--font-mono);
}
.codes li {
  display: grid;
  place-items: center;
  min-width: 0;
  padding: 8px 5px;
  border: 1px solid var(--st-line);
  border-radius: var(--st-r-seg);
  background: var(--st-sunk);
  text-align: center;
}
.codes code {
  font: inherit;
  overflow-wrap: anywhere;
  user-select: all;
}
.copy-row { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; }
.copy-feedback { color: var(--st-ok); font-size: .82rem; }
.copy-feedback[data-result="error"] { color: color-mix(in srgb, var(--st-bad) 84%, var(--text)); }
#backup-title { scroll-margin: 20px; }

.settings { display: grid; gap: 18px; margin-top: 24px; }
.settings-section { display: grid; gap: 12px; }
.section-heading {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 9px 14px;
}
.section-heading > div { flex: 1 1 240px; }
.section-heading .primary { min-height: 44px; padding: 9px 13px; }

.keys:empty { display: none; }
.keys {
  padding: 0;
  list-style: none;
  border: 1px solid var(--st-line);
  border-radius: var(--st-r-menu);
  background: var(--st-raised);
}
.key-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
}
.key-row + .key-row { border-top: 1px solid var(--st-line); }
.key-tile {
  display: grid;
  flex: none;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: 11px;
  background: var(--tile-lilac);
  color: var(--st-lilac-ink);
}
.key-row > div { min-width: 0; }
.key-name { font: var(--weight-strong) .92rem/1.35 var(--font-head); }
.key-name code { font: 400 .79rem/1.4 var(--font-mono); overflow-wrap: anywhere; }
.key-date { color: var(--muted); font-size: .8rem; }
.remove {
  flex: none;
  margin-left: auto;
  padding-inline: 9px;
  background: transparent;
  color: var(--muted);
  font-size: .85rem;
}
.remove:hover { background: var(--bt-hover); color: var(--text); }

.bordered { border-top: 1px solid var(--st-line); padding-top: 15px; }
.badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-top: 5px;
  padding: 3px 8px;
  border-radius: 999px;
  background: var(--tile-cyan);
  color: var(--bt-accent);
  font: var(--weight-label) .81rem/1.35 var(--font-head);
}
.badge .icon { width: 14px; height: 14px; }

.trust {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid var(--st-line);
  border-radius: var(--st-r-menu);
  background: var(--st-raised);
}
.trust > .icon { margin-top: 1px; color: var(--bt-accent); }
.trust h2 { font-size: .99rem; }
.trust p { color: var(--muted); font-size: .83rem; margin-top: 4px; }

.danger {
  border-color: color-mix(in srgb, var(--bt-danger) 35%, var(--st-line));
  background: var(--st-paper);
  color: color-mix(in srgb, var(--bt-danger) 88%, var(--text));
}
.danger:hover { background: color-mix(in srgb, var(--bt-danger) 8%, var(--st-paper)); }

.clipboard-fallback { position: fixed; inset: 0 auto auto 0; opacity: 0; }
@media (prefers-reduced-motion: reduce) {
  .card, .button, .text-link { transition: none; }
  .primary:enabled:hover, .primary:enabled:active { transform: none; }
  .button[aria-busy="true"]::before { animation: none; }
}
`

const ICONS = {
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
  key: '<path d="M15.5 3a5.5 5.5 0 0 0-5.08 7.6L3 18v3h3l2-2v-2h2l3.4-3.42A5.5 5.5 0 1 0 15.5 3Z"/><path d="M16.5 7.5h.01"/>',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  'eye-open': '<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z"/><circle cx="12" cy="12" r="2.5"/>',
  'eye-closed': '<path d="m3 3 18 18M10.6 6.1A11.7 11.7 0 0 1 12 6c6.5 0 10 6 10 6a16 16 0 0 1-3.1 3.4M6.2 7.8A16.8 16.8 0 0 0 2 12s3.5 6 10 6a11.6 11.6 0 0 0 4.2-.8"/>',
  error: '<circle cx="12" cy="12" r="9"/><path d="M12 8v4m0 4h.01"/>',
  success: '<circle cx="12" cy="12" r="9"/><path d="m8.5 12 2.3 2.4 4.7-4.8"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  add: '<path d="M12 5v14M5 12h14"/>',
  replace: '<path d="M20 9a8 8 0 1 0 .6 5M20 4v5h-5"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/>',
  logout: '<path d="M11 5H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h5m-1-7h10m-4-4 4 4-4 4"/>',
}
function icon(name, hidden = false) {
  return `<svg class="icon ${name}"${hidden ? ' hidden' : ''} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`
}

function requireNonce(nonce) {
  if (typeof nonce !== 'string' || !/^[\w-]+$/.test(nonce)) throw new TypeError('Invalid CSP nonce')
}

const OPEN_TITLE = 'Continue to Automagik'
const INK_LOCKUP = CLAIM_ASSETS.get('assets/automagik-lockup-ink-header.svg').body.toString('base64')
const CREAM_LOCKUP = CLAIM_ASSETS.get('assets/automagik-lockup-cream-header.svg').body.toString('base64')
const escapeAttribute = value => value.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`)

export function cloudOpenPage(actionPath, openId, nonce) {
  requireNonce(nonce)
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${OPEN_TITLE}</title>
  <link rel="icon" href="data:,">
  <style nonce="${nonce}">${STYLES}
    .open-actions .primary { width: 100%; border-radius: 999px; }
  </style>
</head>
<body>
  <main class="card" aria-labelledby="page-title">
    <div class="card-inner">
      <header class="card-header">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="data:image/svg+xml;base64,${CREAM_LOCKUP}">
          <img class="lockup" src="data:image/svg+xml;base64,${INK_LOCKUP}" alt="Automagik">
        </picture>
        <p class="eyebrow">${icon('lock')}Workspace access</p>
        <h1 id="page-title">${OPEN_TITLE}</h1>
        <p class="intro">Your workspace will open automatically.</p>
      </header>
      <div class="actions open-actions">
        <form method="post" action="${escapeAttribute(actionPath)}">
          <input type="hidden" name="open" value="${escapeAttribute(openId)}">
          <button class="button primary" type="submit">${OPEN_TITLE}</button>
        </form>
      </div>
    </div>
  </main>
  <script nonce="${nonce}">document.forms[0].requestSubmit()</script>
</body>
</html>`
}

const WORKSPACE_INTRO = 'One human, with passkeys on several devices.'
const PAGE_COPY = {
  claim: ['Initial setup', 'Claim this instance', 'Claim this instance with the code available only on its host.'],
  'sign-in': ['Workspace access', 'Sign in', WORKSPACE_INTRO],
  recovery: ['Account recovery', 'Recover access', 'Use a recovery code to register a new passkey.'],
  settings: ['Workspace access', 'Sign-in settings', WORKSPACE_INTRO],
}
function codeForm(id, label, buttonId, buttonLabel, mode) {
  return `<form id="${id}" class="code-form" method="post" autocomplete="off"${mode === id ? '' : ' hidden'}>
    <div>
      <label for="${id}-code">${label}</label>
      <div class="field">
        <input id="${id}-code" type="password" autocomplete="off" autocapitalize="off" spellcheck="false"
          placeholder="Paste your code" aria-describedby="message" required>
        <button class="button visibility" type="button" aria-controls="${id}-code">
          ${icon('eye-open')}${icon('eye-closed', true)}<span>Show</span>
        </button>
      </div>
    </div>
    <button id="${buttonId}" class="button primary" type="submit">${icon('key')}${buttonLabel}</button>
  </form>`
}
function statusTemplate(kind) {
  return `<template id="status-${kind}">
    <div class="status" data-kind="${kind}">
      ${icon(kind)}
      <div><p class="status-label"></p><p class="status-text"></p></div>
    </div>
  </template>`
}

export function claimPage(mode, nonce) {
  if (typeof mode !== 'string' || !Object.hasOwn(PAGE_COPY, mode)) throw new TypeError('Unknown gate page')
  requireNonce(nonce)
  const [eyebrow, title, intro] = PAGE_COPY[mode]
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · Automagik</title>
  <link rel="icon" type="image/svg+xml" href="/_gate/assets/favicon.svg">
  <style nonce="${nonce}">${FONT_FACES}${STYLES}</style>
</head>
<body>
  <main class="card" aria-labelledby="page-title">
    <div class="card-inner">
      <header class="card-header">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="/_gate/assets/automagik-lockup-cream-header.svg">
          <img class="lockup" src="/_gate/assets/automagik-lockup-ink-header.svg" alt="Automagik">
        </picture>
        <p class="eyebrow">${icon('lock')}${eyebrow}</p>
        <h1 id="page-title">${title}</h1>
        <p class="intro" id="intro">${intro}</p>
      </header>

      <div id="message" class="message" role="status" aria-atomic="true"></div>
      ${codeForm('claim', 'Claim code from the host', 'claim-button', 'Claim with a passkey', mode)}
      ${codeForm('recovery', 'One-time recovery code', 'recover-button', 'Recover and add a passkey', mode)}

      <section id="backup" class="backup" aria-labelledby="backup-title" hidden>
        <h2 id="backup-title" tabindex="-1">Save these recovery codes</h2>
        <p class="detail">Each works once. Store them somewhere safe; this list is shown only now.</p>
        <ul id="codes" class="codes" aria-label="Recovery codes" role="list"></ul>
        <div class="copy-row">
          <button id="copy-codes" class="button secondary" type="button">${icon('copy')}Copy all codes</button>
          <span id="copy-feedback" class="copy-feedback" role="status"></span>
        </div>
      </section>

      <section id="signin" class="actions"${mode === 'sign-in' ? '' : ' hidden'}>
        <button id="signin-button" class="button primary" type="button">${icon('key')}Sign in with a passkey</button>
        <a class="text-link" href="/_gate/recovery">Use a recovery code${icon('arrow')}</a>
      </section>

      <div id="settings" class="settings"${mode === 'settings' ? '' : ' hidden'}>
        <section class="settings-section" aria-labelledby="keys-title">
          <div class="section-heading">
            <div>
              <h2 id="keys-title">Your passkeys</h2>
              <p class="detail">Add a second passkey now so another device can sign you in.</p>
            </div>
            <button id="add-button" class="button primary" type="button">${icon('add')}Add a second passkey</button>
          </div>
          <ul id="keys" class="keys" aria-label="Registered passkeys" role="list"></ul>
        </section>

        <section class="settings-section bordered" aria-labelledby="recovery-title">
          <div class="section-heading">
            <div>
              <h2 id="recovery-title">Recovery codes</h2>
              <span class="badge" hidden>${icon('success')}<span id="codes-remaining"></span></span>
            </div>
            <button id="codes-button" class="button secondary" type="button">${icon('replace')}Replace recovery codes</button>
          </div>
        </section>

        <section id="trust" class="trust" aria-labelledby="trust-title">
          ${icon('info')}
          <div>
            <h2 id="trust-title">Trust boundaries</h2>
            <p id="local-trust-notice"></p>
            <p id="bot-trust-notice"></p>
          </div>
        </section>

        <section class="section-heading bordered" aria-labelledby="sessions-title">
          <h2 id="sessions-title">Sessions</h2>
          <button id="logout-button" class="button danger" type="button">${icon('logout')}Sign out everywhere</button>
        </section>
      </div>
    </div>

    <nav class="nav-strip" aria-label="Workspace navigation">
      <a href="/">Open workspace</a>
      <span aria-hidden="true">·</span>
      <a href="/_gate/sign-in"${mode === 'settings' ? '' : ' class="nav-current"'}${mode === 'sign-in' ? ' aria-current="page"' : ''}>Sign in</a>
      <span aria-hidden="true">·</span>
      <a href="/_gate/settings"${mode === 'settings' ? ' class="nav-current" aria-current="page"' : ''}>Sign-in settings</a>
    </nav>
  </main>

  ${statusTemplate('error')}
  ${statusTemplate('success')}
  <template id="passkey-row">
    <li class="key-row">
      <span class="key-tile">${icon('key')}</span>
      <div>
        <p class="key-name">Passkey <code></code></p>
        <p class="key-date" hidden>Registered <time></time></p>
      </div>
      <button class="button remove" type="button">Remove</button>
    </li>
  </template>

  <script nonce="${nonce}">
const mode = ${JSON.stringify(mode)};
${SCRIPT}</script>
</body>
</html>`
}

const SCRIPT = String.raw`
const $ = id => document.getElementById(id);
const from64 = s => Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
const to64 = b => b ? btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '') : null;

async function api(path, data) {
  const r = await fetch('/_gate/' + path, {
    method: data ? 'POST' : 'GET',
    headers: data ? { 'content-type': 'application/json' } : {},
    body: data ? JSON.stringify(data) : undefined,
  });
  const v = await r.json();
  if (!r.ok) throw Error(v.error || 'Request refused');
  return v;
}

function options(o) {
  o.challenge = from64(o.challenge);
  if (o.user) o.user.id = from64(o.user.id);
  for (const list of [o.allowCredentials, o.excludeCredentials]) {
    if (list) for (const c of list) c.id = from64(c.id);
  }
  return o;
}

function response(c) {
  const r = c.response;
  const out = {
    id: c.id, rawId: to64(c.rawId), type: c.type, clientExtensionResults: c.getClientExtensionResults(),
    response: { clientDataJSON: to64(r.clientDataJSON) },
  };
  if (r.attestationObject) {
    out.response.attestationObject = to64(r.attestationObject);
    out.response.transports = r.getTransports?.() || [];
  } else {
    out.response.authenticatorData = to64(r.authenticatorData);
    out.response.signature = to64(r.signature);
    out.response.userHandle = to64(r.userHandle);
  }
  return out;
}

function requirePasskeys() {
  if (!window.PublicKeyCredential) throw Error('This browser requires localhost or HTTPS for passkeys.');
}

async function register(kind, code) {
  requirePasskeys();
  const p = await api(kind + '/options', code ? { code } : {});
  const c = await navigator.credentials.create({ publicKey: options(p.options) });
  return api(kind + '/verify', { id: p.id, credential: response(c), ...(code ? { code } : {}) });
}

function showMessage(kind, label, text) {
  if (!kind) {
    $('message').replaceChildren();
    return;
  }
  const banner = $('status-' + kind).content.cloneNode(true);
  banner.querySelector('.status-label').textContent = label;
  banner.querySelector('.status-text').textContent = text;
  $('message').replaceChildren(banner);
}

let busy = false;
async function run(button, errorLabel, work) {
  if (busy) return;
  busy = true;
  if (button) {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
  }
  try {
    showMessage();
    await work();
  } catch (e) {
    showMessage('error', errorLabel, e.message || 'Passkey operation failed');
  } finally {
    if (button) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
    busy = false;
  }
}

function backup(result) {
  if (result.recoveryCodes) {
    const rows = result.recoveryCodes.map(value => {
      const row = document.createElement('li');
      const code = document.createElement('code');
      code.textContent = value;
      row.append(code);
      return row;
    });
    $('codes').replaceChildren(...rows);
    $('copy-feedback').textContent = '';
    $('backup').hidden = false;
  }
  if (result.signInAgain) {
    $('settings').hidden = true;
    $('signin').hidden = false;
    showMessage('success', 'Signed out', 'All previous sessions ended. Sign in again with your passkey.');
  }
  if (result.recoveryCodes) $('backup-title').focus();
  else if (result.signInAgain) $('signin-button').focus();
}

const dateFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
async function keys() {
  const info = await api('passkeys');
  $('keys').replaceChildren(...info.passkeys.map(key => {
    const row = $('passkey-row').content.firstElementChild.cloneNode(true);
    const id = key.id.slice(0, 12);
    row.querySelector('code').textContent = id;
    if (typeof key.created === 'number') {
      const date = new Date(key.created);
      if (Number.isFinite(date.getTime())) {
        const time = row.querySelector('time');
        time.dateTime = date.toISOString().slice(0, 10);
        time.textContent = dateFormat.format(date);
        time.parentElement.hidden = false;
      }
    }
    const remove = row.querySelector('button');
    remove.setAttribute('aria-label', 'Remove passkey ' + id);
    remove.onclick = () => run(remove, 'Could not remove passkey', async () => {
      backup(await api('passkeys/remove', { id: key.id }));
    });
    return row;
  }));
  $('codes-remaining').textContent = info.recoveryCodesRemaining + ' recovery codes remaining';
  $('codes-remaining').parentElement.hidden = false;
  $('local-trust-notice').textContent = info.local_trust_notice;
  $('bot-trust-notice').textContent = info.bot_trust_notice;
}

for (const button of document.querySelectorAll('.visibility')) {
  const input = $(button.getAttribute('aria-controls'));
  button.onclick = () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    button.querySelector('.eye-open').toggleAttribute('hidden', show);
    button.querySelector('.eye-closed').toggleAttribute('hidden', !show);
    button.querySelector('span').textContent = show ? 'Hide' : 'Show';
  };
}

function copyWithSelection(text) {
  const field = document.createElement('textarea');
  field.className = 'clipboard-fallback';
  field.value = text;
  field.readOnly = true;
  document.body.append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    return document.execCommand('copy');
  } finally {
    field.remove();
    $('copy-codes').focus({ preventScroll: true });
  }
}

$('copy-codes').onclick = async () => {
  const codes = Array.from($('codes').querySelectorAll('code'), code => code.textContent);
  if (!codes.length) return;
  const text = codes.join('\n');
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    try { copied = copyWithSelection(text); } catch {}
  }
  const feedback = $('copy-feedback');
  feedback.dataset.result = copied ? 'success' : 'error';
  feedback.textContent = copied ? 'All ' + codes.length + ' codes copied.' : 'Couldn’t copy automatically. Select and copy the codes.';
};

$('claim').onsubmit = event => {
  event.preventDefault();
  run($('claim-button'), 'Claim failed', async () => {
    const result = await register('claim', $('claim-code').value);
    $('claim-code').value = '';
    if (result.offerSecondPasskey) {
      $('claim').hidden = true;
      $('settings').hidden = false;
    }
    backup(result);
    if (result.offerSecondPasskey) await keys();
  });
};
$('recovery').onsubmit = event => {
  event.preventDefault();
  run($('recover-button'), 'Recovery failed', async () => {
    const result = await register('recovery', $('recovery-code').value);
    $('recovery-code').value = '';
    if (result.signInAgain) $('recovery').hidden = true;
    backup(result);
  });
};
$('signin-button').onclick = () => run($('signin-button'), 'Sign-in failed', async () => {
  requirePasskeys();
  const p = await api('signin/options', {});
  const c = await navigator.credentials.get({ publicKey: options(p.options) });
  await api('signin/verify', { id: p.id, credential: response(c) });
  location.assign('/');
});
$('add-button').onclick = () => run($('add-button'), 'Could not add passkey', async () => {
  backup(await register('passkeys'));
});
$('codes-button').onclick = () => run($('codes-button'), 'Could not replace recovery codes', async () => {
  backup(await api('recovery/codes', {}));
});
$('logout-button').onclick = () => run($('logout-button'), 'Could not sign out', async () => {
  await api('sign-out-everywhere', {});
  location.assign('/_gate/sign-in');
});
if (mode === 'settings') run(null, 'Could not load sign-in settings', keys);
`
