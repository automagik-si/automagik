import { createElement as h, useEffect, useRef, useState } from 'react'
import { dateLocale, t } from './i18n.js'

export const countText = value => Number.isFinite(value) && value >= 0 ? value.toLocaleString() : t('Unknown')
export const statsRows = scope => scope ? [{ label: t('All-in'), totals: scope.allIn }, ...Object.entries(scope.byKind ?? {}).map(([label, totals]) => ({ label, totals }))] : []
export function contextSummary(context) {
  if (!context) return t('Loading…')
  return context.usage?.tokens == null ? t('Unavailable') : `${countText(context.usage.tokens)} ${t('tokens')} · ${t(context.usage.source)}`
}

const timeOf = at => new Date(at).toLocaleTimeString(dateLocale(), {
  hour: 'numeric', minute: '2-digit',
})
function memoryStatus(memory) {
  const status = !memory ? t('Loading…')
    : !memory.allowed ? t('Automatic memory review is disabled by the host configuration.')
    : memory.running ? t('Memory review running. Disabling review prevents future passes; this pass may finish.')
    : memory.pending ? t('Memory review pending.')
    : memory.enabled ? t('Memory review idle.') : t('Automatic memory review is off for this Bot.')
  const failure = memory?.failure
  if (!failure) return status
  const time = timeOf(failure.at)
  const ownDetail = failure.ownFailureCode
    ? t('The Bot’s model failed ({code}).', { code: failure.ownFailureCode }) : ''
  const detail = failure.reason === 'quota'
    ? t("The last review failed at {time}: the model's account is out of quota or balance. The next review waits until {retry}.", {
        time, retry: timeOf(failure.retryAt),
      })
    : failure.reason === 'no-model'
      ? t('The last review failed at {time}: no model can run it. Pick a background model in Settings.', { time })
      : failure.reason === 'auth'
        ? t("The last review failed at {time}: sign in or check the memory provider's credentials in Settings.", { time })
        : t('The last review failed at {time}: the model could not answer.', { time })
  return ownDetail ? `${status} ${detail} ${ownDetail}` : `${status} ${detail}`
}

// Empty resets an override; bad numbers never leave the input as a mutation.
function NumberSetting({ label, value, min, max, integer = false, disabled, onSave }) {
  const [draft, setDraft] = useState(String(value ?? ''))
  const [invalid, setInvalid] = useState(false)
  useEffect(() => { setDraft(String(value ?? '')); setInvalid(false) }, [value])
  const commit = event => {
    const next = draft.trim() === '' ? null : Number(draft)
    const valid = next === null || (Number.isFinite(next) && next >= min && next <= max && (!integer || Number.isSafeInteger(next)))
    setInvalid(!valid)
    if (valid && next !== value) void onSave(next)
    if (!valid) event.currentTarget.setCustomValidity(t('Choose a number within the displayed limits.'))
    else event.currentTarget.setCustomValidity('')
  }
  return h('input', { type: 'number', className: 'bt-bs-input bt-bs-num', 'aria-label': label, 'aria-invalid': invalid, value: draft, min, max, step: integer ? 1 : 'any', disabled,
    onChange: event => { setDraft(event.target.value); setInvalid(false); event.currentTarget.setCustomValidity('') }, onBlur: commit,
    onKeyDown: event => { if (event.key === 'Enter') event.currentTarget.blur(); if (event.key === 'Escape') { event.stopPropagation(); setDraft(String(value ?? '')); setInvalid(false) } },
  })
}

const COLUMNS = [['input', 'Input'], ['output', 'Output'], ['cacheRead', 'Cache read'], ['cacheWrite', 'Cache write'], ['calls', 'Calls'], ['attempts', 'Attempts'], ['retries', 'Retries']]
const SCOPES = [['lastRequest', 'Last request'], ['lastTurn', 'Last turn'], ['session', 'Current Session'], ['bot', 'Bot total']]

function Statistics({ stats, action }) {
  const [scopeName, setScopeName] = useState('session')
  const scope = stats?.scopes?.[scopeName]
  const providers = scope?.byProvider ?? []
  return h('div', { className: 'bt-advanced-stats' },
    h('div', { className: 'bt-advanced-stats-tools' },
      h('label', { className: 'bt-advanced-select' }, t('Stats scope'), ' ',
        h('select', { 'aria-label': t('Stats scope'), value: scopeName, onChange: event => setScopeName(event.target.value) },
          SCOPES.map(([id, label]) => h('option', { key: id, value: id }, t(label))))),
      action),
    stats && stats.coverage?.status !== 'complete' ? h('p', { role: 'status', className: 'bt-advanced-coverage' },
      stats.scanning ? t('Accounting refresh in progress; totals may be incomplete.') : t('Partial accounting: some Session history could not be read.')) : null,
    !scope ? h('p', { role: 'status', className: 'bt-advanced-empty' },
      stats ? t('No attributable attempts recorded for this scope.') : t('Loading…')) : h('div', {
      className: 'bt-advanced-table', tabIndex: 0, 'aria-label': t('Recorded model attempts'),
    },
    h('table', null,
      h('caption', { className: 'bt-sr' }, t('Recorded model attempts')),
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, t('Use')),
        COLUMNS.map(([key, label]) => h('th', { key, scope: 'col' }, t(label))))),
      h('tbody', null, statsRows(scope).map(({ label, totals }) => h('tr', { key: label },
        h('th', { scope: 'row' }, label),
        COLUMNS.map(([key]) => h('td', { key, 'data-unknown': Number.isFinite(totals?.[key]) ? undefined : '' },
          countText(totals?.[key])))))))),
    providers.length > 0 ? h('div', { className: 'bt-advanced-providers' },
      providers.map((provider, index) => h('div', { key: `${provider.provider}:${provider.semantics}:${index}`, className: 'bt-advanced-provider' },
        h('strong', null, provider.provider || t('Unknown provider')),
        h('span', null, provider.cacheRatio
          ? `${t('Cache reads')} ${(provider.cacheRatio.ratio * 100).toFixed(1)}% (${countText(provider.cacheRatio.read)} / ${countText(provider.cacheRatio.prompt)} ${t('prompt tokens')}; ${provider.semantics})`
          : t('Cache ratio unavailable: missing fields or incompatible normalization.'))))) : null,
    h('div', { className: 'bt-advanced-notes' },
      h('p', null, t('Input is reported input; unknown is not zero. Cache ratios use compatible prompt-token denominators, separately by provider.')),
      h('p', null, t('Request and turn scopes include attributable attempts only. Unlinked memory, steward, checkpoint, handoff and child overhead remain in Session or Bot totals. Scopes overlap; do not add them together.')),
      h('p', null, t('Tokens and attempts only. Cache efficiency is not task success; no cost, timing or native-DSH effectiveness comparison is inferred.'))))
}

// The snapshot key blocks even one rendered frame of another Bot's private figures.
// Reads refresh derived accounting only; no timer performs a model call or checkpoint.
export function AdvancedSettings({ bot, roster, actions, save, Card, Row, SwitchRow }) {
  const sessionId = bot.sessionId ?? bot.id
  const key = `${bot.id}:${sessionId}`
  const [snapshot, setSnapshot] = useState(null)
  const [refresh, setRefresh] = useState(0)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [confirmFresh, setConfirmFresh] = useState(false)
  const reading = useRef(null)
  useEffect(() => {
    setError(''); setConfirmFresh(false)
    if (bot.advanced !== true) return undefined
    let current = true
    let sequence = 0
    const read = () => {
      // Slow ledger scans never accumulate overlapping polls or a timer backlog.
      if (reading.current !== null) return
      const request = ++sequence
      const job = Promise.resolve()
        .then(() => Promise.all([actions.contextStatus(bot.id), actions.usageStats(bot.id, sessionId), actions.memoryReviewStatus(bot.id)]))
        .then(([context, stats, memory]) => {
          if (current && request === sequence) { setSnapshot({ key, context, stats, memory }); setError('') }
        }, failure => { if (current && request === sequence) setError(failure?.message ?? String(failure)) })
        .finally(() => { if (reading.current === job) reading.current = null })
      reading.current = job
    }
    // A Bot/part switch waits for the previous read, then only the current effect
    // may start one replacement; ordinary timer ticks are skipped while busy.
    if (reading.current) void reading.current.then(() => { if (current) read() })
    else read()
    const timer = setInterval(read, 5000)
    return () => { current = false; clearInterval(timer) }
  }, [key, bot.advanced, bot.contextCheckRatio, bot.contextRecentTokens, bot.memoryReview, bot.memoryTidy, refresh])
  const shown = snapshot?.key === key ? snapshot : null
  const context = shown?.context
  const memory = shown?.memory
  const readOnly = Boolean(roster.readOnly) || context?.readOnly === true
  const mutate = async operation => {
    setPending(true); setError('')
    try { await operation(); setConfirmFresh(false); setRefresh(value => value + 1) }
    catch (failure) { setError(failure?.message ?? String(failure)) }
    finally { setPending(false) }
  }
  const disabled = pending || readOnly || !context
  return h('div', { className: 'bt-advanced' },
    h(Card, { title: t('Advanced') }, h(SwitchRow, { label: t('Advanced Bot'), hint: t('Show supported native DSH controls, Context and Stats for this Bot. This switch changes visibility only, not permissions, model access or context policy.'), on: bot.advanced === true, disabled: Boolean(roster.readOnly), onChange: advanced => save({ advanced }) })),
    bot.advanced !== true ? null : h('div', { className: 'bt-advanced-body' },
      error ? h('p', { role: 'alert', className: 'bt-advanced-error' }, error) : null,
      h(Card, { title: t('Context') },
        h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' }, h('strong', { 'data-context-usage': true }, contextSummary(context)),
          h('span', { className: 'bt-set-hint' }, `${t('Current part')} ${countText(context?.counts?.parts)} · ${t('Checkpoints')} ${countText(context?.counts?.checkpoints)}`),
          h('span', { className: 'bt-set-hint' }, context?.lines ? `${t('Usable window')}: ${countText(context.lines.usable)} · ${t('Check line')}: ${countText(context.lines.check)} · ${t('Hard safety')}: ${countText(context.lines.hard)} (95%)` : t('Effective model window is unavailable until a request header is known.'))),
        h(Row, { label: t('Check at (% usable window)'), hint: t('Per-Bot override. Default 80%; must stay below the protected 95% hard line.') }, h(NumberSetting, { label: t('Check at (% usable window)'), value: (bot.contextCheckRatio ?? context?.policy?.checkRatio ?? 0.8) * 100, min: 0.01, max: 94.99, disabled, onSave: value => save({ contextCheckRatio: value === null ? null : value / 100 }) })),
        h(Row, { label: t('Recent-message carry budget'), hint: t('Token budget for protected recent messages in checkpoints and handoffs; the effective budget is also capped by the check line.') }, h(NumberSetting, { label: t('Recent-message carry budget'), value: bot.contextRecentTokens ?? context?.policy?.recentTokens ?? 16384, min: 1, max: Number.MAX_SAFE_INTEGER, integer: true, disabled, onSave: contextRecentTokens => save({ contextRecentTokens }) })),
        h('div', { className: 'bt-set-row bt-bs-row bt-advanced-actions' },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: () => save({ contextCheckRatio: null, contextRecentTokens: null }) }, t('Use context defaults')),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || !context?.canCheckpoint || context.sessionId !== sessionId, title: context?.checkpointReason ?? undefined, onClick: () => { void mutate(() => actions.checkpointBot(bot.id, sessionId)) } }, t('Checkpoint now')),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || !context || Boolean(context.markers?.checking || context.markers?.condensing || context.markers?.switching) || context.status !== 'idle', onClick: () => { if (!confirmFresh) setConfirmFresh(true); else void mutate(() => actions.freshConversation(bot.id)) } }, confirmFresh ? t('Confirm new part') : t('Start new part'))),
        context?.checkpointReason ? h('p', { className: 'bt-set-hint bt-advanced-note' }, context.checkpointReason) : null,
        h('p', { className: 'bt-set-hint bt-advanced-note' }, confirmFresh ? t('Start new part carries nothing from this part. Earlier history remains searchable. Click Confirm new part to continue.') : t('Checkpoint now condenses this part while keeping protected recent messages. Start new part is separate and carries nothing. Native manual compaction is unavailable for Bot-managed Sessions.'))),
      h(Card, { title: t('Memory review') },
        h(SwitchRow, { label: t('Automatic memory review'), hint: t('Reviews this Bot’s own chat after idle turns. Independent of context compaction; no fixed ordering is promised.'), on: memory?.enabled === true, disabled: disabled || !memory?.allowed, onChange: memoryReview => save({ memoryReview }) }),
        h('p', { className: 'bt-set-hint bt-advanced-note', role: 'status' }, memoryStatus(memory))),
      h(Card, { title: t('Memory tidy') },
        h(SwitchRow, { label: t('Daily memory tidy'), hint: t('Once a day, when this Bot’s own memory has changed, its model merges repeats, retires what is over and moves details into topics. It uses tokens every day, so it is off until you turn it on. The memory panel can undo the latest tidy.'), on: memory?.tidy?.enabled === true, disabled: disabled || !memory?.tidy?.allowed || memory.tidy.always === true, onChange: memoryTidy => save({ memoryTidy }) }),
        h('p', { className: 'bt-set-hint bt-advanced-note', role: 'status' }, !memory?.tidy ? t('Loading…') : !memory.tidy.allowed ? t('The daily memory tidy is disabled by the host configuration.') : memory.tidy.always ? t('The host configuration runs the daily memory tidy for every memory.') : memory.tidy.enabled ? t('The daily memory tidy is on for this Bot.') : t('The daily memory tidy is off for this Bot.'))),
      h('div', { className: 'bt-advanced-stats-card' },
        h(Card, { title: t('Stats') },
          h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
            h(Statistics, { stats: shown?.stats, action: h('button', {
              type: 'button', className: 'bt-soft bt-soft-sm bt-advanced-refresh', onClick: () => setRefresh(value => value + 1), disabled: pending,
            }, t('Refresh stats')) }))))))
}

export const ADVANCED_SETTINGS_CSS = `
.bt-advanced,.bt-advanced-body{display:flex;flex-direction:column;gap:18px;min-width:0}
.bt-advanced-actions{gap:8px;flex-wrap:wrap}.bt-advanced-note{margin:0;padding:10px 14px}
.bt-advanced-error{color:var(--st-bad-strong,var(--bt-danger));font-size:13px}
.bt-advanced-stats-card,.bt-advanced-stats-card *{box-sizing:border-box}
.bt-advanced-stats-card .bt-set-section{gap:0}
.bt-advanced-stats-card .bt-set-section>h3{padding:0;margin:0 0 12px;font:var(--bt-weight-strong,469) 23px/1.14 var(--bt-head-font,var(--bt-font));letter-spacing:-.016em;color:var(--bt-ink)}
.bt-advanced-stats-card .bt-set-card{border-inline:0;border-radius:0;border-block:1px solid var(--st-line-2,var(--bt-line-2,var(--bt-line)));background:var(--st-paper,var(--bt-card));box-shadow:none;padding-bottom:13px}
.bt-advanced-stats-card .bt-set-row{padding:0;border-radius:0;gap:0}
.bt-advanced-stats-card .bt-advanced-stats{width:100%;min-width:0}
.bt-advanced-stats-card .bt-advanced-stats-tools{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;padding:10px 12px;background:var(--st-raised,var(--bt-main));border-bottom:1px solid var(--st-line,var(--bt-line))}
.bt-advanced-stats-card .bt-advanced-select{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0;font-size:14px;color:var(--bt-ink)}
.bt-advanced-stats-card .bt-advanced-select select{max-width:100%;min-height:34px;padding:4px 8px;border:1px solid var(--st-line-2,var(--bt-line-2,var(--bt-line)));border-radius:var(--st-r-seg,8px);background:var(--st-paper,var(--bt-card));color:var(--bt-ink);font:var(--bt-weight-strong,469) 14px/1.48 var(--bt-head-font,var(--bt-font))}
.bt-advanced-stats-card .bt-advanced-refresh.bt-soft{min-height:34px;height:auto;padding:4px 9px;border-radius:999px;border:1px solid var(--st-line,var(--bt-line));background:var(--st-raised,var(--bt-main));box-shadow:none;color:var(--bt-ink);font:var(--bt-weight-strong,469) 14px/1.48 var(--bt-head-font,var(--bt-font))}
.bt-advanced-stats-card .bt-advanced-refresh.bt-soft:hover:not(:disabled){background:var(--bt-hover);box-shadow:none;transform:none}
.bt-advanced-stats-card .bt-advanced-refresh.bt-soft:disabled{opacity:.62;cursor:wait}
.bt-advanced-stats-card .bt-advanced-coverage{margin:0;padding:9px 12px;font-size:13px;color:var(--st-warn,var(--bt-star))}
.bt-advanced-stats-card .bt-advanced-empty{margin:0;padding:12px;font-size:14px;color:var(--bt-us-muted,color-mix(in srgb,var(--bt-ink) 72%,transparent));border-bottom:1px solid var(--st-line,var(--bt-line))}
.bt-advanced-stats-card .bt-advanced-table{overflow-x:auto;min-width:0}
.bt-advanced-stats-card table{border-collapse:collapse;width:100%;font-size:13px;font-variant-numeric:tabular-nums}
.bt-advanced-stats-card .bt-advanced-table :is(th,td){padding:9px;white-space:nowrap;text-align:right;border-bottom:1px solid var(--st-line,var(--bt-line))}
.bt-advanced-stats-card .bt-advanced-table th:first-child{text-align:left;padding-left:12px}
.bt-advanced-stats-card .bt-advanced-table thead th{font-weight:var(--bt-weight-title,536)}
.bt-advanced-stats-card .bt-advanced-table tbody tr:first-child{background:var(--st-raised,var(--bt-main))}
.bt-advanced-stats-card td[data-unknown]{color:color-mix(in srgb,var(--bt-ink) 72%,transparent)}
.bt-advanced-stats-card .bt-advanced-providers{display:grid;gap:6px;padding:9px 12px;border-bottom:1px solid var(--st-line,var(--bt-line))}
.bt-advanced-stats-card .bt-advanced-provider{display:flex;align-items:baseline;gap:12px;font-size:13px}
.bt-advanced-stats-card .bt-advanced-provider strong{min-width:86px;flex:none;font-family:var(--bt-head-font,var(--bt-font));font-weight:var(--bt-weight-strong,469)}
.bt-advanced-stats-card .bt-advanced-notes{display:grid;gap:10px;padding:9px 12px;font-size:13px;color:color-mix(in srgb,var(--bt-ink) 72%,transparent)}
.bt-advanced-stats-card .bt-advanced-notes p{margin:0}
`
