import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

// Share the client's packaged lockups. The callback stays self-contained under its data-only CSP.
const lockup = theme => readFileSync(new URL(
  `../../client/art/brand/automagik-lockup-three-colours-${theme}-header.svg`, import.meta.url), 'base64')

// Brand tokens and Stage Clay Card layout from server/gate-claim-ui.mjs.
const STYLES = `
:root {
  color-scheme: light;
  --bt-main: #f6eee2;
  --bt-ink: #3c3049;
  --st-paper: #fffdf9;
  --st-line: rgba(60,48,73,.13);
  --st-lilac: #e6dcf6;
  --st-lilac-ink: #4b3a73;
  --st-ok: #047960;
  --st-bad: #90040a;
  --st-stage: linear-gradient(170deg, rgb(211 239 244) 0%, rgb(228 220 245) 55%, rgb(247 217 234) 100%);
  --shadow-window: 0 1px 0 rgba(91,59,34,.06), 0 30px 70px -28px rgba(60,48,73,.45);
  --radius: 28px;
  --st-r-menu: 14px;
  --font-head: Fredoka, "DM Sans", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  --font-body: "DM Sans", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  --weight-title: 536;
  --heading-1-letter-spacing: -0.02em;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --bt-main: #1e1923;
    --bt-ink: #f3e9dd;
    --st-paper: #2b2431;
    --st-line: rgba(243,233,221,.12);
    --st-lilac: #4a3d61;
    --st-lilac-ink: #f1e9ff;
    --st-ok: #91f1be;
    --st-bad: #e8695f;
    --st-stage: linear-gradient(170deg, rgb(23 56 64) 0%, rgb(42 36 64) 55%, rgb(61 34 52) 100%);
    --shadow-window: 0 1px 0 rgba(0,0,0,.4), 0 30px 70px -24px rgba(0,0,0,.75);
  }
}

*, *::before, *::after { box-sizing: border-box; }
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

.card {
  width: 100%;
  max-width: 460px;
  min-width: 0;
  padding: clamp(28px, 5vw, 40px) clamp(22px, 5vw, 40px) 30px;
  border: 1px solid var(--st-line);
  border-radius: var(--radius);
  background: var(--st-paper);
  box-shadow: var(--shadow-window);
}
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
  margin: 0;
  padding: 5px 10px;
  border-radius: 999px;
  background: var(--st-lilac);
  color: var(--st-lilac-ink);
  font: var(--weight-title) .69rem/1.35 var(--font-head);
  letter-spacing: .11em;
  text-transform: uppercase;
}
h1 {
  margin: 12px 0 0;
  font: var(--weight-title) clamp(2.25rem, 5vw, 2.85rem)/1.04 var(--font-head);
  letter-spacing: var(--heading-1-letter-spacing);
  text-wrap: balance;
  overflow-wrap: anywhere;
}
.status {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin-top: 20px;
  padding: 12px 14px;
  border: 1px solid color-mix(in srgb, var(--status-ink) 22%, var(--st-line));
  border-radius: var(--st-r-menu);
  background: color-mix(in srgb, var(--status-ink) 6%, var(--st-paper));
  font-size: .875rem;
}
.status[data-kind="error"] { --status-ink: var(--st-bad); }
.status[data-kind="success"] { --status-ink: var(--st-ok); }
.status p { margin: 0; text-wrap: pretty; overflow-wrap: anywhere; }
.icon {
  width: 18px;
  height: 18px;
  flex: none;
  margin-top: 1px;
  color: color-mix(in srgb, var(--status-ink) 84%, var(--bt-ink));
}
`

const STATUS_ICONS = {
  success: '<path d="m8.5 12 2.3 2.4 4.7-4.8"/>',
  error: '<path d="M12 8v4m0 4h.01"/>',
}
const escapeHtml = value => value.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`)

export function sendCallbackPage(res, { kind, title, message }) {
  if (typeof kind !== 'string' || !Object.hasOwn(STATUS_ICONS, kind)) throw new TypeError('Unknown callback status')
  const nonce = randomUUID()
  const heading = escapeHtml(title)
  const body = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${heading}</title>
  <link rel="icon" href="data:,">
  <style nonce="${nonce}">${STYLES}</style>
</head>
<body>
  <main class="card" aria-labelledby="page-title">
    <header class="card-header">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="data:image/svg+xml;base64,${lockup('cream')}">
        <img class="lockup" src="data:image/svg+xml;base64,${lockup('ink')}" alt="Automagik">
      </picture>
      <p class="eyebrow">Connector sign-in</p>
      <h1 id="page-title">${heading}</h1>
    </header>
    <div class="status" data-kind="${kind}">
      <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65"
        stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9"/>${STATUS_ICONS[kind]}
      </svg>
      <p>${escapeHtml(message)}</p>
    </div>
  </main>
</body>
</html>`
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; img-src data:; base-uri 'none'; frame-ancestors 'none'`,
  })
  res.end(body)
}
