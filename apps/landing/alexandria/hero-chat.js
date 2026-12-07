// Alex, live, in the overview hero: text, one image, or a voice. Every reply streams from
// POST /api/alexandria/chat; when the endpoint is down this module says so and never writes a
// reply of its own. An attached image is shrunk in the browser and sent with its turn only, to
// the alex-vision route. Voice is the browser's own speech recognition and synthesis (voice.js).
import { byId, node } from './dom.js?v=201de437'
import { VOICE_LANGS, createVoice, defaultLang, speechChunks, voiceError } from './voice.js?v=201de437'

export const ENDPOINT = '/api/alexandria/chat'
export const MAX_MESSAGES = 6
export const MAX_CHARS = 1200

// The proxy's body limits (functions/api/alexandria/chat.js; a unit test keeps them equal): the
// tight one for text, the wide one only for a request that carries an image.
export const MAX_BODY_BYTES = 16384
export const MAX_IMAGE_BODY_BYTES = 524288
// Room for the JSON a browser adds around the messages, so a full payload stays under the limit.
const BODY_SLACK = 384

// An attached picture is redrawn no larger than this, as a JPEG no heavier than this.
export const MAX_IMAGE_EDGE = 1024
export const MAX_IMAGE_BYTES = 240 * 1024
export const IMAGE_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp'])
const MAX_SOURCE_BYTES = 25 * 1024 * 1024
const JPEG_QUALITIES = [0.86, 0.78, 0.68, 0.56]
export const IMAGE_PROMPT = 'What is in this image?'

export const MODES = Object.freeze([
  Object.freeze({ id: 'instant', label: 'Instant', note: 'thinking off', model: 'alex-voice', effort: 'off' }),
  Object.freeze({ id: 'turbo', label: 'Turbo', note: 'dedicated solo pool', model: 'alex-fast', effort: 'off' }),
  Object.freeze({ id: 'think', label: 'Think', note: 'low thinking', model: 'alex-eco', effort: 'low' }),
  Object.freeze({ id: 'deep', label: 'Deep', note: 'full reasoning', model: 'alex-eco', effort: 'high' }),
])
// Not a choice: a turn with an image goes here, whatever mode is selected.
export const VISION_MODE = Object.freeze({ id: 'vision', label: 'Vision', note: 'reads your image', model: 'alex-vision', effort: 'off' })

export const PROMPTS = Object.freeze([
  'What can you do?',
  'How are you this fast?',
  'Why only $0.03 per 1M tokens?',
  'Fale comigo em português',
])

const ERRORS = {
  invalid_messages: 'That message could not be sent. Keep it under 1,200 characters.',
  payload_too_large: 'That message is too long. Keep it under 1,200 characters.',
  invalid_image: 'That image could not be sent. Use one JPEG, PNG or WebP picture.',
  image_too_large: 'That image is too large for this demo.',
}

const utf8 = new TextEncoder()
// The size of a request body on the wire, in UTF-8 bytes: what the proxy's limit counts.
export const payloadBytes = payload => utf8.encode(JSON.stringify(payload)).length

// A picture the proxy will take: a base64 data URL of a JPEG, a PNG or a WebP, nothing else.
export const isImageDataUrl = url => typeof url === 'string'
  && /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(url)

// The decoded size of a base64 data URL, in bytes.
export function dataUrlBytes(url) {
  const data = String(url ?? '').split(',')[1] ?? ''
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor(data.length * 3 / 4) - padding)
}

// The size to redraw a picture at so its longer edge is at most `edge`; never enlarged.
export function fitWithin(width, height, edge = MAX_IMAGE_EDGE) {
  const scale = Math.min(1, edge / Math.max(width, height, 1))
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

// The request body for one turn: the mode's route and effort, and the newest messages that fit.
// At most six, and fewer when they are long in bytes (Portuguese accents take two bytes, CJK
// three), so the oldest turns are dropped here instead of the proxy answering 413. With `image`
// (a data URL) the newest message carries it as an OpenAI content array and the turn goes to
// alex-vision; earlier turns are always plain text.
export function buildPayload(mode, history, text, image = null) {
  const messages = [...history, { role: 'user', content: text }]
    .map(({ role, content }) => ({ role, content: String(content).trim().slice(0, MAX_CHARS) }))
    .filter(message => message.content.length > 0)
    .slice(-MAX_MESSAGES)
  const route = image ? VISION_MODE : mode
  const payload = { model: route.model, effort: route.effort, messages }
  if (image) {
    const last = messages.at(-1)
    last.content = [{ type: 'text', text: last.content }, { type: 'image_url', image_url: { url: image } }]
  }
  // The proxy holds the text to its tight limit even beside a picture: the wide limit is for the
  // picture alone. So the picture's own bytes are left out of the count that sheds old turns.
  const picture = image ? image.length : 0
  const budget = MAX_BODY_BYTES - BODY_SLACK
  while (messages.length > 1 && payloadBytes(payload) - picture > budget) messages.shift()
  return payload
}

// The one quiet line under Alex's orb: what it is doing now, with the figures measured here.
export function presenceLine(phase, { mode, ttftMs, liveRate, rate, voice } = {}) {
  if (phase === 'connecting') return 'Connecting…'
  if (phase === 'thinking') return 'Thinking…'
  if (phase === 'streaming') return Number.isFinite(liveRate) && liveRate > 0 ? `Streaming · ~${Math.round(liveRate)} tok/s` : 'Streaming…'
  if (voice === 'listening') return 'Listening…'
  if (voice === 'speaking') return 'Speaking…'
  const measured = [
    Number.isFinite(ttftMs) ? `TTFT ${formatMs(ttftMs)}` : '',
    Number.isFinite(rate) && rate > 0 ? `${Math.round(rate)} tok/s` : '',
  ].filter(Boolean)
  return ['Ready', ...(measured.length ? measured : [`${mode?.label ?? 'Instant'} · ${mode?.model ?? 'alex-voice'}`])].join(' · ')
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
  if (value >= 1) return `$${value.toFixed(2)}`
  // Two decimals at least and four at most: $0.03, $0.1561.
  if (value >= 0.01) return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`
  return value.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 2 })
}

export const blendedPrice = (input, output) => +((3 * input + output) / 4).toFixed(4)

// A reply's speed while it streams: about four characters a token, over the time since the
// first one. The server's own count replaces it when the reply ends.
export const liveRate = (chars, seconds) => (seconds > 0.2 && chars > 0 ? chars / 4 / seconds : null)

// The receipt under a reply, as its parts: the route that answered, the speed, the time to the
// first token (or the wait so far), the route's price and what this demo charges. It is redrawn
// as the tokens arrive, so the visitor watches the speed happen.
export function receiptParts({ route, rate, live = false, ttftMs, waitingMs, blended } = {}) {
  return [
    String(route ?? 'alex'),
    Number.isFinite(rate) && rate > 0 ? `${live ? '~' : ''}${Math.round(rate)} tok/s` : '',
    Number.isFinite(ttftMs) ? formatMs(ttftMs) : Number.isFinite(waitingMs) ? `${formatMs(waitingMs)}…` : '',
    Number.isFinite(blended) ? (blended === 0 ? '$0/1M' : `${formatUsd(blended)}/1M`) : '',
    'free here',
  ].filter(Boolean)
}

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

// Decodes a picked, dropped or pasted file. createImageBitmap first; an <img> where it is missing.
async function decodeImage(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' })
    } catch {
      try {
        return await createImageBitmap(file)
      } catch {
        // Fall through to the element.
      }
    }
  }
  const address = URL.createObjectURL(file)
  try {
    const picture = new Image()
    picture.decoding = 'async'
    picture.src = address
    await picture.decode()
    return picture
  } finally {
    URL.revokeObjectURL(address)
  }
}

const readDataUrl = blob => new Promise((done, fail) => {
  const reader = new FileReader()
  reader.onload = () => done(String(reader.result))
  reader.onerror = () => fail(reader.error)
  reader.readAsDataURL(blob)
})

// Shrinks a picture in the browser: at most MAX_IMAGE_EDGE on its longer edge, redrawn on white
// as a JPEG, at a lower quality and then a smaller size until it weighs MAX_IMAGE_BYTES or less.
// Returns the data URL to send and the canvas it was drawn on, for thumbnails. Throws
// IMAGE_TYPE, IMAGE_READ or IMAGE_SIZE.
export async function compressImage(file) {
  if (!file || !IMAGE_TYPES.includes(file.type) || file.size > MAX_SOURCE_BYTES) throw new Error('IMAGE_TYPE')
  let picture
  try {
    picture = await decodeImage(file)
  } catch {
    throw new Error('IMAGE_READ')
  }
  const natural = { width: picture.naturalWidth || picture.width, height: picture.naturalHeight || picture.height }
  if (!natural.width || !natural.height) throw new Error('IMAGE_READ')
  let { width, height } = fitWithin(natural.width, natural.height)
  for (let attempt = 0; attempt < 7; attempt += 1) {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('IMAGE_READ')
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, width, height)
    context.drawImage(picture, 0, 0, width, height)
    for (const quality of JPEG_QUALITIES) {
      const blob = await new Promise(done => canvas.toBlob(done, 'image/jpeg', quality))
      if (!blob || blob.type !== 'image/jpeg' || blob.size > MAX_IMAGE_BYTES) continue
      const url = await readDataUrl(blob)
      if (!isImageDataUrl(url)) throw new Error('IMAGE_READ')
      picture.close?.()
      return { url, bytes: blob.size, width, height, canvas, name: String(file.name ?? '') }
    }
    width = Math.max(1, Math.round(width * 0.8))
    height = Math.max(1, Math.round(height * 0.8))
  }
  picture.close?.()
  throw new Error('IMAGE_SIZE')
}

// A small copy of an attached picture, drawn on its own canvas (no image address to load).
function thumbnail(source, edge, className) {
  const size = fitWithin(source.width, source.height, edge)
  const canvas = node('canvas', className)
  canvas.width = size.width
  canvas.height = size.height
  canvas.getContext('2d')?.drawImage(source, 0, 0, size.width, size.height)
  canvas.setAttribute('role', 'img')
  canvas.setAttribute('aria-label', 'Attached image')
  return canvas
}

const IMAGE_ERRORS = {
  IMAGE_TYPE: 'That file is not a JPEG, PNG or WebP picture.',
  IMAGE_READ: 'That picture could not be read.',
  IMAGE_SIZE: 'That picture could not be made small enough to send.',
}

// `orb` is the living orb's controller (alex-orb.js): each token pulses it, and a voice drives
// its level.
export function mountHeroChat({ orb } = {}) {
  const root = byId('hero-chat')
  if (!root) return null
  let prices = {}
  const el = {
    modes: byId('chat-modes'),
    log: byId('chat-log'),
    prompts: byId('chat-prompts'),
    form: byId('chat-form'),
    input: byId('chat-input'),
    send: byId('chat-send'),
    stop: byId('chat-stop'),
    clear: byId('chat-clear'),
    status: byId('chat-status'),
    presence: byId('chat-presence'),
    attach: byId('chat-attach'),
    file: byId('chat-file'),
    attachment: byId('chat-attachment'),
    attachmentName: byId('chat-attachment-name'),
    attachmentRemove: byId('chat-attachment-remove'),
    mic: byId('chat-mic'),
    conversation: byId('chat-conversation'),
    voiceStatus: byId('voice-status'),
    voiceLang: byId('voice-lang'),
  }
  let mode = MODES[0]
  let history = []
  let controller = null
  let generation = 0
  let countdown = null
  let blockedUntil = 0
  // The latest reply's measured figures, shown under the orb while Alex is idle.
  let measured = {}
  // The picture waiting in the composer, or null.
  let attachment = null
  // Voice: `conversation` is the hands-free loop, `dictating` one spoken message into the composer.
  let conversation = false
  let dictating = false
  let dictationBase = ''
  let silences = 0
  let lang = defaultLang(globalThis.navigator?.language)

  const routePrice = model => {
    const entry = prices[model]
    return entry ? blendedPrice(entry.input_usd_per_1m, entry.output_usd_per_1m) : null
  }

  // The phase drives the orb, the sky behind the hero and the line under the orb.
  function setPhase(phase, live = {}) {
    root.dataset.phase = phase
    if (el.presence) {
      // With a picture attached the line names the route it will take, not the last turn's speed.
      el.presence.textContent = presenceLine(phase, {
        mode: attachment ? VISION_MODE : mode, ...(attachment ? {} : measured), voice: root.dataset.voice, ...live,
      })
    }
  }

  function renderModes() {
    const route = attachment ? VISION_MODE : mode
    el.modes.replaceChildren(...[...MODES, VISION_MODE].map(item => {
      const button = node('button', 'mode')
      button.type = 'button'
      button.value = item.id
      button.title = `${item.label}: ${item.model}, ${item.note}`
      button.setAttribute('aria-pressed', String(item === route))
      button.dataset.model = item.model
      button.dataset.effort = item.effort
      // Vision shows only while a picture is attached, and then it is the only route.
      if (item === VISION_MODE) button.hidden = !attachment
      else button.disabled = Boolean(attachment) || Boolean(controller)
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

  // The composer grows with its text, up to a few lines.
  function fitInput() {
    el.input.style.height = 'auto'
    el.input.style.height = `${Math.min(el.input.scrollHeight, 132)}px`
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
      setPhase('ready')
    }
    for (const button of el.prompts.querySelectorAll('button')) button.disabled = blocked
    for (const button of el.modes.querySelectorAll('button')) {
      if (button.value !== VISION_MODE.id) button.disabled = busy || Boolean(attachment)
    }
    el.attach.disabled = busy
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

  // Before the first message the hero is the orb and its greeting; after it, the conversation.
  function showStarted() {
    const started = Boolean(el.log.querySelector('.turn'))
    root.toggleAttribute('data-started', started)
    el.clear.hidden = !started
  }

  function addTurn(role, label) {
    const turn = node('article', `turn turn-${role}`)
    const who = node('p', 'turn-who', label)
    const body = node('div', 'turn-body')
    turn.append(who, body)
    el.log.append(turn)
    showStarted()
    el.log.scrollTop = el.log.scrollHeight
    return { turn, body, who }
  }

  function setAttachment(next) {
    attachment = next
    el.attachment.hidden = !next
    el.attachment.querySelector('canvas')?.remove()
    if (next) {
      el.attachment.prepend(thumbnail(next.canvas, 72, 'attachment-thumb'))
      el.attachmentName.textContent = `${next.width}×${next.height} · ${Math.max(1, Math.round(next.bytes / 1024))} KB`
    }
    el.input.placeholder = next ? 'Ask about this image…' : 'Ask Alex anything…'
    root.toggleAttribute('data-attached', Boolean(next))
    renderModes()
    if (!controller) setPhase('ready')
  }

  async function attach(file) {
    if (!file || controller) return
    try {
      const next = await compressImage(file)
      clearStatus()
      setAttachment(next)
      el.input.focus()
    } catch (error) {
      setStatus('error', IMAGE_ERRORS[error?.message] ?? IMAGE_ERRORS.IMAGE_READ)
    }
  }

  const firstImage = list => [...(list ?? [])].find(file => file && IMAGE_TYPES.includes(file.type)) ?? null

  function failed(status, error, retryAfter, text, image, userTurn, alexTurn) {
    userTurn.turn.remove()
    alexTurn.turn.remove()
    history = history.slice(0, -1)
    showStarted()
    if (!el.input.value.trim()) {
      el.input.value = text
      fitInput()
    }
    // The picture goes back into the composer too, unless another has taken its place.
    if (image && !attachment) setAttachment(image)
    if (status === 503 && error === 'hero_chat_unconfigured') {
      setStatus('offline',
        node('strong', '', 'Live chat is not connected yet. '),
        'This endpoint goes live on Cloudflare Pages once its ALEX_HERO_API_KEY binding is set. ',
        'Until then, read the receipts on ', statusLink('Alex-Bench', '/alexandria/benchmarks/'),
        ' or talk to Alex at ', statusLink('llm.automagik.si', 'https://llm.automagik.si'), '.')
      return
    }
    if (status === 503 && error === 'vision_unavailable') {
      setStatus('offline',
        node('strong', '', 'Vision is not enabled on this demo key yet. '),
        'The alex-vision route refused the picture, so Alex did not see it and nothing was answered. ',
        'Remove the image to keep chatting in text.')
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
      setStatus('error', ERRORS[error] ?? (status === 413 && image ? ERRORS.image_too_large : 'That message could not be sent.'))
      return
    }
    const retry = node('button', 'chat-retry', 'Try again')
    retry.type = 'button'
    retry.addEventListener('click', () => {
      // The failed text went back into the composer only if it was empty. Take it out again
      // when it is still there, and leave anything the visitor has typed since.
      if (el.input.value.trim() === text) {
        el.input.value = ''
        fitInput()
      }
      send(text, { image: image && attachment === image ? image : null })
    })
    setStatus('error', node('strong', '', 'Alex could not be reached. '),
      status ? `The endpoint answered ${status}. ` : 'The network request failed. ', retry)
  }

  // Sends one turn. `fromComposer` is true when the text is the composer's own: only then is
  // the composer emptied, so a chip or a retry never discards a draft. `image` is the picture
  // to send with it (the one in the composer unless a retry names its own); `speak` reads the
  // reply aloud as it streams.
  async function send(raw, { fromComposer = false, image = attachment, speak = false } = {}) {
    let text = String(raw ?? '').trim()
    if (!text && image) text = IMAGE_PROMPT
    if (!text || controller || Date.now() < blockedUntil) return
    clearStatus()
    const turnMode = image ? VISION_MODE : mode
    const payload = buildPayload(turnMode, history, text, image?.url ?? null)
    const userTurn = addTurn('user', 'You')
    if (image) userTurn.body.append(thumbnail(image.canvas, 220, 'turn-thumb'))
    userTurn.body.append(node('p', '', text))
    history.push({ role: 'user', content: text })
    const alexTurn = addTurn('alex', `Alex · ${turnMode.label}`)
    const waiting = node('p', 'turn-wait', 'Connecting…')
    alexTurn.body.append(waiting)
    alexTurn.turn.classList.add('is-streaming')
    const receipt = node('p', 'turn-meta')
    alexTurn.turn.append(receipt)
    if (fromComposer) {
      el.input.value = ''
      fitInput()
    }
    if (image && image === attachment) setAttachment(null)

    controller = new AbortController()
    const turnGeneration = generation
    const stale = () => turnGeneration !== generation
    setBusy(true)
    setPhase('connecting')
    const started = performance.now()
    let firstToken = null
    let firstTokenAt = 0
    let answer = ''
    let unspoken = ''
    let done = null
    let meta = null
    let frame = 0
    const price = () => {
      const blended = meta?.route_usd_per_1m?.blended
      return Number.isFinite(blended) ? blended : routePrice(meta?.route ?? turnMode.model)
    }
    // The receipt under the reply, redrawn as the reply arrives.
    const showReceipt = live => {
      receipt.replaceChildren(...receiptParts({ route: meta?.route ?? turnMode.model, blended: price(), ...live })
        .map(part => node('span', '', part)))
    }
    showReceipt({ waitingMs: 0 })
    const ticker = setInterval(() => {
      if (firstToken === null) showReceipt({ waitingMs: performance.now() - started })
    }, 50)
    const paint = () => {
      frame = 0
      renderRichText(alexTurn.body, answer)
      el.log.scrollTop = el.log.scrollHeight
      if (done) return
      const rate = liveRate(answer.length, (performance.now() - firstTokenAt) / 1000)
      showReceipt({ rate, live: true, ttftMs: firstToken })
      if (rate) setPhase('streaming', { liveRate: rate })
    }
    const say = final => {
      if (!speak || !conversation) return
      const cut = speechChunks(unspoken, final)
      unspoken = cut.rest
      for (const sentence of cut.say) voice.speak(sentence, lang)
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
        if (!stale()) failed(0, null, null, text, image, userTurn, alexTurn)
        return
      }
      if (!response.ok || !response.body) {
        let body = {}
        try { body = await response.json() } catch { body = {} }
        // Cleared while the error was still arriving: the turn is gone, so say nothing.
        if (stale()) return
        failed(response.status, body?.error, body?.retry_after_s, text, image, userTurn, alexTurn)
        return
      }
      waiting.textContent = 'Waiting for the first token…'
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      const handleEvent = event => {
        if (event.type === 'meta') {
          meta = event
        } else if (event.type === 'thinking') {
          waiting.textContent = 'Thinking…'
          waiting.classList.add('is-thinking')
          setPhase('thinking')
        } else if (event.type === 'delta' && typeof event.text === 'string') {
          if (firstToken === null) {
            firstTokenAt = performance.now()
            firstToken = firstTokenAt - started
            setPhase('streaming')
          }
          answer += event.text
          unspoken += event.text
          orb?.pulse?.(Math.min(0.5, 0.14 + event.text.length * 0.02))
          say(false)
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
      say(true)
      if (!done) {
        alexTurn.body.append(node('p', 'turn-note', 'The stream ended before Alex finished.'))
        return
      }
      if (!stale()) measured = { ttftMs: done.ttft_ms, rate: done.tok_per_s }
      if (!answer.trim()) {
        alexTurn.body.replaceChildren(node('p', 'turn-note', done.finish_reason === 'length'
          ? 'No answer: the whole token budget went to reasoning. Try Think or a narrower question.'
          : 'Alex returned an empty reply.'))
      } else if (done.finish_reason === 'length') {
        alexTurn.body.append(node('p', 'turn-note', 'Cut at the demo’s length limit.'))
      }
      // The receipt settles on what the proxy measured: the route that served the turn, its
      // decode speed, its time to the first token and its price.
      const served = done.route ?? meta?.route ?? turnMode.model
      const blended = done.route_usd_per_1m?.blended
      receipt.replaceChildren(...receiptParts({
        route: served,
        rate: done.tok_per_s,
        ttftMs: Number.isFinite(done.ttft_ms) ? done.ttft_ms : firstToken,
        blended: Number.isFinite(blended) ? blended : price(),
      }).map(part => node('span', '', part)))
      receipt.title = [
        `${done.completion_tokens} tokens in ${formatMs(done.elapsed_ms)}`,
        Number.isFinite(done.reasoning_ms) ? `thought ${formatMs(done.reasoning_ms)}` : '',
        Number.isFinite(done.list_cost_usd) ? `this turn at list price ${formatUsd(done.list_cost_usd)}` : '',
        `${meta?.model ?? 'Qwen/Qwen4-35B-A3B'} (${meta?.license ?? 'Apache-2.0'})`,
      ].filter(Boolean).join(' · ')
      receipt.dataset.final = 'true'
      if (done.fallback) {
        alexTurn.turn.append(node('p', 'turn-note',
          `${turnMode.label} (${done.requested_route}) is not enabled on this demo key yet, so ${served} answered.`))
      }
      el.log.scrollTop = el.log.scrollHeight
    } catch (error) {
      if (frame) cancelAnimationFrame(frame)
      paint()
      alexTurn.body.append(node('p', 'turn-note', error?.name === 'AbortError'
        ? 'Stopped.'
        : 'The stream was interrupted.'))
    } finally {
      clearInterval(ticker)
      alexTurn.turn.classList.remove('is-streaming')
      if (answer.trim() && !stale()) history.push({ role: 'assistant', content: answer })
      controller = null
      setBusy(false)
      resume()
    }
  }

  // ---- Voice ---------------------------------------------------------------------------------

  function setVoiceStatus(text, tone = '') {
    el.voiceStatus.className = `voice-status ${tone}`.trim()
    el.voiceStatus.textContent = text
    el.voiceStatus.hidden = !text
  }

  function showVoice() {
    el.mic.setAttribute('aria-pressed', String(dictating))
    el.conversation.setAttribute('aria-pressed', String(conversation))
    const current = VOICE_LANGS.find(item => item.id === lang) ?? VOICE_LANGS[0]
    el.voiceLang.textContent = current.label
    el.voiceLang.title = `Voice language: ${current.name}. Press to change.`
    el.voiceLang.hidden = !(conversation || dictating)
    root.toggleAttribute('data-conversation', conversation)
  }

  const LISTENING = 'Listening… Your browser turns your voice into text; Alexandria receives only the text.'

  function hear() {
    if (!voice.support.recognition) {
      endVoice(voiceError('unsupported'))
      return
    }
    voice.listen(lang).then(started => {
      if (started && (conversation || dictating)) setVoiceStatus(LISTENING)
    })
  }

  // Hands-free: once Alex is silent and no reply is on its way, it listens again.
  function resume() {
    if (conversation && !controller && !voice.speaking && !voice.listening) hear()
  }

  function endVoice(message = '', tone = 'error') {
    conversation = false
    dictating = false
    silences = 0
    voice.stop()
    orb?.setLevel?.(null)
    showVoice()
    setVoiceStatus(message, message ? tone : '')
  }

  // Stops Alex mid-sentence and mid-stream: the visitor spoke, typed or pressed a key.
  function interrupt() {
    voice.cancelSpeech()
    controller?.abort()
  }

  const voice = createVoice({
    state(name) {
      if (name === 'off') delete root.dataset.voice
      else root.dataset.voice = name
      if (!controller) setPhase('ready')
    },
    interim(text) {
      if (dictating) {
        el.input.value = `${dictationBase}${dictationBase && text ? ' ' : ''}${text}`.slice(0, MAX_CHARS)
        fitInput()
      } else if (conversation) {
        setVoiceStatus(`“${text}”`)
      }
    },
    final(text) {
      silences = 0
      if (dictating) {
        el.input.value = `${dictationBase}${dictationBase ? ' ' : ''}${text}`.slice(0, MAX_CHARS)
        fitInput()
        endVoice()
        el.input.focus()
      } else if (conversation) {
        setVoiceStatus(`“${text}”`)
        send(text.slice(0, MAX_CHARS), { speak: true })
      }
    },
    silence() {
      if (dictating) {
        endVoice()
        return
      }
      if (!conversation || controller || voice.speaking) return
      silences += 1
      // Three quiet rounds in a row: the conversation rests instead of holding the microphone.
      if (silences >= 3) endVoice('Conversation paused after a long silence. Press Conversation to talk again.', '')
      else hear()
    },
    error(code) {
      endVoice(voiceError(code))
    },
    bargeIn() {
      if (!conversation) return
      interrupt()
      hear()
    },
    spoken() {
      resume()
    },
  })

  el.mic.addEventListener('click', () => {
    if (dictating || conversation) {
      interrupt()
      endVoice()
      return
    }
    if (!voice.support.recognition) {
      endVoice(voiceError('unsupported'))
      return
    }
    dictating = true
    dictationBase = el.input.value.trim()
    orb?.setLevel?.(() => voice.level())
    showVoice()
    hear()
  })
  el.conversation.addEventListener('click', () => {
    if (conversation) {
      interrupt()
      endVoice()
      return
    }
    if (!voice.support.recognition) {
      endVoice(voiceError('unsupported'))
      return
    }
    dictating = false
    conversation = true
    silences = 0
    orb?.setLevel?.(() => voice.level())
    showVoice()
    if (!voice.support.synthesis) setVoiceStatus('This browser cannot speak replies aloud, so Alex will answer in text.', '')
    if (!controller) hear()
  })
  el.voiceLang.addEventListener('click', () => {
    const index = VOICE_LANGS.findIndex(item => item.id === lang)
    lang = VOICE_LANGS[(index + 1) % VOICE_LANGS.length].id
    showVoice()
    if (voice.listening) hear()
  })

  // ---- Composer ------------------------------------------------------------------------------

  el.modes.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button || controller || attachment) return
    mode = MODES.find(item => item.id === button.value) ?? mode
    for (const item of el.modes.querySelectorAll('button')) {
      item.setAttribute('aria-pressed', String(item === button))
    }
    setPhase('ready')
  })
  el.prompts.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (button) send(button.textContent)
  })
  el.form.addEventListener('submit', event => {
    event.preventDefault()
    send(el.input.value, { fromComposer: true })
  })
  el.input.addEventListener('input', () => {
    fitInput()
    // Typing over Alex's voice stops it.
    if (voice.speaking) {
      interrupt()
      resume()
    }
  })
  el.input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault()
      send(el.input.value, { fromComposer: true })
    }
  })
  root.addEventListener('keydown', event => {
    if (event.key === 'Escape' && (voice.speaking || voice.listening)) {
      interrupt()
      endVoice()
    }
  })
  el.stop.addEventListener('click', () => {
    voice.cancelSpeech()
    controller?.abort()
  })
  el.clear.addEventListener('click', () => {
    generation += 1
    voice.cancelSpeech()
    controller?.abort()
    history = []
    measured = {}
    for (const turn of el.log.querySelectorAll('.turn')) turn.remove()
    showStarted()
    if (Date.now() >= blockedUntil) clearStatus()
    setPhase('ready')
    el.input?.focus()
    resume()
  })

  el.attach.addEventListener('click', () => el.file.click())
  el.file.addEventListener('change', () => {
    const file = el.file.files?.[0]
    el.file.value = ''
    attach(file)
  })
  el.attachmentRemove.addEventListener('click', () => {
    setAttachment(null)
    el.input.focus()
  })
  // A picture pasted into the composer or dropped anywhere on Alex is attached.
  el.input.addEventListener('paste', event => {
    const file = firstImage(event.clipboardData?.files)
    if (!file) return
    event.preventDefault()
    attach(file)
  })
  const carriesFiles = event => [...(event.dataTransfer?.types ?? [])].includes('Files')
  let dragDepth = 0
  root.addEventListener('dragenter', event => {
    if (!carriesFiles(event)) return
    event.preventDefault()
    dragDepth += 1
    root.setAttribute('data-drop', '')
  })
  root.addEventListener('dragover', event => {
    if (carriesFiles(event)) event.preventDefault()
  })
  root.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1)
    if (!dragDepth) root.removeAttribute('data-drop')
  })
  root.addEventListener('drop', event => {
    if (!carriesFiles(event)) return
    event.preventDefault()
    dragDepth = 0
    root.removeAttribute('data-drop')
    const file = firstImage(event.dataTransfer.files)
    if (file) attach(file)
    else setStatus('error', IMAGE_ERRORS.IMAGE_TYPE)
  })

  renderModes()
  renderPrompts()
  showVoice()
  showStarted()
  setBusy(false)
  root.dataset.ready = 'true'
  return {
    send,
    // Route list prices from open.json, keyed by model id, for a receipt whose stream names none.
    setPrices(next) {
      prices = next
    },
  }
}
