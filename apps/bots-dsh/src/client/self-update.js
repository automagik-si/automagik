import { CHECK_FRESH_MS } from '../shared/self-update.js'
import { failedHealthCheck, runMessage, selfUpdateReason } from './about.js'
import { dmSansLatin, fredokaLatin } from './art/inline.js'
import { LOCKUP_ART, LOCKUP_RATIO } from './clay-art.js'
import { changeText, pluginName } from './desktop-update.js'
import { sameVersion } from './dsh-offer.js'
import { language, t } from './i18n.js'
import { recoveryDetails } from './self-update-recovery.js'
import { roundButtonCss, SHELL_DARK_PALETTE, SHELL_LIGHT_PALETTE } from './styles.js'

const classic = 'html:not(:has(style[data-dsh-bot="shell"]))'
const CSS = `
/* The nod follows the footer palette even when the Bot shell sheet is absent. */
${classic} body .su-nod{${SHELL_LIGHT_PALETTE}}
${classic} body[data-ds-dark-theme] .su-nod{${SHELL_DARK_PALETTE}}
${roundButtonCss(`${classic} body .su-nod.bt-round`)}
/* The nod is one of the bar's own round buttons (.bt-round), seated in the bottom row like the
   other footer entries, never a floating pill of its own: same 36px circle, same --bt-* colours. */
.su-nod{position:relative}
.su-nod .su-dot{position:absolute;top:5px;right:5px;width:8px;height:8px;border-radius:50%;background:var(--bt-accent);box-shadow:0 0 0 2px var(--bt-main)}
/* The document owns this sheet through shell teardown. Use docs/brand tokens here. */
@font-face{font-family:"Fredoka";font-style:normal;font-weight:300 700;font-display:swap;size-adjust:105%;src:url("${fredokaLatin}") format("woff2")}
@font-face{font-family:"DM Sans";font-style:normal;font-weight:100 1000;font-display:swap;src:url("${dmSansLatin}") format("woff2")}
.su-layer{
  color-scheme:light;
  --bt-main:#f6eee2;--bt-ink:#3c3049;--muted:rgba(60,48,73,.72);--bt-accent:#007087;
  --st-paper:#fffdf9;--st-raised:#fbf6ee;--st-sunk:#efe5d6;--st-ring:#a73d83;
  --st-line:rgba(60,48,73,.13);--st-line-2:rgba(60,48,73,.24);--bt-hover:rgba(60,48,73,.06);--bt-active:rgba(60,48,73,.1);
  --st-ok:#047960;--st-bad:#90040a;--st-warn:#945e06;--st-work:#00859d;
  --st-clay:inset 2px 2px 3px rgba(255,255,255,.6),inset -2px -3px 5px rgba(91,59,34,.16),0 2px 0 rgba(91,59,34,.15),0 10px 22px -8px rgba(111,81,53,.36);
  --st-hollow:inset 1px 2px 4px rgba(91,59,34,.12);
  --shadow-window:0 1px 0 rgba(91,59,34,.06),0 30px 70px -28px rgba(60,48,73,.45);
  --st-stage:linear-gradient(170deg,#d3eff4 0%,#e4dcf5 55%,#f7d9ea 100%);
  --radius:28px;--st-r-menu:14px;--st-r-seg:9px;
  --font-body:"DM Sans",ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  --font-head:Fredoka,var(--font-body);
  --weight-title:536;--weight-strong:469;--weight-label:402;
  position:fixed;inset:0;z-index:80;isolation:isolate;display:flex;align-items:center;justify-content:center;
  padding:clamp(12px,4vh,48px) clamp(16px,4vw,28px);background:var(--bt-main);color:var(--bt-ink);
  font:400 15px/1.5 var(--font-body);animation:su-veil .18s ease-out
}
body[data-ds-dark-theme] .su-layer{
  color-scheme:dark;
  --bt-main:#1e1923;--bt-ink:#f3e9dd;--muted:rgba(243,233,221,.72);--bt-accent:#7fd8ea;
  --st-paper:#2b2431;--st-raised:#262029;--st-sunk:#18141c;--st-ring:#f2a6dc;
  --st-line:rgba(243,233,221,.12);--st-line-2:rgba(243,233,221,.22);--bt-hover:rgba(255,240,225,.07);--bt-active:rgba(255,240,225,.12);
  --st-ok:#91f1be;--st-bad:#e8695f;--st-warn:#f4cc7e;--st-work:#3faec2;
  --st-clay:inset 2px 2px 3px rgba(255,255,255,.25),inset -2px -3px 5px rgba(0,0,0,.35),0 2px 0 rgba(0,0,0,.35),0 10px 22px -8px rgba(0,0,0,.6);
  --st-hollow:inset 1px 2px 4px rgba(0,0,0,.35);
  --shadow-window:0 1px 0 rgba(0,0,0,.4),0 30px 70px -24px rgba(0,0,0,.75);
  --st-stage:linear-gradient(170deg,#173840 0%,#2a2440 55%,#3d2234 100%)
}
.su-layer,.su-layer *{box-sizing:border-box}
.su-layer::before{
  content:"";position:absolute;inset:0;z-index:-1;pointer-events:none;background:var(--st-stage);opacity:.72;
  mask-image:radial-gradient(ellipse min(720px,104vw) min(670px,92vh) at 50% 9%,var(--bt-ink) 4%,transparent 100%)
}
.su-modal{
  --su-padding:clamp(18px,4vw,36px);
  display:flex;flex-direction:column;width:100%;max-width:660px;max-height:100%;min-width:0;
  background:var(--st-paper);border:1px solid var(--st-line);border-radius:var(--radius);box-shadow:var(--shadow-window);
  overflow-wrap:anywhere;animation:su-pop .22s cubic-bezier(.34,1.3,.64,1)
}
.su-head{flex:none;padding:var(--su-padding) var(--su-padding) 0}
.su-brand{display:flex;align-items:center;flex-wrap:wrap;gap:18px 22px;margin-bottom:16px}
.su-lockup{display:block;width:calc(36px * ${LOCKUP_RATIO});max-width:100%;height:auto;aspect-ratio:${LOCKUP_RATIO};object-fit:contain}
.su-lockup-cream,body[data-ds-dark-theme] .su-lockup-ink{display:none}
body[data-ds-dark-theme] .su-lockup-cream{display:block}
.su-head h2{margin:0;font:var(--weight-title) clamp(26px,5vw,34px)/1.12 var(--font-head);letter-spacing:-.016em;text-wrap:balance}
.su-body{display:flex;flex-direction:column;gap:14px;min-height:0;overflow:auto;padding:16px var(--su-padding) var(--su-padding)}
.su-body > *{flex:none}
.su-modal p{margin:0}
.su-modal h3{margin:0;font:var(--weight-strong) 18px/1.25 var(--font-head);letter-spacing:-.01em}
.su-note,.su-facts{color:var(--muted);font-size:14px}
.su-versions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;color:var(--muted)}
.su-version{padding:5px 10px;border-radius:999px;background:var(--st-sunk);color:var(--bt-ink);font:var(--weight-label) 14px/1.3 var(--font-head);font-variant-numeric:tabular-nums}
.su-run-versions{display:grid;grid-template-columns:minmax(0,1fr);justify-items:start;align-items:center;gap:8px;color:var(--muted)}
.su-run-versions[data-transition]{grid-template-columns:minmax(0,1.5fr) auto minmax(0,1fr)}
.su-run-versions .su-version{padding:6px 12px;border-radius:var(--st-r-seg)}
@media (max-width:440px){.su-run-versions[data-transition]{grid-template-columns:minmax(0,1fr);gap:6px}}
.su-changes{margin:0;padding-inline-start:20px;display:grid;gap:6px;font-size:14px}
.su-steps{display:grid;gap:3px;margin:0;padding:4px;list-style:none;border:1px solid var(--st-line);border-radius:var(--st-r-menu);background:var(--st-raised)}
.su-step{display:flex;align-items:center;gap:10px;padding:7px 10px;border-radius:var(--st-r-seg);color:var(--muted);font:var(--weight-label) 16px/1.25 var(--font-head)}
.su-step[data-state=active]{background:var(--st-sunk);box-shadow:var(--st-hollow)}
.su-step:is([data-state=active],[data-state=done]){color:var(--bt-ink)}
.su-mark,.su-badge{display:grid;place-items:center;flex:none;border-radius:50%;line-height:1}
.su-mark{width:24px;height:24px;border:1px solid var(--st-line-2);font-size:13px}
.su-step[data-state=done] .su-mark{border-color:transparent;background:var(--st-ok);color:var(--st-paper)}
.su-step[data-state=active] .su-mark{border-color:transparent;background:var(--st-work);color:var(--st-paper);font-size:24px;animation:su-mark .22s ease-out}
.su-caution{padding:10px 12px;border:1px solid var(--st-line);border-radius:var(--st-r-seg);background:var(--st-raised);font-size:14px}
.su-foot{display:flex;flex:none;flex-wrap:wrap;align-items:center;gap:10px;padding:12px var(--su-padding);border-top:1px solid var(--st-line);border-radius:0 0 calc(var(--radius) - 1px) calc(var(--radius) - 1px);background:var(--st-raised)}
.su-foot:empty{display:none}
.su-layer :is(.su-close,.su-primary,.su-ghost,.su-guide){
  display:inline-flex;align-items:center;justify-content:center;min-height:44px;max-width:100%;padding:8px 14px;
  border:1px solid var(--st-line-2);border-radius:999px;background:var(--st-paper);color:var(--bt-ink);
  font:var(--weight-strong) 15px/1.3 var(--font-head);text-align:center;cursor:pointer;transition:transform .15s ease
}
.su-close{margin-inline-start:auto}
.su-layer .su-guide{justify-self:start;align-self:start;color:var(--bt-accent);text-decoration:underline;text-underline-offset:.16em}
.su-layer .su-primary{border-color:var(--bt-ink);background:var(--bt-ink);color:var(--bt-main);box-shadow:var(--st-clay);text-decoration:none}
.su-layer :is(.su-close,.su-ghost,.su-guide:not(.su-primary)):hover{background:var(--bt-hover)}
.su-layer :is(.su-close,.su-ghost,.su-guide:not(.su-primary)):active{background:var(--bt-active)}
.su-layer :is(button:not(:disabled),a):active{transform:translateY(1px);box-shadow:var(--st-hollow)}
.su-layer :is(button,a):focus-visible{outline:3px solid var(--st-ring);outline-offset:3px}
.su-primary:disabled{opacity:.6;cursor:default}
.su-result,.su-facts{display:grid;gap:12px}
.su-facts{gap:8px;padding:12px 14px;border:1px solid var(--st-line);border-radius:var(--st-r-menu);background:var(--st-raised)}
.su-status{
  display:flex;align-items:flex-start;gap:10px;padding:12px 14px;border:1px solid color-mix(in srgb,var(--status-ink) 22%,var(--st-line));
  border-radius:var(--st-r-menu);background:color-mix(in srgb,var(--status-ink) 6%,var(--st-paper))
}
.su-status[data-kind=success]{--status-ink:var(--st-ok)}
.su-status[data-kind=warning]{--status-ink:var(--st-warn)}
.su-status[data-kind=error]{--status-ink:var(--st-bad)}
.su-badge{width:26px;height:26px;background:var(--status-ink);color:var(--st-paper);font-size:18px}
.su-status h3{min-height:26px;align-content:center}
.su-status p{margin-top:4px;font-size:14px}
@keyframes su-veil{from{opacity:0}to{opacity:1}}
@keyframes su-pop{from{opacity:0;transform:translateY(10px) scale(.99)}to{opacity:1;transform:none}}
@keyframes su-mark{from{transform:scale(.85)}to{transform:none}}
@media (max-width:360px){.su-step{padding:5px 8px;font-size:15px}}
@media (prefers-reduced-motion:reduce){
  .su-modal,.su-layer,.su-step[data-state=active] .su-mark{animation:none}
  .su-layer .su-modal :is(button,a){transition:none}
  .su-layer :is(button:not(:disabled),a):active{transform:none}
}
`

const STEPS = [
  ['checking', 'Checking the signed release'],
  ['downloading', 'Downloading the new version'],
  ['verifying', 'Verifying the downloaded packages'],
  ['staging', 'Installing beside the current version'],
  ['restarting', 'Restarting and checking health'],
]
const PHASE_STEP = { checking: 0, downloading: 1, verifying: 2, staging: 3, switching: 3, restarting: 4, health: 4 }
const active = run => Object.hasOwn(PHASE_STEP, run?.phase) || run?.phase === 'rollingBack'
const terminal = run => ['healthy', 'rolledBack', 'notUpdated', 'manualRecovery'].includes(run?.phase)
const enabled = status => status?.startEnabled === true && status.supervisor != null && status.reason !== 'desktop-app'
const pendingWindowMs = 75_000 // The host's stop wait and the supervisor's request acceptance window.
const statusTimeoutMs = 10_000
const terminalKey = 'omni-ui:self-update-result:'
const documentUpdate = Symbol.for('omni-ui:web-self-update')

function canOffer(status, now) {
  const check = status?.check
  const checkedAt = Date.parse(check?.checkedAt)
  const age = now - checkedAt
  return enabled(status) && status.available === true && status.startRefusal === null
    && !active(status.run) && status.run?.phase !== 'manualRecovery'
    && (!terminal(status.run) || !(checkedAt <= Date.parse(status.run.startedAt)))
    && check?.state === 'available' && check.newer === true && check.fresh === true && age >= 0 && age < CHECK_FRESH_MS
}

const candidateOf = ({ check: { sequence, laneVersion, plugins }, rollback }) => JSON.stringify([
  sequence, laneVersion, plugins.map(({ name, from, to }) => [name, from, to]), rollback === true,
])

/** Live status confirms progress. Connection loss can show an unconfirmed restart. */
export function createSelfUpdateController({
  readStatus, startUpdate, present, onStatus = () => {}, keepChat = () => {}, storage,
  now = Date.now, visible = () => true,
}) {
  let status
  let run
  let screen = null
  let dismissed
  let offline = false
  let connectionLost = false
  let refused = null
  let confirmation = null
  let attempt = null
  let latestRead = 0
  let reading
  let disposed = false
  let disconnected = false
  let keeping = false
  let connection
  let offConnection
  const shown = new Set()
  const offer = () => !attempt && !offline && canOffer(status, now())
  const paint = () => {
    const nod = active(run) || attempt ? 'progress' : offer() ? 'offer' : null
    present({ nod, screen, run, offline, connectionLost, refused, check: status?.check, rollback: status?.rollback === true,
      recovery: status?.recovery, retry: !confirmation && offer() })
  }
  const holdChat = () => {
    if (keeping) return
    keeping = true
    keepChat(true)
  }
  const releaseChat = (restore = false) => {
    if (!keeping) return
    keeping = false
    keepChat(false, restore && disconnected)
    disconnected = false
  }
  const seen = id => {
    if (shown.has(id)) return true
    try { return storage?.getItem(terminalKey + id) === '1' } catch { return false }
  }
  const noteShown = id => {
    shown.add(id)
    try { storage?.setItem(terminalKey + id, '1') } catch {}
  }
  const showResult = () => {
    const id = run?.runId
    if (!terminal(run) || !visible() || seen(id)) return false
    screen = 'result'
    paint()
    noteShown(id)
    return true
  }
  const clear = () => {
    status = undefined
    run = undefined
    screen = null
    confirmation = null
    attempt = null
    offline = false
    connectionLost = false
    refused = null
    releaseChat()
    paint()
  }
  const apply = (next) => {
    if (!enabled(next)) { clear(); return }
    if (next.problem) {
      offline = true
      paint()
      return
    }
    offline = false
    connectionLost = false
    status = next
    const live = next.run
    if (attempt) {
      const expired = now() - attempt.at >= pendingWindowMs
      const matches = attempt.requestId ? live?.requestId === attempt.requestId
        : (attempt.lost || expired) && live?.requestId && live.runId !== attempt.before
      if (matches) {
        if (attempt.dismissed) dismissed = live.runId
        attempt = null
      } else {
        if (!expired) {
          paint()
          return
        }
        attempt = null
        refused = 'unconfirmed'
        releaseChat()
      }
    }
    const previousRun = run?.runId
    run = live
    if (active(run)) {
      holdChat()
      if (run.runId !== dismissed) screen = 'progress'
    } else {
      releaseChat(terminal(run))
      if (showResult()) return
      if (screen === 'progress' || (screen === 'offer' && !offer())) {
        screen = refused ? 'refused' : null
      } else if (screen === 'result' && (!terminal(run) || run.runId !== previousRun)) {
        screen = null
      }
    }
    paint()
  }

  const refresh = async ({ force = false } = {}) => {
    if (disposed || (reading && !force)) return
    if (connection && ['connecting', 'disconnected'].includes(connection.getSnapshot())) return
    const read = ++latestRead
    reading?.abort()
    const controller = new AbortController()
    const { signal } = controller
    reading = controller
    const stopped = new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    const timeout = setTimeout(() => controller.abort(), statusTimeoutMs)
    try {
      const next = await Promise.race([stopped, readStatus(signal)])
      if (!disposed && read === latestRead) {
        if (!next?.problem) onStatus(next)
        apply(next)
        return next
      }
    } catch (error) {
      if (disposed || read !== latestRead) return
      if (error?.code === 'bot/read-only') { onStatus(null); clear(); return }
      offline = true
      if (error?.code === 'NETWORK') {
        connectionLost = true
        if (keeping) disconnected = true
      }
      paint()
    } finally {
      clearTimeout(timeout)
      if (read === latestRead) reading = undefined
    }
  }

  const cancelRead = () => {
    latestRead += 1
    reading?.abort()
    reading = undefined
  }
  const unconfirm = (lostConnection) => {
    offline = true
    connectionLost ||= lostConnection
    if (keeping) disconnected = true
    if (attempt && !attempt.requestId) attempt.lost = true
    paint()
  }
  const watchConnection = (source, detached = false) => {
    offConnection?.()
    cancelRead()
    connection = source
    let state = source?.getSnapshot()
    offConnection = source?.subscribe(() => {
      const next = source.getSnapshot()
      if (state === next) return
      state = next
      cancelRead()
      if (next === 'connected') void refresh()
      else unconfirm(true)
    })
    const unavailable = state === 'connecting' || state === 'disconnected'
    if (detached || unavailable) unconfirm(unavailable)
    else void refresh()
  }

  const open = () => {
    if (active(run) || attempt) {
      dismissed = undefined
      if (attempt) attempt.dismissed = false
      screen = 'progress'
    } else if (offer()) {
      refused = null
      screen = 'offer'
    }
    paint()
  }
  const close = () => {
    confirmation = null
    if (screen === 'progress') {
      dismissed = run?.runId
      if (attempt) attempt.dismissed = true
    }
    screen = null
    paint()
  }
  const start = async () => {
    if (disposed || screen !== 'offer' || confirmation) return
    if (!offer()) {
      if (!offline) screen = null
      paint()
      return
    }
    const candidate = candidateOf(status)
    const confirming = {}
    confirmation = confirming
    paint()
    const next = await refresh({ force: true })
    if (disposed || confirmation !== confirming) return
    confirmation = null
    if (next !== status || screen !== 'offer' || !offer() || candidateOf(status) !== candidate) {
      paint()
      return
    }
    refused = null
    const pending = { at: now(), before: run?.runId }
    attempt = pending
    run = null
    screen = 'progress'
    holdChat()
    paint()
    try {
      const reply = await startUpdate()
      if (disposed || attempt !== pending) return
      if (reply?.started === true && typeof reply.requestId === 'string') {
        pending.requestId = reply.requestId
      } else if (reply?.started === false) {
        attempt = null
        refused = reply.reason
        if (!pending.dismissed) screen = 'refused'
        releaseChat()
      } else {
        pending.lost = true
      }
    } catch (error) {
      if (disposed || attempt !== pending) return
      if (error?.code === 'bot/read-only') { clear(); return }
      pending.lost = true
    }
    if (!disposed) {
      paint()
      await refresh({ force: true })
    }
  }

  return {
    refresh, open, close, start, watchConnection,
    onVisibilityChange() {
      if (visible()) void refresh({ force: true })
    },
    dispose() {
      disposed = true
      reading?.abort()
      offConnection?.()
    },
  }
}

const RECOVERY_GUIDE = 'https://github.com/automagik-si/automagik/blob/dev/docs/upgrade.md#in-app-updates-the-supervisor'

function announcement(body, check, rollback, el) {
  body.append(el('p', 'su-line', t('Automagik {version} is ready to install.', { version: check.laneVersion })))
  const current = check.plugins[0]?.from
  const versions = el('div', 'su-versions')
  if (current && check.plugins.every(plugin => plugin.from === current)) {
    versions.append(el('span', null, t('You have')), el('span', 'su-version', current), el('span', null, '→'))
  }
  versions.append(el('span', 'su-version', check.laneVersion))
  body.append(versions, el('h3', null, t('What changes')))
  const changes = el('ul', 'su-changes')
  for (const plugin of check.plugins) {
    changes.append(el('li', null, sameVersion(plugin.from, plugin.to)
      ? t('{plugin} is already on {version}.', { plugin: pluginName(plugin.name), version: plugin.to })
      : changeText(plugin)))
  }
  body.append(changes, el('p', 'su-note', rollback
    ? t('Your previous version stays kept. If the new one does not start, Automagik goes back by itself.')
    : t('Your previous version stays kept.')))
  const caution = el('p', 'su-caution', t('Work in progress stops when you click Update now. Automagik will pick it up again once a healthy version is ready.'))
  caution.setAttribute('role', 'note')
  body.append(caution)
}

function runVersions(run, el) {
  if (!run?.from && !run?.to) return null
  const versions = el('div', 'su-run-versions')
  if (run.from) {
    const previous = run.phase === 'manualRecovery'
      ? t('Previous plugin version recorded for the update: {version}.', { version: run.from })
      : t('Oldest plugin version before the update: {version}.', { version: run.from })
    versions.append(el('span', 'su-version', previous))
  }
  if (run.from && run.to) {
    const arrow = el('span', null, '→')
    arrow.setAttribute('aria-hidden', 'true')
    versions.dataset.transition = ''
    versions.append(arrow)
  }
  if (run.to) versions.append(el('span', 'su-version', t('Update target {version}.', { version: run.to })))
  return versions
}

function progress(body, run, offline, connectionLost, el) {
  const versions = runVersions(run, el)
  // The host can stop between reads of the install and switch phases.
  const confirmedStep = PHASE_STEP[run?.phase]
  const phase = connectionLost && confirmedStep < PHASE_STEP.restarting ? PHASE_STEP.restarting : confirmedStep
  if (run?.phase === 'rollingBack') {
    body.append(statusCallout('warning', '↩', runMessage(run), failedHealthCheck(run.rollback?.failed), el))
    if (versions) body.append(versions)
  } else {
    if (versions) body.append(versions)
    const list = el('ol', 'su-steps')
    list.setAttribute('role', 'list')
    for (const [i, [key, label]] of STEPS.entries()) {
      const row = el('li', 'su-step')
      row.dataset.step = key
      row.dataset.state = i < phase ? 'done' : i === phase ? 'active' : 'waiting'
      const mark = el('span', 'su-mark', i < phase ? '✓' : i === phase ? '•' : String(i + 1))
      mark.setAttribute('aria-hidden', 'true')
      if (i === phase) row.setAttribute('aria-current', 'step')
      row.append(mark, el('span', null, t(label)))
      list.append(row)
    }
    body.append(list)
    if (!run || !offline) body.append(el('p', 'su-detail', runMessage(run) ?? t('Waiting for the update supervisor to confirm the request.')))
  }
  if (offline) body.append(el('p', 'su-note', t('The update status is unconfirmed.')))
  if (offline || run?.phase === 'rollingBack') body.append(guideLink(el))
}

function guideLink(el, primary = false) {
  const link = el('a', primary ? 'su-guide su-primary' : 'su-guide', t('In-app update recovery guide'))
  link.href = RECOVERY_GUIDE
  link.target = '_blank'
  link.rel = 'noopener noreferrer'
  return link
}

function statusCallout(kind, symbol, label, description, el) {
  const status = el('div', 'su-status')
  status.dataset.kind = kind
  const badge = el('span', 'su-badge', symbol)
  badge.setAttribute('aria-hidden', 'true')
  const copy = el('div')
  copy.append(el('h3', null, label))
  if (description) copy.append(el('p', null, description))
  status.append(badge, copy)
  return status
}

function refusalReason(reason, previousUnsupported = false) {
  if (previousUnsupported) return t('This version of Automagik cannot roll an update back from the app; update it once by hand (docs/upgrade.md).')
  return t('Cannot update: {reason}', { reason: selfUpdateReason(reason) })
}

const restoreReason = (why) => {
  switch (why) {
    case 'same-format': return t('The previous version can read the team data format.')
    case 'unknown': return t('The team data format could not be determined.')
    case 'team-in-use': return t('The team data was in use.')
    case 'superseded': return t('The team data changed after the restore was planned.')
    case 'snapshot-changed': return t('The saved team snapshot had changed.')
    default: return null
  }
}

const rollbackStep = {
  stop: 'Stop DSH', manifest: 'Restore the plugin entries', rename: 'Put back the kept files',
  current: 'Restore the version record', data: 'Restore team data', verify: 'Verify the profile',
  restart: 'Restart DSH', health: 'Check health',
}
const rollbackAction = {
  'rename-back': 'Put back the kept files', 'data-restore': 'Restore team data',
  restart: 'Restart DSH', health: 'Check health',
}
const fileLocation = { live: 'Live profile', kept: 'Kept version', staging: 'Staging folder', missing: 'Missing' }

function rollbackFacts(card, rollback, el) {
  if (rollback?.data?.restored) {
    card.append(el('p', null, t('The saved team snapshot was restored. Sessions, memory, settings and keys are kept separately.')))
    if (rollback.trialFrom && rollback.trialTo) {
      const time = value => new Date(value).toLocaleString(language())
      card.append(el('p', null, t('If you saved a team change between {start} and {end}, it may have been replaced.', {
        start: time(rollback.trialFrom), end: time(rollback.trialTo),
      })))
    }
    const { trialKept } = rollback.data
    card.append(el('p', null, trialKept === true ? t('A copy of the trial team data was kept.')
      : trialKept === false ? t('No copy of the trial team data was kept.')
        : t('The supervisor did not record whether a copy of the trial team data was kept.')))
  } else if (rollback?.data?.restored === false) {
    card.append(el('p', null, t('The team snapshot was skipped. {reason}', { reason: restoreReason(rollback.data.why) ?? '' })))
  } else {
    card.append(el('p', null, t('The supervisor recorded no team snapshot outcome.')))
  }
}

function recoveryFacts(body, run, recovery, el) {
  const { message, items, truncation } = recoveryDetails(run, recovery)
  if (message) body.append(el('p', 'su-note', message))
  if (!items) return
  const list = el('ul', 'su-changes')
  for (const { text, sessionId } of items) {
    const line = el('li', null, text)
    line.title = sessionId
    list.append(line)
  }
  body.append(el('h3', null, t('Work recovery')))
  if (truncation) body.append(el('p', 'su-note', truncation))
  if (items.length) body.append(list)
}

function verdict(body, run, recovery, el) {
  const card = el('div', 'su-result')
  const versions = runVersions(run, el)
  const facts = el('div', 'su-facts')
  const reason = failedHealthCheck(run.rollback?.failed)
  switch (run.phase) {
    case 'healthy':
      card.append(statusCallout('success', '✓',
        run.reinstall === true ? t('Done: the same version is installed again.') : t('Done: you are on the new version.'), runMessage(run), el))
      break
    case 'rolledBack':
      card.append(statusCallout('warning', '↩', t('Back to the previous version'), t('The previous plugin set passed its checks.'), el))
      if (reason) facts.append(el('p', null, reason))
      rollbackFacts(facts, run.rollback, el)
      break
    case 'notUpdated':
      card.append(statusCallout('warning', '!', t('Automagik was not updated'), run.reason === 'not-newer'
        ? t('The signed release did not offer a newer compatible plugin set.')
        : refusalReason(run.reason, run.detail === 'previous-unsupported'), el))
      break
    case 'manualRecovery': {
      const rollback = run.rollback
      card.append(statusCallout('error', '!', t('Manual recovery required'),
        t('See the recovery guide and the supervisor’s state.json before moving any files.'), el), guideLink(el, true))
      if (run.reason === 'health-failed') {
        facts.append(el('p', null, t('The supervisor could not confirm a healthy running instance.')))
      } else if (run.reason) {
        facts.append(el('p', null, t('Cannot update: {reason}', { reason: selfUpdateReason(run.reason) })))
      }
      if (reason) facts.append(el('p', null, reason))
      if (rollback?.previousFailed) facts.append(el('p', null, t('Previous version check: {reason}', { reason: failedHealthCheck(rollback.previousFailed) })))
      if (rollback?.step) facts.append(el('p', null, t('Last rollback step: {step}.', { step: t(rollbackStep[rollback.step]) })))
      if (rollback?.tried?.length) facts.append(el('p', null, t('Rollback actions tried: {actions}.', {
        actions: rollback.tried.map(action => t(rollbackAction[action])).join(', '),
      })))
      if (rollback?.location) {
        for (const [file, location] of Object.entries({
          'node_modules/': rollback.location.modules, 'pnpm-lock.yaml': rollback.location.lockfile,
        })) {
          facts.append(el('p', null, t('{file}: previous — {previous}; candidate — {candidate}.', {
            file, previous: t(fileLocation[location.previous]), candidate: t(fileLocation[location.candidate]),
          })))
        }
      }
      if (rollback) rollbackFacts(facts, rollback, el)
      break
    }
  }
  if (versions) card.append(versions)
  if (facts.childElementCount) card.append(facts)
  if (run.phase === 'rolledBack' || run.detail === 'previous-unsupported') card.append(guideLink(el))
  body.append(card)
  if (run.phase !== 'manualRecovery') recoveryFacts(body, run, recovery, el)
}

export function installSelfUpdate({ desktop = false, document: doc = globalThis.document, ...bindings }) {
  if (desktop || !doc?.body) return null
  doc[documentUpdate] ??= createDocumentUpdate(doc, bindings.storage)
  return doc[documentUpdate].attach(bindings)
}

function createDocumentUpdate(doc,
  storage = (() => { try { return globalThis.localStorage } catch { return null } })(),
) {
  const el = (tag, className, text) => {
    const node = doc.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }
  const makeButton = (className, label, click) => {
    const button = el('button', className, label)
    button.type = 'button'
    button.addEventListener('click', click)
    return button
  }
  const svgNs = 'http://www.w3.org/2000/svg'
  const icon = doc.createElementNS(svgNs, 'svg')
  for (const [name, value] of Object.entries({
    viewBox: '0 0 20 20', width: '18', height: '18', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  })) icon.setAttribute(name, value)
  const path = doc.createElementNS(svgNs, 'path')
  path.setAttribute('d', 'M10 3v8.5M6.5 8.5 10 12l3.5-3.5M4 16h12')
  icon.append(path)

  const style = el('style', null, CSS)
  doc.head.append(style)
  const nod = makeButton('su-nod bt-round', undefined, () => controller.open())
  const dot = el('span', 'su-dot')
  dot.setAttribute('aria-hidden', 'true')
  nod.append(icon, dot)
  nod.setAttribute('aria-haspopup', 'dialog')
  const layer = el('div', 'su-layer')
  const box = el('div', 'su-modal')
  box.setAttribute('role', 'dialog')
  box.setAttribute('aria-modal', 'true')
  box.setAttribute('aria-labelledby', 'su-title')
  box.tabIndex = -1
  layer.append(box)
  const head = el('div', 'su-head')
  const title = el('h2')
  title.id = 'su-title'
  const close = makeButton('su-close', t('Close'), () => controller.close())
  const brand = el('div', 'su-brand')
  for (const tone of ['ink', 'cream']) {
    const logo = el('img', `su-lockup su-lockup-${tone}`)
    logo.src = LOCKUP_ART[tone]
    logo.alt = 'Automagik'
    brand.append(logo)
  }
  brand.append(close)
  head.append(brand, title)
  const body = el('div', 'su-body')
  body.setAttribute('aria-live', 'polite')
  const foot = el('div', 'su-foot')
  box.append(head, body, foot)

  let nodVisible = false
  let modalVisible = false
  let focusBack = null
  let lastView
  const placeNod = () => {
    if (!nodVisible) { nod.remove(); return }
    const seat = doc.querySelector('.lb-foot')
      ?? doc.querySelector('[class*="_footArea"] [class*="_footerActions"] > div')
    if (!seat) nod.remove()
    else if (nod.parentNode !== seat) seat.append(nod)
  }
  const placeLayer = () => {
    if (modalVisible && doc.body && layer.parentNode !== doc.body) {
      doc.body.append(layer)
      close.focus()
    }
  }
  const Observer = doc.defaultView?.MutationObserver
  const observer = Observer ? new Observer(() => { placeNod(); placeLayer() }) : null
  observer?.observe(doc.documentElement, { childList: true, subtree: true })
  const present = view => {
    const { screen, run, check, recovery, offline, connectionLost, refused, retry, rollback } = view
    const key = JSON.stringify([language(), view])
    if (lastView === key) return
    lastView = key
    if (screen && !modalVisible) focusBack = doc.activeElement
    modalVisible = Boolean(screen)
    nodVisible = !screen && view.nod !== null
    if (nodVisible) {
      const label = view.nod === 'progress' ? t('Updating Automagik') : t('Update available')
      nod.title = label
      nod.setAttribute('aria-label', label)
    }
    placeNod()
    if (!screen) {
      if (layer.parentNode) {
        layer.remove()
        if (focusBack?.isConnected) focusBack.focus()
        else if (nod.isConnected) nod.focus()
      }
      focusBack = null
      return
    }

    const focused = doc.activeElement
    const scroll = body.scrollTop
    title.textContent = screen === 'progress' ? t('Updating Automagik') : t('Update Automagik')
    close.textContent = t('Close')
    body.replaceChildren()
    foot.replaceChildren()
    if (screen === 'offer') {
      announcement(body, check, rollback, el)
      if (offline) body.append(el('p', 'su-note', t('The update status is unconfirmed.')))
      const update = makeButton('su-primary', t('Update now'), () => void controller.start())
      update.disabled = !retry
      foot.append(update, makeButton('su-ghost', t('Not now'), () => controller.close()))
    } else if (screen === 'progress') {
      progress(body, run, offline, connectionLost, el)
    } else if (screen === 'result') {
      verdict(body, run, recovery, el)
      if (run.phase === 'rolledBack' && retry) {
        foot.append(makeButton('su-ghost', t('See the announcement again'), () => controller.open()))
      }
    } else {
      const previousUnsupported = refused === 'previous-unsupported'
      body.append(refused === 'unconfirmed'
        ? statusCallout('warning', '!', t('The update status is unconfirmed.'), t('The supervisor has not confirmed the update request.'), el)
        : statusCallout('warning', '!', t('Automagik was not updated'), refusalReason(refused, previousUnsupported), el))
      if (previousUnsupported) body.append(guideLink(el))
    }
    placeLayer()
    body.scrollTop = scroll
    if (focused && !focused.isConnected) close.focus()
  }

  let owner
  let readStatus
  let deferredChat
  let tracking = false
  let retryTimer
  const pollDetached = () => {
    if (owner || !tracking) return
    void controller.refresh()
    retryTimer = setTimeout(pollDetached, doc.hidden ? 10_000 : 1500)
  }
  const controller = createSelfUpdateController({
    readStatus: signal => readStatus(signal),
    startUpdate: () => owner.startUpdate(),
    onStatus: status => owner?.onStatus?.(status),
    keepChat(...args) {
      if (owner) owner.keepChat?.(...args)
      else deferredChat = args
    },
    present(view) {
      tracking = view.nod === 'progress'
      present(view)
      if (!owner && !tracking && !view.screen) dispose()
    },
    storage, visible: () => doc.visibilityState === 'visible',
  })
  doc.addEventListener('visibilitychange', controller.onVisibilityChange)

  const onKeyDown = event => {
    if (!layer.isConnected) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      controller.close()
    } else if (event.key === 'Tab') {
      const stops = [...box.querySelectorAll('button:not(:disabled),a[href]')]
      const at = stops.indexOf(doc.activeElement)
      event.preventDefault()
      const next = event.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : (at + 1) % stops.length
      stops[next]?.focus()
    }
  }
  doc.addEventListener('keydown', onKeyDown, true)
  function dispose() {
    delete doc[documentUpdate]
    clearTimeout(retryTimer)
    controller.dispose()
    observer?.disconnect()
    doc.removeEventListener('visibilitychange', controller.onVisibilityChange)
    doc.removeEventListener('keydown', onKeyDown, true)
    nod.remove()
    layer.remove()
    style.remove()
    if (focusBack?.isConnected) focusBack.focus()
  }
  return {
    attach(bindings) {
      owner = bindings
      readStatus = bindings.readStatus
      clearTimeout(retryTimer)
      if (deferredChat) {
        bindings.keepChat?.(...deferredChat)
        deferredChat = undefined
      }
      controller.watchConnection(bindings.connection)
      return {
        refresh: options => owner === bindings ? controller.refresh(options) : undefined,
        dispose() {
          if (owner !== bindings) return
          owner = undefined
          if (!tracking) { dispose(); return }
          // A client-generation change can tear down Bots while DSH is still restarting.
          // Keep the document's layer and use ordinary status reads until Bots reattaches.
          controller.watchConnection(undefined, true)
          retryTimer = setTimeout(pollDetached, 1500)
        },
      }
    },
  }
}
