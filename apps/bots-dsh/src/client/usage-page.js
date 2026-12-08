import { createElement as h, startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { colorOf, MAIN_LOOK } from './characters.js'
import { inkFill, paintCss } from './inks.js'
import { BotAvatar, BotMark, catalogueLookOf, RoomAvatar } from './mark.js'
import { CalendarIcon, ChatsIcon, ChevronLeftIcon, ChevronRightIcon } from './icons.js'
import { reducedMotion } from './motion.js'
import { dateLocale, t } from './i18n.js'
import { TITLE_HEADER_CSS } from './title-header.js'
import { CALLS, DAY_MS, HOUR, HOUR_MS, KIND, MODEL, OWNER, RANGES, compact, counted, dayKey, hourMs, laneSums, mondayOf, partsOf, percent, spanRange, summarize, tokensOf, tokensUnreported, unreportedOf } from './usage-data.js'

// Usage page: the host's ledger as hourly rows, summed here by hour, day, week, or
// month, over a preset range or days picked on a calendar. The overview stacks the
// chart by Bot or by model and ranks both; a Bot, a group chat, the other sessions, or
// a model opens on its own (the settings route's id is `owner:<key>` or
// `model:<key>`), with its tokens split by kind.

const HEAT_WEEKS = 53
const TOP_SERIES = 7

const rangeLabel = id => ({ '24h': t('24 hours'), '7d': t('7 days'), '30d': t('30 days'), '12w': t('12 weeks'), '12m': t('12 months') })[id]
const unitLabel = unit => ({ hour: t('Per hour'), day: t('Per day'), week: t('Per week'), month: t('Per month') })[unit]
const MODEL_INKS = ['deepseek', 'tangerine', 'green', 'violet', 'sky', 'rose', 'yellow', 'cyan', 'magenta', 'brown']
const REST = 'var(--bt-us-rest)'
const MORE = 'var(--bt-us-more)'

function seriesColorOf(kind, face, rank) {
  if (kind === 'bot') return { paint: paintCss(face), solid: inkFill(face) }
  const paint = kind === 'more' ? MORE
    : kind === 'model' && rank !== undefined ? inkFill(MODEL_INKS[rank % MODEL_INKS.length])
    : REST
  return { paint, solid: paint }
}

const flag = on => on ? '' : undefined
const paintStyle = ({ paint, solid }) => ({ '--paint': paint, '--paint-solid': solid })
const emptySum = { total: 0, calls: 0, unreported: 0 }
const noRange = () => t('Nothing in this range.')

const full = count => new Intl.NumberFormat(dateLocale()).format(Math.round(count))

const dates = options => new Intl.DateTimeFormat(dateLocale(), { timeZone: 'UTC', ...options })
const hourText = ms => `${String(new Date(ms).getUTCHours()).padStart(2, '0')}:00`
const yearOf = ms => new Date(ms).getUTCFullYear()
// Day keys `from` to `to` as one short phrase, with the year only when it is not this one.
function spanText(from, to) {
  const start = hourMs(from)
  const end = hourMs(to)
  const year = new Date().getFullYear()
  const format = dates(yearOf(start) !== year || yearOf(end) !== year ? { year: 'numeric', month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric' })
  // Not formatRange: in Chinese it falls back to numbers like 10/1 – 10/9.
  return from === to ? format.format(start) : `${format.format(start)} – ${format.format(end)}`
}
const daysText = count => (count === 1 ? t('1 day') : t('{count} days', { count }))
const lastText = range => (range.from ? spanText(range.from, range.to) : t('Last {range}', { range: rangeLabel(range.id) }))
function compareText(range) {
  if (!range.from) return t('Compared with the {range} before', { range: rangeLabel(range.id) })
  return range.days === 1 ? t('Compared with the day before') : t('Compared with the {count} days before', { count: range.days })
}

function tickOf(range, bucket) {
  if (range.unit === 'hour') {
    // Over two picked days, midnight names its day.
    return range.days > 1 && new Date(bucket.start).getUTCHours() === 0 ? dates({ month: 'numeric', day: 'numeric' }).format(bucket.start) : hourText(bucket.start)
  }
  if (range.unit === 'month') return dates({ month: 'short' }).format(bucket.start)
  return dates({ month: 'numeric', day: 'numeric' }).format(bucket.start)
}
function titleOf(range, bucket) {
  if (range.unit === 'hour') return `${dates({ month: 'short', day: 'numeric' }).format(bucket.start)} ${hourText(bucket.start)}–${hourText(bucket.start + HOUR_MS)}`
  if (range.unit === 'day') return dates({ month: 'long', day: 'numeric', weekday: 'short' }).format(bucket.start)
  if (range.unit === 'week') return spanText(dayKey(bucket.start), dayKey((bucket.end ?? bucket.start + 7 * DAY_MS) - DAY_MS))
  // A picked span can cut its first or last month short.
  if (bucket.end && (new Date(bucket.start).getUTCDate() !== 1 || new Date(bucket.end).getUTCDate() !== 1)) return spanText(dayKey(bucket.start), dayKey(bucket.end - DAY_MS))
  return dates({ year: 'numeric', month: 'long' }).format(bucket.start)
}

// The number eases to each new value.
function useTween(value) {
  const [shown, setShown] = useState(0)
  const from = useRef(0)
  useEffect(() => {
    if (reducedMotion() || globalThis.document?.body?.dataset?.btMotion === 'quiet' || typeof requestAnimationFrame !== 'function') {
      from.current = value
      setShown(value)
      return undefined
    }
    const begin = from.current
    const started = performance.now()
    let frame
    const step = (now) => {
      const progress = Math.min(1, (now - started) / 650)
      from.current = begin + (value - begin) * (1 - (1 - progress) ** 3)
      setShown(from.current)
      if (progress < 1) frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [value])
  return shown
}

const glyphBox = (size, icon) => h('span', { className: 'bt-us-glyph', style: { width: size, height: size } }, h(icon))
function ModelGlyph({ name, size }) {
  return h('span', { className: 'bt-us-model', 'aria-hidden': true, style: { width: size, height: size } },
    (name.match(/[\p{L}\p{N}]/u)?.[0] ?? '?').toUpperCase())
}

// A Bot shows in its own color and character; a group chat and the other sessions in gray.
function ownerFace(owner, roster) {
  if (owner.kind === 'bot') {
    const current = roster.byId[owner.id]
    const bot = current ?? { id: owner.id, name: owner.name }
    const look = current ? undefined : catalogueLookOf(bot)
    const name = bot.name || owner.name || t('Deleted Bot')
    const role = bot.role?.trim() ?? ''
    return {
      kind: 'bot', name, sub: owner.deleted ? t('Deleted') : role.toLowerCase() === name.toLowerCase() ? '' : role,
      ...seriesColorOf('bot', colorOf(bot)), glyph: size => h(BotAvatar, { bot, look, size, badge: false, live: false }),
    }
  }
  if (owner.kind === 'room') {
    const room = roster.roomsById[owner.id]
    return {
      kind: 'room', name: owner.name || t('Deleted group chat'), sub: owner.deleted ? t('Deleted') : t('Group chat'),
      ...seriesColorOf(owner.kind), glyph: size => (room ? h(RoomAvatar, { room, roster, size }) : glyphBox(size, ChatsIcon)),
    }
  }
  if (owner.kind === 'agent') {
    return {
      kind: 'agent', name: t('Tasks'), sub: owner.deleted ? t('Deleted') : '',
      ...seriesColorOf(owner.kind), glyph: size => glyphBox(size, ChatsIcon),
    }
  }
  return { kind: 'other', name: t('Other'), sub: '', ...seriesColorOf(owner.kind), glyph: size => glyphBox(size, ChatsIcon) }
}

function kindLabel(kind, botFocus) {
  const labels = { chat: botFocus ? t('Own chat') : t('Conversations'), group: t('Group chats'), compaction: t('Compaction and handoff'), image: t('Image reading'), memory: t('Memory'), 'session-title': t('Titles'), btw: t('Side chat'), side: t('Side chat'), other: t('Other') }
  return labels[kind] ?? kind
}

// Prompts with no token counts (an ACP agent whose numbers are not per prompt, a prompt that
// sent none or not all of them) count, but their tokens are in no total (#2229).
const unreportedText = count => (count === 1
  ? t('1 call has no token counts; its tokens are not in these totals.')
  : t('{count} calls have no token counts; their tokens are not in these totals.', { count: full(count) }))
// A hover's calls are the rows its sum holds: each attempt, and each earlier prompt of an ACP
// turn, so a count of calls without token counts is never more than the calls it is part of.
const callsOf = sum => sum.calls + (sum.parts ?? 0)
const callsText = sum => (callsOf(sum) === 1 ? t('{tokens} tokens · 1 call', { tokens: full(sum.total) }) : t('{tokens} tokens · {calls} calls', { tokens: full(sum.total), calls: full(callsOf(sum)) }))
const missingText = count => (count === 1 ? t('1 call without token counts') : t('{count} calls without token counts', { count: full(count) }))
// A sum's tokens in words when some of its calls have no token counts, so a hover never
// reads "0 tokens" for them; null when every prompt has its counts.
const unreportedTokensText = sum => (!(sum.unreported > 0) ? null
  : tokensUnreported(sum) ? (callsOf(sum) === 1 ? t('Tokens not reported · 1 call') : t('Tokens not reported · {calls} calls', { calls: full(callsOf(sum)) }))
    : `${callsText(sum)} · ${missingText(sum.unreported)}`)
const tokensTip = (sum = { total: 0, calls: 0, unreported: 0 }) => unreportedTokensText(sum) ?? t('{count} tokens', { count: full(sum.total) })

const callCount = sum => callsOf(sum) === 1 ? t('1 call') : t('{count} calls', { count: full(callsOf(sum)) })

function Tabs({ label, value, options, onChange, boxRef, picking }) {
  return h('div', { ref: boxRef, className: `bt-us-tabs${boxRef ? '' : ' bt-us-by'}`, role: 'group', 'aria-label': label },
    options.map(([id, text, icon]) => h('button', {
      key: id, type: 'button', 'aria-pressed': value === id, onClick: () => onChange(id),
      ...(id === 'custom' ? { 'aria-haspopup': 'dialog', 'aria-expanded': picking } : {}),
    }, icon ? h(icon) : null, text)))
}

function Stats({ range, total, previous }) {
  const shown = useTween(total.total)
  const missing = tokensUnreported(total)
  const change = !missing && previous > 0 ? Math.round((total.total - previous) / previous * 100) : null
  const compare = change === null ? '' : compareText(range)
  const cell = (label, value) => h('div', { className: 'bt-us-stat' },
    h('span', { className: 'bt-us-stat-label' }, label), h('strong', { className: 'bt-us-stat-value' }, value))
  return h('div', { className: 'bt-us-head' },
    h('div', { className: 'bt-us-stats' },
      h('div', { className: 'bt-us-stat bt-us-stat-main' },
        h('div', { className: 'bt-us-stat-label' }, lastText(range)),
        h('div', { className: 'bt-us-stat-value' },
          h('strong', { className: 'bt-us-hero-num', 'data-missing': flag(missing), title: missing ? t('Not reported') : full(total.total) },
            missing ? t('Not reported') : compact(shown)),
          missing ? null : h('span', null, t('tokens')),
          change === null ? null : h('span', {
            className: 'bt-us-delta', tabIndex: 0, title: compare,
            'aria-label': change >= 0 ? t('Up {percent}%. {compare}', { percent: change, compare })
              : t('Down {percent}%. {compare}', { percent: -change, compare }),
          }, `${change >= 0 ? '↑' : '↓'} ${Math.abs(change)}%`))),
      cell(t('Output'), missing ? t('Not reported') : compact(total.output)),
      cell(t('Attempts'), full(total.calls))),
    h('div', { className: 'bt-us-accounting' },
      total.unreported > 0 ? h('p', { className: 'bt-us-missing' }, h('i', { 'aria-hidden': true }), unreportedText(total.unreported)) : null,
      h('p', null, h('strong', null, t('Cache reporting')), ` · ${t('Unknown')}`),
      h('p', null, t('Legacy aggregates may omit provider fields. Use Bot Advanced Stats for compatible cache ratios and coverage.'))))
}

// One Bot, group chat, or model: its face inside a ring as long as its share of the range.
function Profile({ face, share, range, total }) {
  const copy = tokensUnreported(total) ? tokensTip(total) : range.from
    ? t('{share}% of all usage from {span}', { share: percent(share, 1), span: spanText(range.from, range.to) })
    : t('{share}% of all usage in the last {range}', { share: percent(share, 1), range: rangeLabel(range.id) })
  return h('div', { className: 'bt-us-profile', style: paintStyle(face) },
    h('div', { className: 'bt-us-ring', style: { '--paint': face.solid, '--share': `${share * 100}%` } },
      h('div', { className: 'bt-us-ring-face' }, face.glyph(48))),
    h('div', null,
      h('h2', null, face.name),
      face.sub ? h('p', null, face.sub) : null,
      h('p', { className: 'bt-us-profile-share' }, copy)))
}

const monthOf = ms => Date.UTC(yearOf(ms), new Date(ms).getUTCMonth(), 1)
const addMonths = (ms, count) => Date.UTC(yearOf(ms), new Date(ms).getUTCMonth() + count, 1)
const dayFormat = () => dates({ month: 'long', day: 'numeric', weekday: 'short' }).format

// Two months of days. The first press picks one end of the span, the second the other.
function SpanPicker({ span, today, oldest, active, near, onPick, onClose }) {
  const box = useRef(null)
  const todayMs = hourMs(today)
  const thisMonth = monthOf(todayMs)
  const [right, setRight] = useState(() => Math.max(addMonths(oldest, 1), monthOf(hourMs(span?.to ?? today))))
  const [anchor, setAnchor] = useState(null)
  const [hover, setHover] = useState(null)
  useEffect(() => {
    box.current?.focus()
    const focusCustom = () => near.current?.querySelector('[aria-haspopup=dialog]')?.focus()
    const onDown = event => {
      if (![box, near].some(ref => ref.current?.contains(event.target))) onClose()
    }
    const onKey = event => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onClose()
      focusCustom()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey, true) }
  }, [near, onClose])

  const press = key => {
    if (anchor) {
      const [from, to] = [anchor, key].sort()
      onPick(from, to)
    } else {
      setAnchor(key)
      setHover(key)
    }
  }
  const preview = anchor ? [anchor, hover ?? anchor].sort() : span ? [span.from, span.to] : null
  const weekdays = useMemo(() => Array.from({ length: 7 }, (_, at) => dates({ weekday: 'narrow' }).format(Date.UTC(2024, 0, 1 + at))), [])
  const dateText = dayFormat()
  const month = start => {
    const length = (addMonths(start, 1) - start) / DAY_MS
    const lead = (new Date(start).getUTCDay() + 6) % 7
    return h('section', { key: start, className: 'bt-us-month' },
      h('h3', null, dates({ year: 'numeric', month: 'long' }).format(start)),
      h('div', { className: 'bt-us-days' },
        weekdays.map((name, at) => h('span', { key: `w${at}`, 'aria-hidden': true }, name)),
        Array.from({ length: lead }, (_, at) => h('span', { key: `b${at}` })),
        Array.from({ length }, (_, at) => {
          const ms = start + at * DAY_MS
          const key = dayKey(ms)
          return h('button', {
            key, type: 'button', className: 'bt-us-day', disabled: ms > todayMs,
            'aria-label': dateText(ms), 'aria-current': key === today ? 'date' : undefined,
            'aria-pressed': Boolean(span && span.from <= key && key <= span.to),
            'data-preview': flag(anchor && preview[0] <= key && key <= preview[1]), 'data-has': flag(active.has(key)),
            onMouseEnter: () => setHover(key), onFocus: () => setHover(key), onClick: () => press(key),
          }, at + 1)
        })))
  }
  const shortcuts = [
    [t('This month'), dayKey(thisMonth), today],
    [t('Last month'), dayKey(addMonths(thisMonth, -1)), dayKey(thisMonth - DAY_MS)],
    [t('This year'), `${today.slice(0, 4)}-01-01`, today],
  ]
  const move = (step, event) => {
    const next = addMonths(right, step)
    if (step < 0 ? addMonths(next, -1) <= oldest : next >= thisMonth) box.current?.focus()
    else event.currentTarget.focus()
    setRight(next)
  }
  return h('section', { ref: box, className: 'bt-us-pick', role: 'dialog', tabIndex: -1, 'aria-label': t('Custom range') },
    h('div', { className: 'bt-us-pick-top' },
      h('div', { className: 'bt-us-pick-quick' },
        shortcuts.map(([label, from, to]) => h('button', { key: label, type: 'button', onClick: () => onPick(from, to) }, label))),
      h('div', { className: 'bt-us-pick-nav' },
        h('button', { type: 'button', className: 'bt-us-month-nav', 'aria-label': t('Previous month'), disabled: addMonths(right, -1) <= oldest, onClick: event => move(-1, event) }, h(ChevronLeftIcon)),
        h('button', { type: 'button', className: 'bt-us-month-nav', 'aria-label': t('Next month'), disabled: right >= thisMonth, onClick: event => move(1, event) }, h(ChevronRightIcon)))),
    h('div', { className: 'bt-us-pick-months' }, month(addMonths(right, -1)), month(right)),
    h('footer', { className: 'bt-us-pick-foot', 'aria-live': 'polite' },
      h('strong', null, anchor ? t('Pick the last day') : t('Pick the first day')),
      h('span', null, preview ? `${spanText(...preview)} · ${daysText(spanRange(...preview).days)}` : '')))
}

function moveInspection(event, step = 1) {
  const { key, currentTarget: target } = event
  const deltas = step === 7 ? { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 } : { ArrowLeft: -1, ArrowRight: 1 }
  if (key !== 'Home' && key !== 'End' && !Object.hasOwn(deltas, key)) return
  const peers = [...target.parentElement.querySelectorAll('[data-pos]')]
  const next = key === 'Home' ? peers[0] : key === 'End' ? peers.at(-1)
    : peers.find(peer => Number(peer.dataset.pos) === Number(target.dataset.pos) + deltas[key])
  if (!next) return
  peers.find(peer => peer.tabIndex === 0)?.setAttribute('tabindex', '-1')
  next.tabIndex = 0
  next.focus()
  event.preventDefault()
}

function measureChart(part) {
  const calls = tokensUnreported(part.total)
  const valueOf = bucket => calls ? callsOf(bucket.sum) : bucket.sum.total
  const max = Math.max(0, ...part.buckets.map(valueOf))
  const step = max > 0 ? 10 ** Math.floor(Math.log10(max)) : 1
  const top = calls ? Math.max(1, max) : [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map(n => n * step).find(n => n >= max) ?? max
  const labels = calls ? [top, ...(top > 1 ? [Math.floor(top / 2)] : []), 0] : max > 1 ? [top, top / 2, 0] : max > 0 ? [top, 0] : [0]
  return { calls, valueOf, top, labels }
}

const swatch = paint => h('i', { className: 'bt-us-dot', 'aria-hidden': true, style: { '--paint': paint } })
const stub = sum => h('span', { className: sum.unreported ? 'bt-us-stub bt-us-hatched' : 'bt-us-stub' })

function Inspector({ part, columns, active, laneTotals }) {
  const column = active && columns[active.index]
  let contents = counted(part.total) ? '' : noRange()
  if (column) {
    const sum = active.lane === null ? column.sum : laneTotals.get(active.lane)?.[active.index] ?? emptySum
    const parts = active.lane === null ? column.parts.filter(piece => piece.value > 0).sort((a, b) => b.value - a.value) : []
    contents = [
      h('div', { key: 'head', className: 'bt-us-tip-head' },
        h('strong', null, column.title), h('span', { className: 'bt-us-tip-total' }, tokensTip(sum))),
      parts.length > 0 ? h('div', { key: 'parts', className: 'bt-us-tip-parts' },
        parts.map(piece => h('span', { key: piece.key }, swatch(piece.paint), piece.name, h('strong', null, compact(piece.value))))) : null,
    ]
  }
  return h('div', { className: 'bt-us-tip', 'aria-live': 'polite', 'data-active': flag(column) }, contents)
}

function Chart({ range, part, columns, face, by, onBy, active, inspect, laneTotals, highlight, plotKey }) {
  const { calls, valueOf, top, labels } = measureChart(part)
  const title = calls ? t('Calls') : t('Tokens over time')
  const last = columns.length - 1
  return h('div', { className: 'bt-us-chart' },
    h('div', { className: 'bt-us-chart-copy' },
      h('div', { className: 'bt-us-chart-title' }, h('h2', null, title), h('span', null, unitLabel(range.unit))),
      face ? null : h(Tabs, { label: t('Group usage by'), value: by, onChange: onBy, options: [['bot', t('By Bot')], ['model', t('By model')]] }),
      h(Inspector, { part, columns, active, laneTotals })),
    h('div', { key: plotKey, className: 'bt-us-plot', 'data-calls': flag(calls), style: { '--n': columns.length } },
      h('div', { className: 'bt-us-yaxis', 'aria-hidden': true },
        labels.map(value => h('span', { key: value, style: { '--y': `${value / top * 100}%` } }, calls ? full(value) : compact(value)))),
      h('div', { className: 'bt-us-cols', role: 'group', 'aria-label': title },
        columns.map((column, index) => {
          const value = valueOf(column)
          const segments = calls ? [{ key: 'calls', paint: face?.paint ?? 'var(--st-warn,var(--bt-star))', value }] : column.segments
          return h('button', {
            key: column.key, type: 'button', className: 'bt-us-col', 'data-lit': flag(active?.index === index),
            'aria-label': `${column.title} · ${tokensTip(column.sum)}`, ...inspect(index, null),
          }, value > 0 ? h('span', { className: 'bt-us-stack', style: { '--height': `${value / top * 100}%` } },
            segments.filter(piece => piece.value > 0).map(piece => h('i', {
              key: piece.key, 'data-track': piece.track, 'data-dim': flag(piece.track && highlight && highlight !== piece.track),
              style: { '--paint': piece.paint, '--amount': `${piece.value / value * 100}%` },
            }))) : stub(column.sum))
        })),
      h('div', { className: 'bt-us-ticks', 'aria-hidden': true },
        columns.map((column, index) => (range.from ? index : last - index) % range.stride === 0
          ? h('span', { key: column.key, 'data-now': flag(index === last && !range.from), style: { gridColumn: index + 1 } }, column.tick)
          : null))))
}

function Row({ glyph, name, sub, sum, whole, colors, flat, onClick, onHighlight }) {
  const unreported = tokensUnreported(sum)
  const clearHighlight = () => onHighlight?.(false)
  return h(onClick ? 'button' : 'div', {
    className: 'bt-us-row', 'data-flat': flag(flat), style: paintStyle(colors),
    title: unreportedTokensText(sum) ?? callsText(sum),
    ...(onClick ? {
      type: 'button', onClick, onMouseEnter: () => onHighlight?.(true), onFocus: () => onHighlight?.(true),
      onMouseLeave: event => { if (!event.currentTarget.matches(':focus-visible')) clearHighlight() },
      onBlur: clearHighlight,
    } : {}),
  },
  h('span', { className: 'bt-us-row-id' },
    glyph ? h('span', { className: 'bt-us-row-glyph' }, glyph) : null,
    h('span', null, h('strong', { className: 'bt-us-row-name' }, name),
      sub ? h('small', { className: 'bt-us-row-sub' }, sub) : null)),
  h('span', { className: 'bt-us-row-num', 'data-unreported': flag(unreported) },
    h('strong', null, unreported ? t('Not reported') : compact(sum.total)),
    h('small', null, unreported ? callCount(sum) : `${percent(sum.total, whole)}%`)),
  flat && !unreported ? h('span', { className: 'bt-us-track', 'aria-hidden': true },
    h('span', { style: { '--fill': `${whole > 0 ? sum.total / whole * 100 : 0}%` } })) : null)
}

function LaneRow({ columns, sums, active, inspect, lane, inSeries, plotKey, ...row }) {
  const peak = Math.max(1, ...sums.map(sum => sum.total))
  return h('div', { className: 'bt-us-line', 'data-series': flag(inSeries) },
    h(Row, row),
    h('div', { key: plotKey, className: 'bt-us-lane', role: 'group', 'aria-label': row.name, style: { ...paintStyle(row.colors), '--n': columns.length } },
      columns.map((column, index) => {
        const sum = sums[index]
        return h('button', {
          key: column.key, type: 'button', className: 'bt-us-lane-cell', 'data-lit': flag(active?.index === index),
          'aria-label': `${column.title} · ${tokensTip(sum)}`, ...inspect(index, lane),
        },
        sum.total > 0 ? h('i', { className: 'bt-us-lane-bar', style: { '--height': `${sum.total / peak * 100}%` } }) : stub(sum),
        sum.total > 0 && sum.unreported > 0 ? h('i', { className: 'bt-us-lane-mark' }) : null)
      })))
}

function ListCard({ title, count, flat, children }) {
  return h('section', { className: `bt-us-card ${flat ? 'bt-us-secondary' : 'bt-us-lanes'}` },
    h('div', { className: 'bt-us-card-head' }, h('h3', null, title, count === undefined ? null : h('span', null, count))),
    flat ? h('div', { className: 'bt-us-secondary-grid' }, children) : children)
}

function Heat({ view, days, solid }) {
  const [hover, setHover] = useState(null)
  const [focused, setFocused] = useState(null)
  const [pinned, setPinned] = useState(null)
  const scroller = useRef(null)
  useEffect(() => {
    if (scroller.current) scroller.current.scrollLeft = scroller.current.scrollWidth
  }, [view])
  const today = hourMs(view.now.slice(0, 10))
  const first = mondayOf(today) - (HEAT_WEEKS - 1) * 7 * DAY_MS
  const months = []
  const monthLabel = dates({ month: 'short' })
  const dateText = dayFormat()
  for (let month = monthOf(today); month >= monthOf(first) && months.length < 12; month = addMonths(month, -1)) {
    const column = 1 + Math.floor((Math.max(first, mondayOf(month)) - first) / (7 * DAY_MS))
    months.push(h('span', { key: month, style: { gridColumn: `${column} / span 3` } }, monthLabel.format(month)))
  }
  const daily = Array.from({ length: HEAT_WEEKS * 7 }, (_, index) => days.get(dayKey(first + index * DAY_MS)) ?? emptySum)
  const most = Math.max(1, ...daily.map(sum => sum.total))
  const active = daily.filter(counted).length
  const selected = hover ?? focused ?? pinned
  return h('section', { className: 'bt-us-heat', style: { '--paint-solid': solid } },
    h('div', { className: 'bt-us-heat-label' }, h('h2', null, t('Activity')),
      h('p', { className: 'bt-us-head-note' }, active === 1 ? t('Active on 1 day in the last year') : t('Active on {count} days in the last year', { count: active })),
      h('div', { className: 'bt-us-day-tip', 'aria-live': 'polite' },
        selected === null ? null : h('strong', { className: 'bt-us-tip-total' }, `${dateText(selected)} · ${tokensTip(days.get(dayKey(selected)))}`)),
      h('div', { className: 'bt-us-heat-legend' }, h('span', null, t('Light')),
        [1, 2, 3, 4].map(level => h('i', { key: level, className: 'bt-us-cell', 'data-level': level, 'aria-hidden': true })),
        h('span', null, t('Heavy')))),
    h('div', { className: 'bt-us-heat-scroll', ref: scroller },
      h('div', { className: 'bt-us-heat-inner' },
        h('div', { className: 'bt-us-heat-months', 'aria-hidden': true }, months),
        h('div', { className: 'bt-us-heat-grid', role: 'group', 'aria-label': t('Activity') },
          daily.map((sum, index) => {
            const ms = first + index * DAY_MS
            if (ms > today) return h('span', { key: ms, className: 'bt-us-cell', 'data-future': '', 'aria-hidden': true })
            return h('button', {
              key: ms, type: 'button', className: 'bt-us-cell', 'data-pos': index, tabIndex: ms === today ? 0 : -1,
              'data-level': Math.ceil(4 * Math.sqrt(sum.total / most)), 'data-hatched': flag(tokensUnreported(sum)),
              'aria-current': ms === today ? 'date' : undefined, 'aria-label': `${dateText(ms)} · ${tokensTip(sum)}`,
              onMouseEnter: () => setHover(ms), onMouseLeave: () => setHover(null), onFocus: () => setFocused(ms), onBlur: () => setFocused(null),
              onClick: () => setPinned(ms), onKeyDown: event => moveInspection(event, 7),
            })
          })))))
}

function Skeleton() {
  const skel = () => h('i', { className: 'bt-us-skel' })
  return h('div', { className: 'bt-us' },
    h('div', { className: 'bt-us-loading', role: 'status', 'aria-busy': true, 'aria-label': t('Loading…') },
      h('span', { className: 'bt-us-skel bt-us-load-strip' }),
      h('div', { className: 'bt-us-load-figures' }, skel(), skel(), skel()),
      h('div', { className: 'bt-us-sheet' },
        Array.from({ length: 7 }, (_, key) => h('div', { key, className: 'bt-us-load-lane' }, skel(), skel())))))
}

const focusOf = id => (typeof id !== 'string' ? null
  : id.startsWith('model:') ? { kind: 'model', key: id.slice('model:'.length) }
  : id.startsWith('owner:') ? { kind: 'owner', key: id.slice('owner:'.length) }
  : null)

const ownerLane = at => `o${at}`
const modelLane = at => `m${at}`
const kindLane = at => `k${at}`
const isBot = owner => owner?.kind === 'bot' || owner?.kind === 'agent'
const ranked = sums => [...sums].filter(([, sum]) => counted(sum)).sort((a, b) => b[1].total - a[1].total || b[1].calls - a[1].calls)

function shapeUsage(view, range, roster, focusId, by) {
  const focus = focusOf(focusId)
  const faces = view.owners.map(owner => ownerFace(owner, roster))
  // A model keeps its color in every range: colors go by all-time tokens.
  const lifetime = new Map()
  for (const row of view.rows) lifetime.set(row[MODEL], (lifetime.get(row[MODEL]) ?? 0) + tokensOf(row))
  const modelRanks = new Map([...lifetime].sort((a, b) => b[1] - a[1]).map(([model], rank) => [model, rank]))
  const models = view.models.map((model, at) => {
    const name = model.name || model.model || t('Unknown model')
    return { name, sub: model.providerName ?? model.provider, ...seriesColorOf('model', null, modelRanks.get(at)), glyph: size => h(ModelGlyph, { name, size }) }
  })
  const ownerAt = focus?.kind === 'owner' ? view.owners.findIndex(owner => owner.key === focus.key) : -1
  const modelAt = focus?.kind === 'model' ? view.models.findIndex(model => model.key === focus.key) : -1
  const face = ownerAt >= 0 ? faces[ownerAt] : modelAt >= 0 ? models[modelAt] : null
  const keep = ownerAt >= 0 ? row => row[OWNER] === ownerAt : modelAt >= 0 ? row => row[MODEL] === modelAt : () => true
  const all = summarize(view, range, undefined, row => by === 'model' ? modelLane(row[MODEL])
    : isBot(faces[row[OWNER]]) ? ownerLane(row[OWNER]) : 'rest')
  const part = face ? summarize(view, range, keep) : all

  const days = new Map()
  let first = view.now
  for (const row of view.rows) {
    const hour = row[HOUR]
    if (hour < first) first = hour
    if (!keep(row)) continue
    const day = hour.slice(0, 10)
    const sum = days.get(day) ?? { ...emptySum, parts: 0 }
    sum.total += tokensOf(row)
    sum.calls += row[CALLS]
    sum.unreported += unreportedOf(row)
    sum.parts += partsOf(row)
    days.set(day, sum)
  }
  const activeDays = new Set([...days].filter(([, sum]) => counted(sum)).map(([day]) => day))
  const oldest = Math.min(monthOf(hourMs(first)), addMonths(monthOf(hourMs(view.now)), -12))

  const owners = ranked(part.owners)
  const bots = owners.filter(([at]) => isBot(faces[at]))
  const rest = owners.filter(([at]) => !isBot(faces[at]))
  const usedModels = ranked(part.models)
  const kinds = ranked(part.kinds)
  const series = []
  if (!face) {
    const byModel = by === 'model'
    const charted = (byModel ? usedModels : bots).filter(([, sum]) => sum.total > 0)
    for (const [at] of charted.slice(0, TOP_SERIES)) {
      const track = byModel ? modelLane(at) : ownerLane(at)
      const entry = byModel ? models[at] : faces[at]
      series.push({ key: track, name: entry.name, paint: entry.paint, track })
    }
    if (charted.length > TOP_SERIES) series.push({ key: 'more', name: byModel ? t('More models') : t('More Bots'), ...seriesColorOf('more') })
    if (!byModel && rest.some(([, sum]) => sum.total > 0)) series.push({ key: 'rest', name: t('Other'), ...seriesColorOf('other') })
  }
  const seriesKeys = new Set(series.filter(entry => entry.track).map(entry => entry.track))
  const columns = part.buckets.map(bucket => {
    const segments = face ? [{ key: 'all', paint: face.paint, value: bucket.sum.total }] : series.map(entry => ({
      ...entry, value: entry.key === 'more'
        ? [...bucket.stacks].filter(([key]) => key !== 'rest' && !seriesKeys.has(key)).reduce((sum, [, value]) => sum + value, 0)
        : bucket.stacks.get(entry.key) ?? 0,
    }))
    const parts = face ? [
      { key: 'output', name: t('Output'), paint: face.solid, value: bucket.sum.output },
      { key: 'input', name: t('Input'), paint: `color-mix(in srgb,${face.solid} 65%,var(--st-paper,var(--bt-card)))`, value: bucket.sum.input },
      { key: 'cacheRead', name: t('Cache hit'), paint: `color-mix(in srgb,${face.solid} 42%,var(--st-paper,var(--bt-card)))`, value: bucket.sum.cacheRead },
    ] : segments
    return { ...bucket, tick: tickOf(range, bucket), title: titleOf(range, bucket), segments, parts }
  })
  const keysOf = face
    ? row => [ownerAt >= 0 ? modelLane(row[MODEL]) : ownerLane(row[OWNER]), kindLane(row[KIND])]
    : by === 'model' ? row => [modelLane(row[MODEL])] : row => [ownerLane(row[OWNER])]
  const laneTotals = laneSums(view, range, keep, keysOf)
  return { faces, models, ownerAt, face, all, part, series, seriesKeys, columns, laneTotals, owners, bots, rest, usedModels, kinds, days, activeDays, oldest }
}

export function UsagePage({ roster, actions, focusId }) {
  const [view, setView] = useState(null)
  const [error, setError] = useState('')
  const [rangeId, setRangeId] = useState('7d')
  const [span, setSpan] = useState(null)
  const [picking, setPicking] = useState(false)
  const [by, setBy] = useState('bot')
  const [hover, setHover] = useState(null)
  const [focused, setFocused] = useState(null)
  const [pinned, setPinned] = useState(null)
  const [highlight, setHighlight] = useState(null)
  const tabs = useRef(null)
  useEffect(() => {
    let stopped = false
    let timer
    const load = async () => {
      try {
        const value = await actions.usage()
        if (stopped) return
        // A large render: as a transition it yields to the browser while it runs.
        startTransition(() => setView(value))
        setError('')
        // While older chats are still being read, totals catch up quickly.
        timer = setTimeout(load, value.scanning ? 3000 : 20000)
      } catch (failure) {
        if (stopped) return
        setError(failure?.message ?? String(failure))
        timer = setTimeout(load, 10000)
      }
    }
    void load()
    return () => { stopped = true; clearTimeout(timer) }
  }, [])

  const today = view?.now.slice(0, 10)
  const range = useMemo(() => rangeId === 'custom' && span ? spanRange(span.from, span.to)
    : RANGES.find(item => item.id === rangeId), [rangeId, span])
  const shaped = useMemo(() => view ? shapeUsage(view, range, roster, focusId, by) : null, [view, range, roster, focusId, by])
  const root = useRef(null)
  const closePicker = useCallback(() => setPicking(false), [])
  const resetInspection = () => {
    setHover(null)
    setFocused(null)
    setPinned(null)
    setHighlight(null)
  }
  // Both directions of the focus route start at the top.
  useEffect(() => {
    resetInspection()
    closePicker()
    root.current?.closest('.bt-settings-scroll')?.scrollTo?.({ top: 0 })
  }, [focusId, closePicker])

  if (!view) return error ? h('div', { className: 'bt-us' },
    h('div', { className: 'bt-us-error', role: 'alert' }, h('strong', null, error))) : h(Skeleton)
  if (view.rows.length === 0) {
    return h('div', { className: 'bt-us' },
      h('section', { className: 'bt-us-empty' },
        h('div', null, h(BotMark, { look: MAIN_LOOK, size: 56, live: true }),
          h('h2', null, view.scanning ? t('Reading your chats…') : t('No usage yet.'))),
        h('p', null, t('Token usage shows up here after a model is called.'))))
  }

  const { faces, models, ownerAt, face, all, part, series, seriesKeys, columns, laneTotals,
    owners, bots, rest, usedModels, kinds, days, activeDays, oldest } = shaped
  const chooseRange = id => {
    resetInspection()
    if (id === 'custom') {
      if (span) setRangeId('custom')
      setPicking(open => !open)
    } else {
      setRangeId(id)
      closePicker()
    }
  }
  const pickSpan = (from, to) => {
    resetInspection()
    setSpan({ from, to })
    setRangeId('custom')
    closePicker()
    tabs.current?.querySelector('[aria-haspopup=dialog]')?.focus()
  }
  const chooseBy = value => {
    resetInspection()
    setBy(value)
  }
  const inspect = (index, lane) => {
    const hit = { index, lane }
    return {
      'data-pos': index, tabIndex: index === 0 ? 0 : -1,
      onMouseEnter: () => setHover(hit), onMouseLeave: () => setHover(null),
      onFocus: () => setFocused(hit), onBlur: () => setFocused(null),
      onClick: () => setPinned(current => current?.index === index && current?.lane === lane ? null : hit),
      onKeyDown: moveInspection,
    }
  }
  const active = hover ?? focused ?? pinned
  const whole = part.total.total
  const plotKey = `${rangeId}:${range.from ?? ''}:${range.to ?? ''}:${by}`
  const renderRow = (lane, props, flat) => flat ? h(Row, { key: lane, ...props, whole, flat })
    : h(LaneRow, { key: lane, ...props, whole, lane, columns, sums: laneTotals.get(lane), active, inspect, plotKey, inSeries: seriesKeys.has(lane) })
  const hoverSeries = lane => enabled => setHighlight(enabled && seriesKeys.has(lane) ? lane : null)
  const ownerRow = ([at, sum], flat) => {
    const lane = ownerLane(at)
    return renderRow(lane, {
      name: faces[at].name, sub: faces[at].sub, glyph: faces[at].glyph(24), colors: faces[at], sum,
      onClick: () => actions.openSettings('usage', `owner:${view.owners[at].key}`), onHighlight: hoverSeries(lane),
    }, flat)
  }
  const modelRow = ([at, sum], flat) => {
    const lane = modelLane(at)
    return renderRow(lane, {
      name: models[at].name, sub: models[at].sub, glyph: models[at].glyph(24), colors: models[at], sum,
      onClick: () => actions.openSettings('usage', `model:${view.models[at].key}`), onHighlight: hoverSeries(lane),
    }, flat)
  }
  const nothing = h('p', { className: 'bt-us-none' }, noRange())
  const ownerList = ({ flat = false, focus = false } = {}) => h(ListCard, {
    key: 'owners', title: focus ? t('Who used it') : t('Bots'), count: focus ? owners.length : bots.length, flat,
  }, owners.length === 0 ? nothing : focus ? owners.map(entry => ownerRow(entry, flat)) : [
    ...bots.map(entry => ownerRow(entry, flat)),
    bots.length > 0 && rest.length > 0 ? h('div', { key: 'split', className: 'bt-us-split', role: 'separator' }) : null,
    ...rest.map(entry => ownerRow(entry, flat)),
  ])
  const modelList = (flat = false) => h(ListCard, { key: 'models', title: t('Models'), count: usedModels.length, flat },
    usedModels.length > 0 ? usedModels.map(entry => modelRow(entry, flat)) : nothing)
  const kindList = () => h(ListCard, { key: 'kinds', title: t('What for') },
    kinds.length > 0 ? kinds.map(([at, sum]) => renderRow(kindLane(at), {
      name: kindLabel(view.kinds[at], ownerAt >= 0 && isBot(face)), colors: face, sum,
    })) : nothing)
  const lists = face ? [ownerAt >= 0 ? modelList() : ownerList({ focus: true }), kindList()]
    : by === 'model' ? [modelList(), ownerList({ flat: true })] : [ownerList(), modelList(true)]
  const aggregates = series.filter(entry => !entry.track)

  return h('div', { ref: root, className: 'bt-us', key: focusId ?? 'all' },
    h('div', { className: 'bt-us-top' },
      h(Tabs, { label: t('Time range'), value: rangeId, onChange: chooseRange, boxRef: tabs, picking, options: [
        ...RANGES.map(item => [item.id, rangeLabel(item.id)]),
        ['custom', rangeId === 'custom' && span ? spanText(span.from, span.to) : t('Custom'), CalendarIcon],
      ] }),
      view.scanning ? h('p', { className: 'bt-us-note', role: 'status' }, t('Still reading older chats; totals may grow.')) : null),
    face ? h(Profile, { face, range, total: part.total, share: all.total.total > 0 ? whole / all.total.total : 0 }) : null,
    h(Stats, { range, total: part.total, previous: part.previous }),
    h('article', { className: 'bt-us-sheet' },
      error ? h('p', { className: 'bt-us-stale', role: 'alert' }, error) : null,
      picking ? h('div', { className: 'bt-us-drawer' },
        h(SpanPicker, { span, today, oldest, active: activeDays, near: tabs, onPick: pickSpan, onClose: closePicker })) : null,
      h(Chart, { range, part, columns, face, by, onBy: chooseBy, active, inspect, laneTotals, highlight, plotKey }),
      lists,
      aggregates.length > 0 ? h('div', { className: 'bt-us-legend' }, aggregates.map(entry =>
        h('span', { key: entry.key, className: 'bt-us-key' }, swatch(entry.paint), entry.name))) : null,
      h(Heat, { key: plotKey, view, days, solid: face?.solid ?? 'var(--bt-accent)' })))
}

export const USAGE_CSS = TITLE_HEADER_CSS + `
.bt-settings-head:has(+ .bt-settings-usage:not([data-off])){display:none}
.bt-settings-scroll.bt-settings-usage{gap:0}
.bt-us,.bt-us *,.bt-us *::before,.bt-us *::after,.bt-us-back,.bt-us-tabs button,.bt-us-month-nav{box-sizing:border-box}
.bt-us-back,.bt-us{--bt-us-motion:230ms cubic-bezier(.2,.75,.25,1)}
.bt-us-back{display:flex;align-items:center;gap:3px;padding:7px 9px 7px 4px;border:0;background:none;border-radius:var(--st-r-seg,8px);color:var(--bt-accent);font:var(--bt-weight-strong,469) 14px/1.48 var(--bt-head-font,var(--bt-font));white-space:nowrap;cursor:pointer;transition:background var(--bt-us-motion),transform var(--bt-us-motion)}
.bt-us-back svg{flex:none}
.bt-us-back:hover{background:var(--bt-hover)}
.bt-us-back:active:not(:disabled){transform:translateY(1px)}
.bt-us-back:focus-visible,.bt-us :focus-visible{outline:3px solid var(--st-ring,var(--bt-accent));outline-offset:3px;z-index:2}

.bt-us{--bt-us-muted:color-mix(in srgb,var(--bt-ink) 72%,transparent);--bt-us-rest:color-mix(in srgb,var(--bt-ink) 30%,var(--bt-card));--bt-us-more:color-mix(in srgb,var(--bt-ink) 16%,var(--bt-card));container:bt-us / inline-size;color:var(--bt-ink);font:400 14px/1.48 var(--bt-font);min-width:0;padding-bottom:12px}
.bt-us :is(h2,h3,strong,button,select){font-family:var(--bt-head-font,var(--bt-font));font-weight:var(--bt-weight-strong,469)}
.bt-us :is(h2,h3,p){margin:0}
.bt-us h2{font-size:23px;letter-spacing:-.016em;line-height:1.14}
.bt-us h3{font-size:17px;line-height:1.2}
.bt-us small{font-size:12px;color:var(--bt-us-muted)}
.bt-us :is(strong,.bt-us-row-num,.bt-us-stat,.bt-us-delta,.bt-us-ticks,.bt-us-yaxis){font-variant-numeric:tabular-nums}
.bt-us button{color:inherit;font-size:inherit;cursor:pointer;padding:0;background:none;border:0;transition:background var(--bt-us-motion),box-shadow var(--bt-us-motion),transform var(--bt-us-motion),opacity var(--bt-us-motion)}
.bt-us button:disabled{cursor:default;opacity:.43}
.bt-us button:active:not(:disabled){transform:translateY(1px)}
.bt-us button svg{flex:none}

.bt-us-top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 12px;border-block:1px solid var(--st-line-2,var(--bt-line-2,var(--bt-line)))}
.bt-us-tabs{display:flex;align-items:center;gap:0;flex-wrap:wrap;width:fit-content}
.bt-us-tabs button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:36px;padding:0 11px;border:0;border-bottom:2px solid transparent;border-radius:3px;background:none;color:inherit;font:var(--bt-weight-strong,469) 14px/1.48 var(--bt-head-font,var(--bt-font));white-space:nowrap;cursor:pointer}
.bt-us-tabs button:hover{background:var(--bt-hover)}
.bt-us-tabs button[aria-pressed=true]{border-bottom-color:var(--bt-accent);color:var(--bt-accent);background:var(--bt-hover)}
.bt-us .bt-us-note{display:flex;align-items:center;gap:8px;margin:4px 0;font-size:13px;color:var(--bt-ink)}
.bt-us-note::before{content:'';width:8px;height:8px;flex:none;border-radius:50%;background:var(--st-work,var(--bt-accent));animation:bt-us-pulse 1.7s ease-in-out infinite}

.bt-us-profile{display:flex;align-items:center;gap:14px;min-width:0;margin-top:14px}
.bt-us-ring{position:relative;flex:none;display:grid;place-items:center;width:65px;height:65px;border-radius:50%;background:conic-gradient(var(--paint) var(--share),var(--st-line-2,var(--bt-line-2,var(--bt-line))) var(--share))}
.bt-us-ring::before{position:absolute;content:'';inset:3px;border-radius:inherit;background:var(--st-raised,var(--bt-main))}
.bt-us-ring-face{position:relative;z-index:1;display:grid;place-items:center;width:48px;height:48px}
.bt-us-profile h2{font:var(--bt-weight-title,536) 29px/1.04 var(--bt-head-font,var(--bt-font));overflow-wrap:anywhere}
.bt-us-profile p{color:var(--bt-us-muted);font-size:13px;margin-top:3px}
.bt-us-profile .bt-us-profile-share{color:var(--bt-ink);font-size:13px;margin-top:3px}

.bt-us-head{padding:16px 0 14px;animation:bt-us-arrive var(--bt-us-motion) both}
.bt-us-stats{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr) minmax(0,1fr);gap:12px;align-items:end}
.bt-us-stat:not(.bt-us-stat-main){border-left:1px solid var(--st-line-2,var(--bt-line-2,var(--bt-line)));padding-inline-start:14px}
.bt-us-stat-label{display:block;color:var(--bt-us-muted);text-transform:uppercase;font:var(--bt-weight-title,536) 11px/1.4 var(--bt-head-font,var(--bt-font));letter-spacing:.12em}
.bt-us-stat-main .bt-us-stat-value{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 8px}
.bt-us .bt-us-hero-num{font-weight:var(--bt-weight-title,536);letter-spacing:-.033em;line-height:1.01;font-size:clamp(38px,7.2vw,86px)}
.bt-us .bt-us-hero-num[data-missing]{letter-spacing:-.018em;font-size:clamp(32px,6vw,66px)}
.bt-us-delta{background:var(--st-lilac,var(--bt-active));color:var(--st-lilac-ink,var(--bt-ink));border-radius:999px;padding:3px 8px;font-weight:600;font-size:12px;white-space:nowrap}
.bt-us-stat:not(.bt-us-stat-main) .bt-us-stat-value{display:block;font-family:var(--bt-head-font,var(--bt-font));font-weight:var(--bt-weight-strong,469);font-size:24px;line-height:1.15;margin-top:3px;overflow-wrap:normal}
.bt-us-accounting{display:grid;gap:4px;padding-top:10px;font-size:12px;color:var(--bt-us-muted)}
.bt-us-accounting strong{color:var(--bt-ink)}
.bt-us-missing{display:flex;gap:7px;align-items:baseline;color:var(--st-warn,var(--bt-star));font-weight:600}
.bt-us-missing i,.bt-us-hatched,.bt-us-lane-mark{background:repeating-linear-gradient(135deg,var(--st-warn,var(--bt-star)) 0 1px,transparent 1px 3px);border:1px solid var(--st-warn,var(--bt-star))}
.bt-us-missing i{width:10px;height:10px;flex:none;border-radius:3px}

.bt-us-sheet{--lead:clamp(240px,31%,350px);--g:16px;position:relative;background:var(--st-paper,var(--bt-card));border:1px solid var(--st-line-2,var(--bt-line-2,var(--bt-line)));border-radius:10px;overflow:clip;min-width:0}
.bt-us-stale{border-bottom:1px solid var(--st-line-2,var(--bt-line-2,var(--bt-line)));padding:8px var(--g);background:var(--st-sunk,var(--bt-hover));color:var(--bt-ink);font-weight:600}
.bt-us-stale::before{content:'!';margin-right:8px;font-weight:700;color:var(--st-bad,var(--bt-danger))}
.bt-us-drawer{display:grid;justify-content:end;background:var(--st-raised,var(--bt-main));border-bottom:1px solid var(--st-line-2,var(--bt-line-2,var(--bt-line)));padding:10px}
.bt-us-pick{width:min(100%,580px);min-width:0;background:var(--st-paper,var(--bt-card));padding:16px;border:1px solid var(--st-line-2,var(--bt-line-2,var(--bt-line)));border-radius:7px;animation:bt-us-arrive var(--bt-us-motion) both}
.bt-us-pick-top,.bt-us-pick-quick,.bt-us-pick-nav{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.bt-us-pick-top{justify-content:space-between}
.bt-us-month-nav,.bt-us button.bt-us-month-nav,.bt-us-pick-quick button{min-height:34px;background:var(--st-raised,var(--bt-main));border:1px solid var(--st-line,var(--bt-line));border-radius:999px;padding:4px 9px;font:var(--bt-weight-strong,469) 14px/1.48 var(--bt-head-font,var(--bt-font));color:var(--bt-ink);cursor:pointer}
.bt-us-month-nav{display:grid;place-items:center;min-width:34px}
.bt-us .bt-us-month-nav:hover:not(:disabled),.bt-us-pick-quick button:hover{background:var(--bt-hover)}
.bt-us-pick-months{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:24px;margin-top:12px}
.bt-us-month h3{margin:3px 0 8px;font-size:17px;line-height:1.2}
.bt-us-days{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:2px;text-align:center}
.bt-us-days>span{color:var(--bt-us-muted);font-size:12px}
.bt-us button.bt-us-day{min-width:0;min-height:30px;display:grid;place-items:center;position:relative;border-radius:5px;font-variant-numeric:tabular-nums}
.bt-us .bt-us-day:is(:not(:disabled):hover,[data-preview],[aria-pressed=true]){background:var(--st-lilac,var(--bt-active));color:var(--st-lilac-ink,var(--bt-ink))}
.bt-us-day[aria-current=date]{box-shadow:inset 0 0 0 1px var(--bt-accent)}
.bt-us-day[data-has]::after{content:'';position:absolute;bottom:3px;width:3px;height:3px;border-radius:50%;background:var(--bt-accent)}
.bt-us-pick-foot{color:var(--bt-us-muted);border-top:1px solid var(--st-line,var(--bt-line));margin-top:12px;padding-top:9px;display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:4px 9px}

.bt-us-chart,.bt-us-line,.bt-us-heat{display:grid;grid-template-columns:var(--lead) minmax(0,1fr);padding:0 var(--g);gap:var(--g);align-items:center}
.bt-us-chart{padding-block:13px 10px;border-bottom:1px solid var(--st-line-2,var(--bt-line-2,var(--bt-line)))}
.bt-us-chart-copy{display:grid;align-content:start;gap:6px;min-width:0}
.bt-us-chart-title{display:block;min-width:0}
.bt-us-chart-title>span{color:var(--bt-us-muted);font-size:12px}
.bt-us-by{margin:1px 0;border-bottom:1px solid var(--st-line,var(--bt-line))}
.bt-us-tip{padding:6px 8px;min-height:35px;color:var(--bt-us-muted);font-size:13px}
.bt-us-tip[data-active]{background:var(--st-sunk,var(--bt-hover));border-left:2px solid var(--bt-accent);color:var(--bt-ink)}
.bt-us-tip-head{display:grid;gap:2px}
.bt-us-tip-head strong{font-size:15px}
.bt-us-tip-total{font-size:13px}
.bt-us-tip-parts{display:flex;flex-wrap:wrap;gap:2px 10px;font-size:12px;margin-top:2px}
.bt-us-tip-parts span{display:inline-flex;align-items:center;gap:4px}
.bt-us-plot{--plot-height:128px;--axis-width:36px;position:relative;min-width:0;padding:9px 0 0 var(--axis-width)}
.bt-us-yaxis{color:var(--bt-us-muted);position:absolute;inset:9px 0 auto 0;height:var(--plot-height);pointer-events:none;font-size:11px}
.bt-us-yaxis span{position:absolute;bottom:var(--y);width:100%;text-align:right;padding-right:calc(100% - var(--axis-width) + 7px);line-height:1;transform:translateY(50%)}
.bt-us-yaxis span::after{content:'';position:absolute;inset-inline:var(--axis-width) 0;top:50%;border-top:1px dashed var(--st-line-2,var(--bt-line-2,var(--bt-line)))}
.bt-us-yaxis span:last-child::after{border-top-style:solid}
.bt-us-cols,.bt-us-ticks{display:grid;grid-template-columns:repeat(var(--n),minmax(0,1fr))}
.bt-us-cols{height:var(--plot-height)}
.bt-us-col{min-width:0;position:relative;display:flex;align-items:flex-end;justify-content:center}
.bt-us .bt-us-col[data-lit],.bt-us .bt-us-lane-cell[data-lit]{background:var(--bt-hover)}
.bt-us .bt-us-col:focus-visible,.bt-us .bt-us-lane-cell:focus-visible{outline-offset:-2px}
.bt-us-stack{display:flex;flex-direction:column-reverse;height:var(--height);width:min(56%,38px);min-width:2px;max-width:100%;transform-origin:bottom;animation:bt-us-grow 350ms cubic-bezier(.18,.8,.25,1) both}
.bt-us-stack>i{height:var(--amount);min-height:1px;background:var(--paint);width:100%;display:block;transition:opacity var(--bt-us-motion)}
.bt-us-plot[data-calls] .bt-us-stack>i{width:35%;min-width:3px;align-self:center}
.bt-us [data-track][data-dim]{opacity:.24}
.bt-us-stub{width:4px;height:4px;border-radius:50%;background:var(--st-line-2,var(--bt-line-2,var(--bt-line)))}
.bt-us-stub.bt-us-hatched{width:7px;height:7px;border-radius:2px;background:repeating-linear-gradient(135deg,var(--st-warn,var(--bt-star)) 0 1px,transparent 1px 3px)}
.bt-us-ticks{color:var(--bt-us-muted);font-size:11px;text-align:center;padding-top:6px}
.bt-us-ticks span{justify-self:center;white-space:nowrap}
.bt-us-ticks [data-now]{color:var(--bt-ink);font-weight:700}

.bt-us-lanes{position:relative}
.bt-us-card-head{padding:9px var(--g);background:var(--st-raised,var(--bt-main));border-bottom:1px solid var(--st-line,var(--bt-line))}
.bt-us-card-head h3{font:var(--bt-weight-strong,469) 19px/1.14 var(--bt-head-font,var(--bt-font));letter-spacing:-.016em}
.bt-us-card-head h3>span{margin-inline-start:4px;background:var(--st-sunk,var(--bt-hover));color:var(--bt-ink);border-radius:999px;padding:2px 7px;font:400 12px/1.48 var(--bt-font);letter-spacing:0}
.bt-us-line{min-height:46px;border-bottom:1px solid var(--st-line,var(--bt-line))}
.bt-us-line:is(:hover,:focus-within){background:var(--st-raised,var(--bt-main))}
.bt-us .bt-us-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(66px,auto);gap:4px 7px;min-width:0;width:100%;padding:5px 0;align-items:center;text-align:left}
.bt-us-row-id{display:flex;align-items:center;gap:8px;min-width:0;border-inline-start:3px solid var(--paint-solid);padding-inline-start:6px}
.bt-us-row-id>span{min-width:0;overflow-wrap:anywhere}
.bt-us-row-name,.bt-us-row-sub{display:block}
.bt-us-row-glyph{flex:none;display:grid;place-items:center;width:24px;height:24px}
.bt-us-model,.bt-us-glyph{display:grid;place-items:center;border-radius:10px;background:color-mix(in srgb,var(--paint-solid) 13%,var(--st-paper,var(--bt-card)));color:var(--bt-ink);font:var(--bt-weight-title,536) 17px/1 var(--bt-head-font,var(--bt-font))}
.bt-us-row-num{text-align:right;min-width:0}
.bt-us-row-num strong,.bt-us-row-num small{display:block}
.bt-us-row-num small{font-size:11px;line-height:1.12;margin-top:2px}
.bt-us-row-num[data-unreported] strong{color:var(--st-warn,var(--bt-star));font-size:13px}
.bt-us-lane{display:grid;height:38px;padding-inline-start:36px;grid-template-columns:repeat(var(--n),minmax(0,1fr));align-items:stretch}
.bt-us button.bt-us-lane-cell{height:100%;display:flex;justify-content:center;align-items:flex-end;position:relative;border-bottom:1px solid var(--st-line-2,var(--bt-line-2,var(--bt-line)))}
.bt-us-lane-bar{border-radius:1px 1px 0 0;display:block;width:min(50%,28px);min-width:2px;height:var(--height);background:var(--paint);transform-origin:bottom;animation:bt-us-grow 300ms ease-out both}
.bt-us-lane-mark{position:absolute;width:7px;height:5px;border-radius:1px;bottom:0}
.bt-us-split{border-top:1px solid var(--st-line-2,var(--bt-line-2,var(--bt-line)));margin:0}
.bt-us-secondary-grid .bt-us-split{grid-column:1 / -1;margin:5px 0}
.bt-us .bt-us-none{color:var(--bt-us-muted);padding:12px var(--g)}
.bt-us-secondary-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 var(--g);padding:0 var(--g)}
.bt-us .bt-us-row[data-flat]{border-bottom:1px solid var(--st-line,var(--bt-line))}
.bt-us .bt-us-row[data-flat]:hover{background:var(--bt-hover)}
.bt-us-track{grid-column:1 / -1;height:2px;width:100%;display:block;background:var(--st-sunk,var(--bt-hover));border-radius:999px;overflow:hidden}
.bt-us-track>span{display:block;height:100%;border-radius:inherit;background:var(--paint);width:var(--fill)}
.bt-us-legend{display:flex;flex-wrap:wrap;align-items:center;padding:6px var(--g);background:var(--st-raised,var(--bt-main));border-block:1px solid var(--st-line,var(--bt-line))}
.bt-us-key{display:inline-flex;gap:6px;align-items:center;padding:4px 7px}
.bt-us-dot{width:9px;height:9px;border-radius:50%;background:var(--paint);flex:none;display:inline-block}

.bt-us-heat{padding-block:12px;border-top:1px solid var(--st-line-2,var(--bt-line-2,var(--bt-line)))}
.bt-us-heat-label .bt-us-head-note{color:var(--bt-us-muted);margin-top:3px;font-size:13px}
.bt-us-day-tip{min-height:21px;font-size:13px;color:var(--bt-ink)}
.bt-us-heat-legend{display:flex;align-items:center;gap:4px;justify-content:flex-start;font-size:11px;color:var(--bt-us-muted)}
.bt-us-heat-legend i{width:9px;height:9px}
.bt-us-heat-scroll{overflow:auto;padding:4px 4px 8px;min-width:0}
.bt-us-heat-inner{min-width:530px}
.bt-us-heat-months,.bt-us-heat-grid{display:grid;grid-template-columns:repeat(53,minmax(0,1fr));gap:3px}
.bt-us-heat-months{margin-bottom:4px;color:var(--bt-us-muted);font-size:11px}
.bt-us-heat-months span{grid-row:1;white-space:nowrap}
.bt-us-heat-grid{grid-template-rows:repeat(7,auto);grid-auto-flow:column}
.bt-us-cell,.bt-us button.bt-us-cell{display:block;width:100%;aspect-ratio:1;min-width:0;border-radius:3px;background:var(--st-line,var(--bt-line))}
.bt-us .bt-us-cell[data-future]{visibility:hidden;background:none}
.bt-us .bt-us-cell[data-level="1"]{background:color-mix(in srgb,var(--paint-solid) 30%,var(--st-paper,var(--bt-card)))}
.bt-us .bt-us-cell[data-level="2"]{background:color-mix(in srgb,var(--paint-solid) 52%,var(--st-paper,var(--bt-card)))}
.bt-us .bt-us-cell[data-level="3"]{background:color-mix(in srgb,var(--paint-solid) 76%,var(--st-paper,var(--bt-card)))}
.bt-us .bt-us-cell[data-level="4"]{background:var(--paint-solid)}
.bt-us .bt-us-cell[data-hatched]{background:repeating-linear-gradient(135deg,var(--st-warn,var(--bt-star)) 0 1px,transparent 1px 3px)}
.bt-us-cell:is([aria-current=date],:hover){box-shadow:0 0 0 1px var(--bt-ink)}

.bt-us-load-strip{height:32px;width:min(430px,80%)}
.bt-us-load-figures{display:grid;grid-template-columns:2fr 1fr 1fr;gap:22px;margin:20px 0;align-items:end}
.bt-us-load-figures i{height:35px}
.bt-us-load-figures i:first-child{height:64px}
.bt-us-load-lane{border-bottom:1px solid var(--st-line,var(--bt-line));display:grid;grid-template-columns:1fr 2fr;gap:14%;padding:12px 16px}
.bt-us-load-lane i{height:22px}
.bt-us-skel{display:block;border-radius:7px;background:var(--st-sunk,var(--bt-hover));animation:bt-us-pulse 1.8s ease-in-out infinite}
.bt-us-empty{min-height:230px;display:grid;padding:24px 2px;align-content:center;border-block:1px solid var(--st-line-2,var(--bt-line-2,var(--bt-line)));animation:bt-us-arrive var(--bt-us-motion) both}
.bt-us-empty div{display:flex;align-items:center;gap:12px}
.bt-us-empty p{padding:12px 0 0;border-top:1px solid var(--st-line,var(--bt-line));color:var(--bt-us-muted)}
.bt-us-error{display:flex;align-items:center;min-height:65px;padding:12px 4px;border-block:2px solid var(--st-line-2,var(--bt-line-2,var(--bt-line)));animation:bt-us-arrive var(--bt-us-motion) both}
.bt-us-error strong{padding-left:12px;border-left:3px solid var(--st-bad,var(--bt-danger));font-size:21px}

@container bt-us (max-width:690px){
  .bt-us-sheet{--lead:180px;--g:10px}
  .bt-us-heat{grid-template-columns:minmax(0,1fr)}
}
@container bt-us (max-width:515px){
  .bt-us-pick-months{grid-template-columns:minmax(0,1fr)}
  .bt-us-plot{--axis-width:34px}
  .bt-us-ticks{font-size:9px}
}
@container bt-us (max-width:488px){
  .bt-us-top .bt-us-tabs button{padding-inline:8px}
  .bt-us-stats{grid-template-columns:1fr 1fr}
  .bt-us-stat-main{grid-column:1 / -1}
  .bt-us-chart{grid-template-columns:minmax(0,1fr)}
  .bt-us-line{grid-template-columns:minmax(110px,40%) minmax(0,1fr);gap:5px}
  .bt-us-line .bt-us-row{grid-template-columns:minmax(0,1fr)}
  .bt-us-line .bt-us-row-num{text-align:left;display:flex;align-items:baseline;gap:5px;padding-inline-start:9px}
  .bt-us-lane{padding-inline-start:0}
  .bt-us-secondary-grid{grid-template-columns:minmax(0,1fr)}
}
@media (hover:none),(pointer:coarse){
  .bt-us-tabs button,.bt-us-month-nav,.bt-us button.bt-us-month-nav,.bt-us button.bt-us-day,.bt-us button.bt-us-lane-cell{min-height:40px}
  .bt-us-tabs button,.bt-us-month-nav{min-width:40px}
}
@keyframes bt-us-pulse{50%{opacity:.52;transform:scale(.82)}}
@keyframes bt-us-arrive{from{opacity:.55;transform:translateY(5px)}}
@keyframes bt-us-grow{from{transform:scaleY(.15)}}
@media (prefers-reduced-motion:reduce){
  .bt-us-back,.bt-us *,.bt-us *::before,.bt-us *::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}
}
body[data-bt-motion=quiet] .bt-us-back,body[data-bt-motion=quiet] .bt-us *,body[data-bt-motion=quiet] .bt-us *::before,body[data-bt-motion=quiet] .bt-us *::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}

.bt-setcard[data-page=usage]{max-width:none;border-inline:0;border-radius:0;border-block:1px solid var(--st-line-2,var(--bt-line-2,var(--bt-line)));background:transparent}
.bt-setcard[data-page=usage] .bt-setcard-head{justify-content:space-between;flex-wrap:wrap;gap:8px;padding:5px 0;border-bottom:1px solid var(--st-line,var(--bt-line))}
.bt-setcard[data-page=usage] .bt-setcard-toggle{flex:0 1 auto;min-height:34px;padding:4px 9px;gap:6px;border-radius:3px;font:var(--bt-weight-strong,469) 14px/1.48 var(--bt-head-font,var(--bt-font))}
.bt-setcard[data-page=usage] .bt-setcard-toggle:hover{background:var(--bt-hover)}
.bt-setcard[data-page=usage] .bt-setcard-icon{width:auto;height:auto;background:none;color:inherit;border-radius:0}
.bt-setcard[data-page=usage] .bt-setcard-title{font-weight:var(--bt-weight-strong,469)}
.bt-setcard[data-page=usage] :is(.bt-setcard-kicker,.bt-setcard-chev){display:none}
.bt-setcard[data-page=usage] .bt-setcard-head>.bt-soft{min-height:34px;height:auto;padding:4px 9px;border:0;border-radius:3px;background:transparent;box-shadow:none;color:var(--bt-accent);font:var(--bt-weight-strong,469) 14px/1.48 var(--bt-head-font,var(--bt-font))}
.bt-setcard[data-page=usage] .bt-setcard-head>.bt-soft:hover:not(:disabled){background:var(--bt-hover);transform:none;box-shadow:none}
.bt-setcard[data-page=usage] .bt-setcard-body{padding:15px 0 0;border-top:0}
.bt-setcard-body .bt-us-hero-num{font-size:clamp(38px,7.2cqi,86px)}
.bt-setcard-body .bt-us-hero-num[data-missing]{font-size:clamp(32px,6cqi,66px)}
`
