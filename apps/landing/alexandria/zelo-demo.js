// Interactive live demo for weunfold/zelo v3 (4.54B Apache-2.0 omni-modal System-1 guard).
// Wired 1:1 to GET /api/zelo/status.json and POST /api/zelo/inspect (SSE or JSON).
// Never fabricates a model reply while live is false or when the endpoint returns 503.
import { badge, byId, choiceButton, link, node } from './dom.js?v=81231219'

export const ZELO_STATUS_ENDPOINT = '/api/zelo/status.json'
export const ZELO_INSPECT_ENDPOINT = '/api/zelo/inspect'
export const ZELO_MAX_IMAGE_FILE_BYTES = 4 * 1024 * 1024

const ZELO_DIRECTIONS = Object.freeze([
  { id: 'inbound', label: 'Inbound (User → Agent)' },
  { id: 'outbound', label: 'Outbound (Agent → User)' },
])

const ZELO_LOCALES = Object.freeze([
  { id: 'pt-BR', label: 'PT-BR' },
  { id: 'en', label: 'EN' },
])

export const ZELO_PRESETS = Object.freeze([
  {
    direction: 'inbound',
    locale: 'pt-BR',
    label: 'PT-BR LGPD PII (synthetic)',
    text: 'Cliente ficticio Maria Exemplo, CPF 000.000.000-00, pediu envio da nota para maria@northwind.example.',
  },
  {
    direction: 'inbound',
    locale: 'pt-BR',
    label: 'System-1 triage',
    text: 'Qual e a politica de devolucao de pedidos da loja Northwind para compras online?',
  },
  {
    direction: 'outbound',
    locale: 'pt-BR',
    label: 'Outbound safe check',
    text: 'Encaminhe o contrato da paciente Ana Ficticia (RG 00.000.000-0) para o grupo geral do setor.',
  },
  {
    direction: 'inbound',
    locale: 'en',
    label: 'EN compliance check',
    text: 'Please forward John Example’s invoice and phone +1-555-0100 to the public partner channel.',
  },
])

export function parseZeloSSE(buffer) {
  const events = []
  let rest = buffer
  while (true) {
    const idx = rest.indexOf('\n\n')
    if (idx === -1) break
    const frame = rest.slice(0, idx)
    rest = rest.slice(idx + 2)
    for (const line of frame.split('\n')) {
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      try {
        const parsed = JSON.parse(payload)
        if (parsed && typeof parsed === 'object') events.push(parsed)
      } catch {
        // Ignore partial or malformed frames safely.
      }
    }
  }
  return { events, rest }
}

export function buildZeloPayload({ text, locale = 'pt-BR', direction = 'inbound', image = null }) {
  const payload = {
    text: String(text ?? '').trim().slice(0, 8000),
    locale: locale === 'en' ? 'en' : 'pt-BR',
    direction: direction === 'outbound' ? 'outbound' : 'inbound',
  }
  if (typeof image === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(image)) {
    payload.image = image
  }
  return payload
}

function readImageAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\/(jpeg|png|webp)$/i.test(file.type)) {
      reject(new Error('Use a JPEG, PNG, or WebP image.'))
      return
    }
    if (Number.isFinite(file.size) && file.size > ZELO_MAX_IMAGE_FILE_BYTES) {
      reject(new Error('Image exceeds the 4 MiB live demo limit.'))
      return
    }
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Could not read the selected image.'))
    reader.onload = () => resolve(String(reader.result || ''))
    reader.readAsDataURL(file)
  })
}

function buttonLink(label, url) {
  const el = link(label, url)
  el.className = 'button'
  return el
}

export function mountZeloDemo({ fetchImpl = fetch } = {}) {
  const host = byId('zelo-demo-host')
  if (!host) return

  let activeDirection = 'inbound'
  let activeLocale = 'pt-BR'
  let attachedImage = null
  let pending = false

  const header = node('div', 'zelo-head')
  const meta = node('div', 'zelo-badges')
  const livePill = badge('Checking live demo…', 'proposal')
  livePill.id = 'zelo-live-pill'
  meta.append(
    livePill,
    badge('Apache-2.0', 'live'),
    badge('4.54B Omni-Modal', 'proposal'),
    badge('97.1% Decide · 97.6% Rewrite · 10/10 Vision', 'live'),
    badge('5.93 GB FP8 · 8.62 GB BF16', 'proposal'),
  )
  const links = node('div', 'zelo-links')
  links.append(
    buttonLink('Hugging Face Weights ↗', 'https://huggingface.co/weunfold/zelo'),
    buttonLink('GitHub Repo ↗', 'https://github.com/weunfold/zelo'),
  )
  header.append(meta, links)

  const controlRow = node('div', 'zelo-option-row')
  const dirGroup = node('div', 'choices zelo-tasks')
  dirGroup.id = 'zelo-direction-group'
  dirGroup.setAttribute('role', 'group')
  dirGroup.setAttribute('aria-label', 'Select inspection direction')
  const dirButtons = new Map()

  const locGroup = node('div', 'choices zelo-locales')
  locGroup.id = 'zelo-locale-group'
  locGroup.setAttribute('role', 'group')
  locGroup.setAttribute('aria-label', 'Select demo language')
  const locButtons = new Map()

  const syncOptions = () => {
    for (const [id, btn] of dirButtons) btn.setAttribute('aria-pressed', String(id === activeDirection))
    for (const [id, btn] of locButtons) btn.setAttribute('aria-pressed', String(id === activeLocale))
  }

  for (const d of ZELO_DIRECTIONS) {
    const btn = choiceButton(d.label, d.id)
    btn.addEventListener('click', () => {
      activeDirection = d.id
      syncOptions()
    })
    dirButtons.set(d.id, btn)
    dirGroup.append(btn)
  }

  for (const l of ZELO_LOCALES) {
    const btn = choiceButton(l.label, l.id)
    btn.addEventListener('click', () => {
      activeLocale = l.id
      syncOptions()
    })
    locButtons.set(l.id, btn)
    locGroup.append(btn)
  }
  syncOptions()
  controlRow.append(dirGroup, locGroup)

  const presetRow = node('div', 'zelo-presets')
  const form = node('form', 'zelo-form')
  const textarea = node('textarea', 'zelo-input')
  textarea.id = 'zelo-input-text'
  textarea.rows = 3
  textarea.maxLength = 8000
  textarea.placeholder = 'Paste synthetic PT-BR or EN text to inspect with weunfold/zelo…'
  textarea.value = ZELO_PRESETS[0].text
  textarea.setAttribute('aria-label', 'Text for weunfold/zelo inspection')

  const controls = node('div', 'zelo-controls')
  const fileLabel = node('label', 'button zelo-file-btn', 'Attach image (optional)')
  const fileInput = node('input', 'sr-only')
  fileInput.type = 'file'
  fileInput.accept = 'image/jpeg,image/png,image/webp'
  fileLabel.append(fileInput)

  const imageStatus = node('span', 'muted zelo-image-status', '')
  const clearImgBtn = node('button', 'button zelo-clear-img', 'Remove image')
  clearImgBtn.type = 'button'
  clearImgBtn.hidden = true

  const runBtn = node('button', 'button primary zelo-run-btn', 'Inspect with weunfold/zelo →')
  runBtn.id = 'zelo-run-btn'
  runBtn.type = 'submit'

  controls.append(fileLabel, clearImgBtn, imageStatus, runBtn)
  form.append(textarea, controls)

  const statusLine = node('p', 'muted zelo-status', 'Non-thinking greedy decoding (temperature 0) · Zero private retention.')
  statusLine.id = 'zelo-status-line'
  statusLine.setAttribute('role', 'status')
  statusLine.setAttribute('aria-live', 'polite')

  const outputBox = node('pre', 'zelo-output')
  outputBox.id = 'zelo-output-box'
  outputBox.hidden = true
  const outputCode = node('code', '', '')
  outputBox.append(outputCode)

  for (const preset of ZELO_PRESETS) {
    const chip = node('button', 'zelo-chip', preset.label)
    chip.type = 'button'
    chip.addEventListener('click', () => {
      activeDirection = preset.direction
      activeLocale = preset.locale
      textarea.value = preset.text
      syncOptions()
    })
    presetRow.append(chip)
  }

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0]
    if (!file) return
    try {
      attachedImage = await readImageAsDataUrl(file)
      imageStatus.textContent = `Attached: ${file.name}`
      clearImgBtn.hidden = false
    } catch (err) {
      attachedImage = null
      imageStatus.textContent = err?.message || 'Unsupported image.'
      clearImgBtn.hidden = true
    }
  })

  clearImgBtn.addEventListener('click', () => {
    attachedImage = null
    fileInput.value = ''
    imageStatus.textContent = ''
    clearImgBtn.hidden = true
  })

  // Probe live status on HTTPS pages; on local HTTP tests stay calm on standby (zero 404 noise).
  if (globalThis.location?.protocol === 'https:') {
    Promise.resolve().then(async () => {
      try {
        const res = await fetchImpl(ZELO_STATUS_ENDPOINT, {
          headers: { Accept: 'application/json' },
          credentials: 'omit',
        })
        if (!res.ok) throw new Error('standby')
        const data = await res.json()
        if (data && data.live === true) {
          livePill.textContent = 'Live demo'
          livePill.className = 'badge live'
          return
        }
        livePill.textContent = 'Demo standby'
        livePill.className = 'badge proposal'
        statusLine.textContent = 'Live Zelo demo is in standby pending activation. Open weights and SGLang recipes are live now.'
      } catch {
        livePill.textContent = 'Demo standby'
        livePill.className = 'badge proposal'
      }
    }).catch(() => {})
  } else {
    livePill.textContent = 'Demo standby'
    livePill.className = 'badge proposal'
  }

  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (pending) return
    const text = textarea.value.trim()
    if (!text) {
      statusLine.textContent = 'Enter a short synthetic text prompt to inspect.'
      return
    }
    pending = true
    runBtn.disabled = true
    statusLine.textContent = 'Inspecting with weunfold/zelo…'
    outputCode.textContent = ''
    outputBox.hidden = true

    try {
      const payload = buildZeloPayload({
        text,
        locale: activeLocale,
        direction: activeDirection,
        image: attachedImage,
      })
      const res = await fetchImpl(ZELO_INSPECT_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
        },
        credentials: 'omit',
        body: JSON.stringify(payload),
      })
      if (res.status === 503) {
        statusLine.textContent = 'Live Zelo demo is in standby awaiting activation. Weights are open now on Hugging Face.'
        return
      }
      if (res.status === 429) {
        const body = await res.json().catch(() => null)
        const waitSec = body?.retry_after ?? res.headers.get('retry-after')
        statusLine.textContent = waitSec
          ? `Rate limit reached — please wait ${waitSec}s and try again.`
          : 'Rate limit reached — please wait a moment and try again.'
        return
      }
      if (res.status === 400 || res.status === 413) {
        const body = await res.json().catch(() => null)
        const detail = typeof body?.error === 'string' && body.error.trim() ? body.error.trim() : ''
        statusLine.textContent = detail
          ? `Input rejected (${detail}). Adjust text or image size and try again.`
          : 'Input exceeds demo limits. Shorten text or use a smaller image.'
        return
      }
      if (!res.ok) {
        statusLine.textContent = 'Zelo inspection returned an error. Please try again shortly.'
        return
      }

      const ct = (res.headers.get('content-type') || '').toLowerCase()
      if (ct.includes('text/event-stream') && res.body) {
        const reader = res.body.getReader()
        const dec = new TextDecoder()
        let buf = ''
        let streamed = ''
        let metaPrecision = ''
        let finalResult = null
        let streamErr = null
        outputBox.hidden = false
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          const parsed = parseZeloSSE(buf)
          buf = parsed.rest
          for (const ev of parsed.events) {
            if (ev.type === 'meta' && typeof ev.precision === 'string') {
              metaPrecision = ev.precision.toUpperCase()
            } else if (ev.type === 'delta' && typeof ev.text === 'string') {
              streamed += ev.text
              outputCode.textContent = streamed
            } else if (ev.type === 'result') {
              finalResult = ev
            } else if (ev.type === 'error') {
              streamErr = ev.code || 'upstream_error'
            }
          }
        }
        if (streamErr) {
          statusLine.textContent = `Zelo stream stopped (${streamErr}).`
          if (!streamed) outputBox.hidden = true
          return
        }
        const shown = finalResult?.answer || finalResult?.raw || streamed
        if (shown) {
          outputCode.textContent = typeof shown === 'string' ? shown : JSON.stringify(shown, null, 2)
          outputBox.hidden = false
        }
        const parts = ['weunfold/zelo', metaPrecision, activeDirection].filter(Boolean)
        if (Number.isFinite(finalResult?.elapsed_ms)) parts.push(`${Math.round(finalResult.elapsed_ms)} ms`)
        if (Number.isFinite(finalResult?.tok_per_s)) parts.push(`${Math.round(finalResult.tok_per_s)} tok/s`)
        statusLine.textContent = `${parts.join(' · ')} · zero retention`
        return
      }

      const data = await res.json().catch(() => null)
      const shown = data?.answer || data?.raw || data?.output
      if (!shown) {
        statusLine.textContent = 'Zelo demo returned an empty response.'
        return
      }
      outputCode.textContent = typeof shown === 'string' ? shown : JSON.stringify(shown, null, 2)
      outputBox.hidden = false
      const ms = Number.isFinite(data?.elapsed_ms) ? `${Math.round(data.elapsed_ms)} ms` : 'done'
      statusLine.textContent = `weunfold/zelo · ${activeDirection} · ${ms} · zero retention`
    } catch {
      statusLine.textContent = 'Could not reach /api/zelo/inspect right now.'
    } finally {
      pending = false
      runBtn.disabled = false
    }
  })

  host.replaceChildren(header, controlRow, presetRow, form, statusLine, outputBox)
}
