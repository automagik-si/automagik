// Dedicated Inference Alex specialist panel for /alexandria/recipes/.
// Reuses the live /api/alexandria/chat SSE proxy with validated context: 'recipes',
// grounded in live verified GPU recipes and gpu-economics telemetry.
import { byId, node } from './dom.js?v=064b1d25'
import {
  ENDPOINT, MAX_CHARS, MODES, buildPayload, detectHeroLocale, liveRate, parseSSE,
  presenceLine, receiptParts, renderRichText,
} from './hero-chat.js?v=064b1d25'

export const RECIPE_PROMPTS = Object.freeze({
  'en-US': Object.freeze([
    { label: 'RTX 5090 32GB', text: 'I have a single RTX 5090 32GB. Which verified recipe gives the fastest solo coding speed vs best multi-agent swarm throughput?' },
    { label: '2× 4060 Ti (No NVLink)', text: 'I have 2× RTX 4060 Ti 16GB with no NVLink/P2P. Which engine and recipe should I run for 131K coding agents vs 262K single-stream?' },
    { label: '24GB GPU (3090 / 4090)', text: 'I have a 24GB VRAM GPU (RTX 3090 or 4090). What fits cleanly with Q4+ weights and what are the tradeoffs?' },
    { label: '96GB Workstation', text: 'For a 96GB RTX PRO 6000 workstation running coding agents and vision, compare SGLang Pure BF16 KV, DFlash2, and Clean Power-Trio.' },
    { label: 'Rent vs Buy', text: 'At 200M tokens/month, should I stay on API, rent a GPU, or buy local hardware? Compare payback across the verified GPUs.' },
  ]),
  'pt-BR': Object.freeze([
    { label: 'RTX 5090 32GB', text: 'Tenho uma RTX 5090 32GB. Qual receita verificada dá a maior velocidade solo em código vs maior vazão para enxame de agentes?' },
    { label: '2× 4060 Ti (Sem NVLink)', text: 'Tenho 2× RTX 4060 Ti 16GB sem NVLink/P2P. Qual engine e receita usar para agentes de código em 131K vs contexto 262K?' },
    { label: 'GPU 24GB (3090 / 4090)', text: 'Tenho uma GPU de 24GB de VRAM (RTX 3090 ou 4090). O que roda bem com pesos Q4+ e quais são os limites?' },
    { label: 'Workstation 96GB', text: 'Em uma RTX PRO 6000 de 96GB para agentes de código e visão, compare SGLang Pure BF16 KV, DFlash2 e Clean Power-Trio.' },
    { label: 'Alugar vs Comprar', text: 'Com 200M de tokens por mês, vale ficar na API, alugar GPU ou comprar hardware local? Compare os números verificados.' },
  ]),
})

const RECIPES_MODES = MODES.filter(m => m.id === 'instant' || m.id === 'think' || m.id === 'deep')

function enhanceCodeBlocks(host) {
  for (const pre of host.querySelectorAll('pre.chat-code')) {
    if (pre.querySelector('.chat-code-copy')) continue
    const code = pre.querySelector('code')?.textContent ?? ''
    if (!code.trim()) continue
    const btn = node('button', 'chat-code-copy', 'Copy')
    btn.type = 'button'
    btn.addEventListener('click', () => {
      if (!navigator.clipboard?.writeText) {
        btn.textContent = 'Unavailable'
        return
      }
      navigator.clipboard.writeText(code).then(() => {
        btn.textContent = 'Copied!'
        setTimeout(() => { btn.textContent = 'Copy' }, 1500)
      }).catch(() => { btn.textContent = 'Unavailable' })
    })
    pre.append(btn)
  }
}

export function mountRecipesChat() {
  const root = byId('inference-alex')
  if (!root) return { ask: () => {} }

  const log = byId('recipes-chat-log')
  const promptsHost = byId('recipes-chat-prompts')
  const modesHost = byId('recipes-chat-modes')
  const form = byId('recipes-chat-form')
  const input = byId('recipes-chat-input')
  const sendBtn = byId('recipes-chat-send')
  const stopBtn = byId('recipes-chat-stop')
  const clearBtn = byId('recipes-chat-clear')
  const langBtn = byId('recipes-chat-lang')
  const presence = byId('recipes-chat-presence')
  const statusEl = byId('recipes-chat-status')
  const titleEl = byId('recipes-alex-title')

  const history = []
  let activeMode = RECIPES_MODES[0]
  let locale = 'en-US'
  let localePinned = false
  let controller = null
  let busy = false
  let requestSeq = 0

  function updateLocaleUI() {
    const pt = locale === 'pt-BR'
    if (titleEl) titleEl.textContent = pt ? 'Aléx de Inferência' : 'Inference Alex'
    if (langBtn) {
      langBtn.textContent = pt ? 'PT-BR' : 'EN'
      langBtn.setAttribute('aria-label', pt ? 'Idioma: Aléx de Inferência (Português)' : 'Language: Inference Alex (English)')
    }
    if (input) {
      input.placeholder = pt
        ? 'Diga sua GPU, VRAM e uso (ex.: RTX 4090 24GB, 2× 4060 Ti, Mac 64GB)…'
        : 'Tell me your GPU, VRAM, and workload (e.g. RTX 4090 24GB, 2× 4060 Ti, 96GB rig)…'
    }
    if (clearBtn) clearBtn.textContent = pt ? 'Limpar' : 'Clear'
    renderChips()
    if (!busy && presence) {
      presence.textContent = presenceLine('ready', { mode: activeMode, locale })
    }
  }

  function renderChips() {
    if (!promptsHost) return
    const list = RECIPE_PROMPTS[locale] ?? RECIPE_PROMPTS['en-US']
    promptsHost.replaceChildren(...list.map(item => {
      const btn = node('button', 'chip', item.label)
      btn.type = 'button'
      btn.addEventListener('click', () => sendMessage(item.text))
      return btn
    }))
  }

  function renderModes() {
    if (!modesHost) return
    modesHost.replaceChildren(...RECIPES_MODES.map(mode => {
      const btn = node('button', 'mode', mode.label)
      btn.type = 'button'
      btn.title = mode.detail
      btn.setAttribute('aria-pressed', String(mode.id === activeMode.id))
      btn.addEventListener('click', () => {
        if (busy) return
        activeMode = mode
        renderModes()
        if (presence) presence.textContent = presenceLine('ready', { mode: activeMode, locale })
      })
      return btn
    }))
  }

  function setStatus(message) {
    if (!statusEl) return
    if (!message) {
      statusEl.textContent = ''
      statusEl.hidden = true
      return
    }
    statusEl.textContent = message
    statusEl.hidden = false
  }

  function setBusy(nextBusy, phase = 'ready') {
    busy = nextBusy
    root.dataset.phase = phase
    if (log) log.setAttribute('aria-busy', String(nextBusy))
    if (sendBtn) sendBtn.hidden = nextBusy
    if (stopBtn) stopBtn.hidden = !nextBusy
    if (input) input.disabled = nextBusy
    for (const btn of promptsHost?.querySelectorAll('button') ?? []) btn.disabled = nextBusy
  }

  function appendTurn(role, text) {
    root.dataset.state = 'active'
    if (clearBtn) clearBtn.hidden = false
    const article = node('article', `turn ${role === 'user' ? 'turn-user' : 'turn-alex'}`)
    const label = node('p', 'turn-label', role === 'user'
      ? (locale === 'pt-BR' ? 'Você' : 'You')
      : (locale === 'pt-BR' ? 'Aléx de Inferência' : 'Inference Alex'))
    const body = node('div', 'turn-body')
    if (role === 'user') {
      body.append(node('p', '', text))
    } else if (text) {
      renderRichText(body, text)
      enhanceCodeBlocks(body)
    }
    const receipt = node('p', 'turn-receipt')
    receipt.hidden = true
    article.append(label, body, receipt)
    log.append(article)
    log.scrollTop = log.scrollHeight
    return { article, body, receipt }
  }

  async function sendMessage(rawText) {
    const text = String(rawText ?? '').trim().slice(0, MAX_CHARS)
    if (!text || busy) return
    if (!localePinned) {
      const detected = detectHeroLocale(text, locale)
      if (detected !== locale) {
        locale = detected
        updateLocaleUI()
      }
    }
    setStatus('')
    if (input) input.value = ''

    appendTurn('user', text)
    const assistant = appendTurn('assistant', '')
    const mode = activeMode
    const payload = buildPayload(mode, history, text, null, { locale, context: 'recipes' })
    const seq = ++requestSeq
    const activeController = new AbortController()
    controller = activeController
    setBusy(true, 'connecting')
    if (presence) presence.textContent = presenceLine('connecting', { mode, locale })

    const startedAt = performance.now()
    let firstTokenAt = null
    let route = mode.model
    let ttftMs = null
    let blended = null
    let accumulated = ''
    let gotDone = false

    try {
      const response = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify(payload),
        signal: activeController.signal,
      })
      if (seq !== requestSeq) return
      if (!response.ok || !response.body) {
        let code = ''
        try {
          const err = await response.json()
          code = err?.error ?? ''
        } catch { /* ignore */ }
        const pt = locale === 'pt-BR'
        const msg = response.status === 429
          ? (pt ? 'Limite temporário atingido — aguarde alguns segundos e tente novamente.' : 'Rate limit reached — wait a moment and try again.')
          : code === 'hero_chat_unconfigured'
            ? (pt ? 'Aléx de Inferência indisponível neste ambiente. Use a tabela ranqueada abaixo!' : 'Inference Alex is not configured in this environment. Use the ranked table below.')
            : (pt ? 'Não foi possível conectar ao Aléx de Inferência agora.' : 'Could not reach Inference Alex right now.')
        assistant.article.remove()
        setStatus(msg)
        return
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder('utf-8')
      let buffer = ''

      while (true) {
        const { done, value } = await reader.read()
        if (seq !== requestSeq) return
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const parsed = parseSSE(buffer)
        buffer = parsed.rest
        for (const ev of parsed.events) {
          if (ev.type === 'meta') {
            if (typeof ev.route === 'string') route = ev.route
            if (Number.isFinite(ev.route_usd_per_1m?.blended)) blended = ev.route_usd_per_1m.blended
          } else if (ev.type === 'thinking') {
            root.dataset.phase = 'thinking'
            if (presence) presence.textContent = presenceLine('thinking', { mode, locale })
          } else if (ev.type === 'delta' && typeof ev.text === 'string') {
            if (firstTokenAt === null) {
              firstTokenAt = performance.now()
              ttftMs = Math.round(firstTokenAt - startedAt)
              root.dataset.phase = 'streaming'
            }
            accumulated += ev.text
            renderRichText(assistant.body, accumulated)
            const elapsedS = (performance.now() - firstTokenAt) / 1000
            const rate = liveRate(accumulated.length, elapsedS)
            if (presence) presence.textContent = presenceLine('streaming', { mode, liveRate: rate, locale })
            log.scrollTop = log.scrollHeight
          } else if (ev.type === 'done') {
            gotDone = true
            const finalRate = Number.isFinite(ev.tok_per_s) ? ev.tok_per_s : null
            const finalTtft = Number.isFinite(ev.ttft_ms) ? ev.ttft_ms : ttftMs
            const energyWh = Number.isFinite(ev.energy_wh) ? ev.energy_wh : null
            const parts = receiptParts({
              route: ev.route ?? route,
              rate: finalRate,
              ttftMs: finalTtft,
              blended,
              energyWh,
              locale,
            })
            if (parts.length) {
              assistant.receipt.textContent = parts.join(' · ')
              assistant.receipt.hidden = false
            }
            if (presence) {
              presence.textContent = presenceLine('ready', { mode, ttftMs: finalTtft, rate: finalRate, locale })
            }
          } else if (ev.type === 'error') {
            setStatus(locale === 'pt-BR' ? 'A resposta foi interrompida antes do fim.' : 'The reply ended before completion.')
          }
        }
      }

      if (seq !== requestSeq) return
      if (accumulated.trim()) {
        enhanceCodeBlocks(assistant.body)
        history.push({ role: 'user', content: text }, { role: 'assistant', content: accumulated })
        while (history.length > 6) history.shift()
      } else if (!gotDone) {
        assistant.article.remove()
      }
    } catch (error) {
      if (seq !== requestSeq) return
      if (error?.name === 'AbortError') {
        if (accumulated.trim()) {
          enhanceCodeBlocks(assistant.body)
          history.push({ role: 'user', content: text }, { role: 'assistant', content: accumulated })
        } else {
          assistant.article.remove()
        }
      } else {
        assistant.article.remove()
        setStatus(locale === 'pt-BR' ? 'Erro de conexão com o Aléx de Inferência.' : 'Connection error talking to Inference Alex.')
      }
    } finally {
      if (seq === requestSeq) {
        controller = null
        setBusy(false, 'ready')
        if (!gotDone && presence) {
          presence.textContent = presenceLine('ready', { mode, locale })
        }
      }
    }
  }

  form?.addEventListener('submit', event => {
    event.preventDefault()
    sendMessage(input?.value ?? '')
  })

  input?.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault()
      sendMessage(input.value)
    }
  })

  stopBtn?.addEventListener('click', () => {
    controller?.abort()
  })

  clearBtn?.addEventListener('click', () => {
    requestSeq += 1
    if (busy) controller?.abort()
    controller = null
    setBusy(false, 'ready')
    history.length = 0
    log?.replaceChildren()
    root.dataset.state = 'idle'
    clearBtn.hidden = true
    setStatus('')
    if (presence) presence.textContent = presenceLine('ready', { mode: activeMode, locale })
  })

  langBtn?.addEventListener('click', () => {
    if (busy) return
    localePinned = true
    locale = locale === 'en-US' ? 'pt-BR' : 'en-US'
    updateLocaleUI()
  })

  renderModes()
  updateLocaleUI()

  return {
    ask(promptText) {
      root.scrollIntoView({ behavior: 'smooth', block: 'start' })
      if (busy) {
        requestSeq += 1
        controller?.abort()
        controller = null
        setBusy(false, 'ready')
        const lastTurn = log?.lastElementChild
        if (lastTurn?.classList?.contains('turn-alex') && !lastTurn.querySelector('.turn-body')?.textContent?.trim()) {
          lastTurn.remove()
        }
      }
      sendMessage(promptText)
    },
  }
}
