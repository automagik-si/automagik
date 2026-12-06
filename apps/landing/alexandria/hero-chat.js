// The live chat in the overview hero. Every reply streams from POST /api/alexandria/chat; when
// the endpoint is down this module says so and never writes a reply of its own.
import { byId, node } from './dom.js'

export const ENDPOINT = '/api/alexandria/chat'
export const MAX_MESSAGES = 6
export const MAX_CHARS = 1200

export const MODES = Object.freeze([
  Object.freeze({ id: 'instant', label: 'Instant', note: 'thinking off', model: 'alex-voice', effort: 'off' }),
  Object.freeze({ id: 'fast', label: 'Fast Think', note: 'low thinking', model: 'alex-eco', effort: 'low' }),
  Object.freeze({ id: 'deep', label: 'Deep', note: 'full reasoning', model: 'alex-eco', effort: 'high' }),
])

export const PROMPTS = Object.freeze([
  'Write a Python LRU cache in 20 lines',
  'Explain GPU KV-cache quantization in 3 bullets',
  'Compare Apache-2.0 vs proprietary API lock-in',
  'Responda em português: por que rodar open weights?',
])

const ERRORS = {
  invalid_messages: 'That message could not be sent. Keep it under 1,200 characters.',
  payload_too_large: 'That message is too long. Keep it under 1,200 characters.',
}

// The request body for one turn: the mode's route and effort, and the last six messages.
export function buildPayload(mode, history, text) {
  const messages = [...history, { role: 'user', content: text }]
    .map(({ role, content }) => ({ role, content: String(content).trim().slice(0, MAX_CHARS) }))
    .filter(message => message.content.length > 0)
    .slice(-MAX_MESSAGES)
  return { model: mode.model, effort: mode.effort, messages }
}

// Splits buffered SSE text into parsed events and the unfinished remainder.
export function parseSSE(buffer) {
  const blocks = buffer.split('\n\n')
  const rest = blocks.pop() ?? ''
  const events = []
  for (const block of blocks) {
    const data = block.split('\n')
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trim())
      .join('')
    if (!data) continue
    try {
      const event = JSON.parse(data)
      if (event && typeof event.type === 'string') events.push(event)
    } catch {
      // A malformed line is skipped; the server only sends JSON.
    }
  }
  return { events, rest }
}

export const formatMs = ms => !Number.isFinite(ms) ? '—'
  : ms >= 10000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`

export const formatRate = value => Number.isFinite(value) && value > 0 ? `${value.toFixed(1)} tok/s` : '—'

export function formatUsd(value) {
  if (!Number.isFinite(value)) return '—'
  if (value === 0) return '$0.00'
  if (value >= 0.01) return `$${value.toFixed(value >= 1 ? 2 : 4)}`
  return value.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 2 })
}

export const blendedPrice = (input, output) => +((3 * input + output) / 4).toFixed(4)

// Plain text to safe DOM: fenced code, bullet and numbered lists, paragraphs, `code`, **bold**.
export function renderRichText(host, text) {
  const nodes = []
  const fence = /```([\w+-]*)[^\n]*\n?([\s\S]*?)(?:```|$)/g
  let last = 0
  for (const match of text.matchAll(fence)) {
    nodes.push(...blocks(text.slice(last, match.index)))
    const pre = node('pre', 'chat-code')
    const code = node('code', '', match[2].replace(/\n$/, ''))
    if (match[1]) pre.dataset.lang = match[1]
    pre.append(code)
    nodes.push(pre)
    last = match.index + match[0].length
  }
  nodes.push(...blocks(text.slice(last)))
  host.replaceChildren(...nodes)
}

const LIST_ITEM = /^\s*(?:[-*•]|\d+[.)])\s+/

function blocks(text) {
  const out = []
  for (const chunk of text.split(/\n{2,}/)) {
    const lines = chunk.split('\n').filter(line => line.trim())
    if (!lines.length) continue
    if (lines.every(line => LIST_ITEM.test(line))) {
      const list = node(/^\s*\d/.test(lines[0]) ? 'ol' : 'ul')
      for (const line of lines) list.append(inline(node('li'), line.replace(LIST_ITEM, '')))
      out.push(list)
      continue
    }
    out.push(inline(node('p'), lines.map(line => line.replace(/^#{1,6}\s+/, '')).join('\n')))
  }
  return out
}

function inline(element, text) {
  for (const [index, part] of text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).entries()) {
    if (!part) continue
    if (index % 2 === 0) element.append(part)
    else if (part.startsWith('`')) element.append(node('code', '', part.slice(1, -1)))
    else element.append(node('strong', '', part.slice(2, -2)))
  }
  return element
}

function statusLink(text, href) {
  const anchor = node('a', '', text)
  anchor.href = href
  if (href.startsWith('https://')) anchor.rel = 'noopener noreferrer'
  return anchor
}

export function mountHeroChat() {
  const root = byId('hero-chat')
  if (!root) return null
  let prices = {}
  const el = {
    modes: byId('chat-modes'),
    log: byId('chat-log'),
    empty: byId('chat-empty'),
    prompts: byId('chat-prompts'),
    form: byId('chat-form'),
    input: byId('chat-input'),
    send: byId('chat-send'),
    stop: byId('chat-stop'),
    clear: byId('chat-clear'),
    status: byId('chat-status'),
    ttft: byId('tm-ttft'),
    ttftNote: byId('tm-ttft-note'),
    speed: byId('tm-speed'),
    speedNote: byId('tm-speed-note'),
    model: byId('tm-model'),
    modelNote: byId('tm-model-note'),
    cost: byId('tm-cost'),
    costNote: byId('tm-cost-note'),
  }
  let mode = MODES[0]
  let history = []
  let controller = null
  let generation = 0
  let countdown = null
  let blockedUntil = 0

  const routePrice = model => {
    const entry = prices[model]
    return entry ? blendedPrice(entry.input_usd_per_1m, entry.output_usd_per_1m) : null
  }

  function showIdleCost() {
    const blended = routePrice(mode.model)
    el.cost.textContent = blended === null ? '—' : `${formatUsd(blended)}/1M`
    el.costNote.textContent = `${mode.model} blended list price · free here`
  }

  function resetTelemetry() {
    el.ttft.textContent = '—'
    el.ttftNote.textContent = 'time to first token'
    el.speed.textContent = '—'
    el.speedNote.textContent = 'decode speed'
    showIdleCost()
  }

  function renderModes() {
    el.modes.replaceChildren(...MODES.map(item => {
      const button = node('button', 'mode')
      button.type = 'button'
      button.value = item.id
      button.setAttribute('aria-pressed', String(item === mode))
      button.dataset.model = item.model
      button.dataset.effort = item.effort
      button.append(node('span', 'mode-name', item.label), node('span', 'mode-note', item.note))
      return button
    }))
  }

  function renderPrompts() {
    el.prompts.replaceChildren(...PROMPTS.map(text => {
      const button = node('button', 'chip', text)
      button.type = 'button'
      return button
    }))
  }

  function setBusy(busy) {
    const active = document.activeElement
    root.dataset.state = busy ? 'streaming' : 'idle'
    el.log.setAttribute('aria-busy', String(busy))
    const blocked = busy || Date.now() < blockedUntil
    if (busy) {
      el.stop.hidden = false
      el.stop.disabled = false
      el.send.hidden = true
      el.send.disabled = true
      if (active === el.send) el.stop.focus()
    } else {
      el.send.hidden = false
      el.send.disabled = blocked
      el.stop.hidden = true
      if (active === el.stop) {
        if (el.input && !el.input.disabled) el.input.focus()
        else if (!el.send.disabled) el.send.focus()
      }
    }
    for (const button of el.prompts.querySelectorAll('button')) button.disabled = blocked
    for (const button of el.modes.querySelectorAll('button')) button.disabled = busy
  }

  function setStatus(tone, ...parts) {
    el.status.className = `chat-status ${tone}`
    el.status.replaceChildren(...parts)
    el.status.hidden = parts.length === 0
  }

  function clearStatus() {
    clearInterval(countdown)
    countdown = null
    setStatus('')
  }

  function addTurn(role, label) {
    el.empty.hidden = true
    const turn = node('article', `turn turn-${role}`)
    const who = node('p', 'turn-who', label)
    const body = node('div', 'turn-body')
    turn.append(who, body)
    el.log.append(turn)
    el.log.scrollTop = el.log.scrollHeight
    return { turn, body, who }
  }

  function failed(status, error, retryAfter, text, userTurn, alexTurn) {
    userTurn.turn.remove()
    alexTurn.turn.remove()
    history = history.slice(0, -1)
    if (!el.log.querySelector('.turn')) el.empty.hidden = false
    if (!el.input.value.trim()) el.input.value = text
    resetTelemetry()
    if (status === 503 && error === 'hero_chat_unconfigured') {
      setStatus('offline',
        node('strong', '', 'Live chat is not connected yet. '),
        'This endpoint goes live on Cloudflare Pages once its ALEX_HERO_API_KEY binding is set. ',
        'Until then, read the receipts on ', statusLink('Alex-Bench', '/alexandria/benchmarks/'),
        ' or talk to Alex at ', statusLink('llm.automagik.si', 'https://llm.automagik.si'), '.')
      return
    }
    if (status === 429) {
      const seconds = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : 60
      blockedUntil = Date.now() + seconds * 1000
      const tick = () => {
        const left = Math.max(0, Math.ceil((blockedUntil - Date.now()) / 1000))
        if (left === 0) {
          clearStatus()
          setBusy(false)
          return
        }
        setStatus('limited', node('strong', '', 'Rate limit reached. '), `Try again in ${left} s.`)
      }
      tick()
      countdown = setInterval(tick, 1000)
      setBusy(false)
      return
    }
    if (status === 400 || status === 413) {
      setStatus('error', ERRORS[error] ?? 'That message could not be sent.')
      return
    }
    const retry = node('button', 'chat-retry', 'Try again')
    retry.type = 'button'
    retry.addEventListener('click', () => {
      el.input.value = ''
      send(text)
    })
    setStatus('error', node('strong', '', 'Alex could not be reached. '),
      status ? `The endpoint answered ${status}. ` : 'The network request failed. ', retry)
  }

  async function send(raw) {
    const text = String(raw ?? '').trim()
    if (!text || controller || Date.now() < blockedUntil) return
    clearStatus()
    const turnMode = mode
    const payload = buildPayload(turnMode, history, text)
    const userTurn = addTurn('user', 'You')
    userTurn.body.append(node('p', '', text))
    history.push({ role: 'user', content: text })
    const alexTurn = addTurn('alex', `Alex · ${turnMode.label}`)
    const waiting = node('p', 'turn-wait', 'Connecting…')
    alexTurn.body.append(waiting)
    el.input.value = ''

    controller = new AbortController()
    const turnGeneration = generation
    setBusy(true)
    const started = performance.now()
    let firstToken = null
    let answer = ''
    let done = null
    let frame = 0
    el.ttftNote.textContent = 'measuring in your browser'
    el.speed.textContent = '—'
    el.speedNote.textContent = 'reported when the reply ends'
    const ticker = setInterval(() => {
      if (firstToken === null) el.ttft.textContent = formatMs(performance.now() - started)
    }, 50)
    const paint = () => {
      frame = 0
      renderRichText(alexTurn.body, answer)
      el.log.scrollTop = el.log.scrollHeight
    }

    try {
      let response
      try {
        response = await fetch(ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        })
      } catch (error) {
        if (error?.name === 'AbortError') throw error
        failed(0, null, null, text, userTurn, alexTurn)
        return
      }
      if (!response.ok || !response.body) {
        let body = {}
        try { body = await response.json() } catch { body = {} }
        failed(response.status, body?.error, body?.retry_after_s, text, userTurn, alexTurn)
        return
      }
      waiting.textContent = 'Waiting for the first token…'
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      const handleEvent = event => {
        if (event.type === 'meta') {
          if (event.model) el.model.textContent = event.model
          if (event.license) el.modelNote.textContent = `${event.license} · ${event.route}${event.effort ? ` · ${event.effort}` : ''}`
          const blended = event.route_usd_per_1m?.blended
          if (Number.isFinite(blended)) el.cost.textContent = `${formatUsd(blended)}/1M`
        } else if (event.type === 'thinking') {
          waiting.textContent = 'Thinking…'
        } else if (event.type === 'delta' && typeof event.text === 'string') {
          if (firstToken === null) {
            firstToken = performance.now() - started
            el.ttft.textContent = formatMs(firstToken)
            el.ttftNote.textContent = 'first token, measured here'
          }
          answer += event.text
          if (!frame) frame = requestAnimationFrame(paint)
        } else if (event.type === 'done') {
          done = event
        }
      }
      for (;;) {
        const { value, done: ended } = await reader.read()
        if (ended) {
          buffer += decoder.decode()
          if (buffer.trim()) {
            for (const event of parseSSE(`${buffer}\n\n`).events) handleEvent(event)
          }
          break
        }
        buffer += decoder.decode(value, { stream: true })
        const parsed = parseSSE(buffer)
        buffer = parsed.rest
        for (const event of parsed.events) handleEvent(event)
      }
      if (frame) cancelAnimationFrame(frame)
      paint()
      if (!done) {
        alexTurn.body.append(node('p', 'turn-note', 'The stream ended before Alex finished.'))
        return
      }
      if (Number.isFinite(done.ttft_ms)) {
        el.ttft.textContent = formatMs(done.ttft_ms)
        el.ttftNote.textContent = Number.isFinite(done.reasoning_ms)
          ? `server · thought for ${formatMs(done.reasoning_ms)}`
          : 'server, first visible token'
      }
      el.speed.textContent = formatRate(done.tok_per_s)
      el.speedNote.textContent = `${done.completion_tokens} tokens in ${formatMs(done.elapsed_ms)}`
      if (Number.isFinite(done.list_cost_usd)) {
        el.cost.textContent = formatUsd(done.list_cost_usd)
        el.costNote.textContent = `this reply at ${formatUsd(done.route_usd_per_1m?.blended)}/1M · free here`
      }
      if (!answer.trim()) {
        alexTurn.body.replaceChildren(node('p', 'turn-note', done.finish_reason === 'length'
          ? 'No answer: the whole token budget went to reasoning. Try Fast Think or a narrower question.'
          : 'Alex returned an empty reply.'))
      } else if (done.finish_reason === 'length') {
        alexTurn.body.append(node('p', 'turn-note', 'Cut at the demo’s length limit.'))
      }
    } catch (error) {
      if (frame) cancelAnimationFrame(frame)
      paint()
      alexTurn.body.append(node('p', 'turn-note', error?.name === 'AbortError'
        ? 'Stopped.'
        : 'The stream was interrupted.'))
    } finally {
      clearInterval(ticker)
      if (answer.trim() && turnGeneration === generation) history.push({ role: 'assistant', content: answer })
      controller = null
      setBusy(false)
    }
  }

  el.modes.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button || controller) return
    mode = MODES.find(item => item.id === button.value) ?? mode
    for (const item of el.modes.querySelectorAll('button')) {
      item.setAttribute('aria-pressed', String(item === button))
    }
    if (!history.length) resetTelemetry()
    else showIdleCost()
  })
  el.prompts.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (button) send(button.textContent)
  })
  el.form.addEventListener('submit', event => {
    event.preventDefault()
    send(el.input.value)
  })
  el.input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault()
      send(el.input.value)
    }
  })
  el.stop.addEventListener('click', () => controller?.abort())
  el.clear.addEventListener('click', () => {
    generation += 1
    controller?.abort()
    history = []
    for (const turn of el.log.querySelectorAll('.turn')) turn.remove()
    el.empty.hidden = false
    if (Date.now() >= blockedUntil) clearStatus()
    resetTelemetry()
    el.input?.focus()
  })

  renderModes()
  renderPrompts()
  resetTelemetry()
  setBusy(false)
  root.dataset.ready = 'true'
  return {
    send,
    // Route list prices from open.json, keyed by model id, for the idle cost readout.
    setPrices(next) {
      prices = next
      if (!controller && !history.length) showIdleCost()
    },
  }
}
