// Streamdown-powered streaming Markdown renderer for Alexandria chat surfaces.
// Built on Vercel's official remend@1.5.1 (Apache-2.0) streaming repair engine
// and marked@18.2.0 (MIT) GFM lexer, rendered strictly through safe DOM nodes
// (safe createElement/textContent only, hardened links, block memoization).
import { node } from './dom.js?v=65c78283'
import { marked } from './marked.js?v=65c78283'
import remend from './remend.js?v=65c78283'

const INCOMPLETE_LINK_HREF = 'streamdown:incomplete-link'
const SAFE_BASE_ORIGIN = 'https://automagik.si'
const HOST_CACHE = new WeakMap()

// Lightweight syntax tokenizer for safe DOM highlighting (preserves exact code.textContent).
const TOKEN_RE = /(#[^\n]*|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?<=^|\s)--?[a-zA-Z][\w-]*|(?<![.\w-])(?:const|let|var|function|return|async|await|import|export|from|class|def|pass|if|else|elif|for|while|in|try|except|catch|finally|throw|new|true|false|null|None|True|False|sudo|docker|python3?|bash|sh|curl|git|export)(?![\w-])|(?<![.\w-])\d+(?:\.\d+)?(?:x|ms|s|GB|GiB|MB|KB|K|M|%|W|Wh)?(?![\w-]))/gm

export function safeMarkdownHref(raw) {
  const value = String(raw ?? '').trim()
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return null
  if (value === INCOMPLETE_LINK_HREF) return INCOMPLETE_LINK_HREF
  if (value.startsWith('#')) return value
  if (value.startsWith('/')) {
    if (value.startsWith('//') || value.includes('\\')) return null
    try {
      const resolved = new URL(value, SAFE_BASE_ORIGIN)
      return resolved.origin === SAFE_BASE_ORIGIN ? value : null
    } catch {
      return null
    }
  }
  try {
    const parsed = new URL(value)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:') {
      return value
    }
  } catch {
    // Reject malformed or non-absolute relative schemes.
  }
  return null
}

function attachCopyAction(button, getText, idleLabel) {
  button.type = 'button'
  button.addEventListener('click', () => {
    const value = getText()
    if (!navigator.clipboard?.writeText) {
      button.textContent = 'Unavailable'
      return
    }
    navigator.clipboard.writeText(value).then(() => {
      button.textContent = 'Copied!'
      button.dataset.copied = 'true'
      setTimeout(() => {
        button.textContent = idleLabel
        delete button.dataset.copied
      }, 1500)
    }).catch(() => {
      button.textContent = 'Unavailable'
    })
  })
}

function cellPlainText(cell) {
  if (typeof cell?.text === 'string' && !cell.tokens?.length) return cell.text
  const parts = []
  const walk = tokens => {
    for (const tok of tokens ?? []) {
      if (tok.tokens?.length) walk(tok.tokens)
      else if (typeof tok.text === 'string') parts.push(tok.text)
    }
  }
  walk(cell?.tokens)
  return parts.join('') || String(cell?.text ?? '')
}

function csvCell(text) {
  const clean = String(text ?? '').replace(/\r?\n/g, ' ').trim()
  return /[",\n]/.test(clean) ? `"${clean.replace(/"/g, '""')}"` : clean
}

export function tableToCsv(token) {
  const lines = []
  if (Array.isArray(token?.header)) {
    lines.push(token.header.map(cell => csvCell(cellPlainText(cell))).join(','))
  }
  for (const row of token?.rows ?? []) {
    lines.push(row.map(cell => csvCell(cellPlainText(cell))).join(','))
  }
  return lines.join('\n')
}

function appendHighlightedCode(codeEl, source, lang) {
  const cleanLang = String(lang ?? '').toLowerCase()
  const highlightable = !cleanLang || /^(?:bash|sh|shell|zsh|js|javascript|ts|typescript|mjs|py|python|json|yaml|yml|toml|env|dockerfile|sql|css)$/.test(cleanLang)
  if (!highlightable || source.length > 16000) {
    codeEl.textContent = source
    return
  }
  TOKEN_RE.lastIndex = 0
  let last = 0
  for (const match of source.matchAll(TOKEN_RE)) {
    if (match.index > last) codeEl.append(source.slice(last, match.index))
    const tok = match[0]
    let cls = 'sd-tok-kw'
    if (tok.startsWith('#') || tok.startsWith('//')) cls = 'sd-tok-cmt'
    else if (tok.startsWith('"') || tok.startsWith("'")) cls = 'sd-tok-str'
    else if (tok.startsWith('-')) cls = 'sd-tok-flag'
    else if (/^\d/.test(tok)) cls = 'sd-tok-num'
    codeEl.append(node('span', cls, tok))
    last = match.index + tok.length
  }
  if (last < source.length) codeEl.append(source.slice(last))
}

function renderInlineTokens(target, tokens) {
  for (const tok of tokens ?? []) {
    switch (tok.type) {
      case 'text':
        if (tok.tokens?.length) renderInlineTokens(target, tok.tokens)
        else target.append(tok.text ?? '')
        break
      case 'escape':
        target.append(tok.text ?? '')
        break
      case 'strong': {
        const el = node('strong')
        if (tok.tokens?.length) renderInlineTokens(el, tok.tokens)
        else el.textContent = tok.text ?? ''
        target.append(el)
        break
      }
      case 'em': {
        const el = node('em')
        if (tok.tokens?.length) renderInlineTokens(el, tok.tokens)
        else el.textContent = tok.text ?? ''
        target.append(el)
        break
      }
      case 'del': {
        const el = node('del')
        if (tok.tokens?.length) renderInlineTokens(el, tok.tokens)
        else el.textContent = tok.text ?? ''
        target.append(el)
        break
      }
      case 'codespan':
        target.append(node('code', 'sd-inline-code', tok.text ?? ''))
        break
      case 'br':
        target.append(node('br'))
        break
      case 'link': {
        const href = safeMarkdownHref(tok.href)
        if (href === INCOMPLETE_LINK_HREF) {
          const span = node('span', 'sd-link is-pending')
          if (tok.tokens?.length) renderInlineTokens(span, tok.tokens)
          else span.textContent = tok.text ?? ''
          target.append(span)
        } else if (href) {
          const a = node('a', 'sd-link')
          a.href = href
          if (tok.title) a.title = tok.title
          if (/^https?:/i.test(href)) {
            a.target = '_blank'
            a.rel = 'noopener noreferrer'
          }
          if (tok.tokens?.length) renderInlineTokens(a, tok.tokens)
          else a.textContent = tok.text ?? href
          target.append(a)
        } else if (tok.tokens?.length) {
          renderInlineTokens(target, tok.tokens)
        } else {
          target.append(tok.text ?? '')
        }
        break
      }
      case 'image': {
        // Never emit remote <img> tags from untrusted LLM markdown (prevents tracking pixels & CSP violations).
        const label = tok.text || tok.title || 'Image'
        const href = safeMarkdownHref(tok.href)
        if (href && href !== INCOMPLETE_LINK_HREF && /^https?:/i.test(href)) {
          const a = node('a', 'sd-link', label)
          a.href = href
          a.target = '_blank'
          a.rel = 'noopener noreferrer'
          target.append(a)
        } else {
          target.append(label)
        }
        break
      }
      case 'checkbox': {
        const box = node('input', 'sd-checkbox')
        box.type = 'checkbox'
        box.checked = Boolean(tok.checked)
        box.disabled = true
        box.setAttribute('aria-label', tok.checked ? 'Completed item' : 'Incomplete item')
        target.append(box)
        break
      }
      case 'html':
        // Inert plain text only (zero HTML parsing).
        target.append(tok.text ?? tok.raw ?? '')
        break
      default:
        if (tok.tokens?.length) renderInlineTokens(target, tok.tokens)
        else if (typeof tok.text === 'string') target.append(tok.text)
        break
    }
  }
}

function renderCodeBlock(tok) {
  const wrap = node('div', 'sd-code-block')
  const lang = String(tok.lang ?? '').trim().split(/\s+/)[0] || ''
  const head = node('div', 'sd-code-head')
  head.append(node('span', 'sd-code-lang', lang || 'code'))
  const copyBtn = node('button', 'chat-code-copy sd-copy-btn', 'Copy')
  const rawCode = String(tok.text ?? '')
  attachCopyAction(copyBtn, () => rawCode, 'Copy')
  head.append(copyBtn)

  const pre = node('pre', 'chat-code sd-code-pre')
  if (lang) pre.dataset.lang = lang
  const codeEl = node('code')
  appendHighlightedCode(codeEl, rawCode, lang)
  pre.append(codeEl)
  wrap.append(head, pre)
  return wrap
}

function renderTableBlock(tok) {
  const wrap = node('div', 'sd-table-wrap')
  const head = node('div', 'sd-table-head')
  const rowCount = tok.rows?.length ?? 0
  head.append(node('span', 'sd-table-label', `Table · ${rowCount} ${rowCount === 1 ? 'row' : 'rows'}`))
  const actions = node('div', 'sd-table-actions')
  const copyCsvBtn = node('button', 'sd-copy-btn', 'Copy CSV')
  attachCopyAction(copyCsvBtn, () => tableToCsv(tok), 'Copy CSV')
  const copyMdBtn = node('button', 'sd-copy-btn', 'Copy MD')
  attachCopyAction(copyMdBtn, () => String(tok.raw ?? '').trim(), 'Copy MD')
  actions.append(copyCsvBtn, copyMdBtn)
  head.append(actions)

  const scroll = node('div', 'sd-table-scroll')
  scroll.tabIndex = 0
  scroll.setAttribute('role', 'region')
  scroll.setAttribute('aria-label', 'Markdown table')

  const table = node('table', 'sd-table')
  const thead = node('thead')
  const headerRow = node('tr')
  const aligns = tok.align ?? []
  for (const [idx, cell] of (tok.header ?? []).entries()) {
    const th = node('th')
    th.scope = 'col'
    if (aligns[idx]) th.dataset.align = aligns[idx]
    if (cell.tokens?.length) renderInlineTokens(th, cell.tokens)
    else th.textContent = cell.text ?? ''
    headerRow.append(th)
  }
  thead.append(headerRow)

  const tbody = node('tbody')
  for (const row of tok.rows ?? []) {
    const tr = node('tr')
    for (const [idx, cell] of row.entries()) {
      const td = node('td')
      if (aligns[idx]) td.dataset.align = aligns[idx]
      if (cell.tokens?.length) renderInlineTokens(td, cell.tokens)
      else td.textContent = cell.text ?? ''
      tr.append(td)
    }
    tbody.append(tr)
  }

  table.append(thead, tbody)
  scroll.append(table)
  wrap.append(head, scroll)
  return wrap
}

function renderListItem(item) {
  const li = node('li', item.task ? 'sd-task-item' : '')
  if (item.task) {
    const box = node('input', 'sd-checkbox')
    box.type = 'checkbox'
    box.checked = Boolean(item.checked)
    box.disabled = true
    box.setAttribute('aria-label', item.checked ? 'Completed item' : 'Incomplete item')
    li.append(box)
  }
  const tokens = (item.tokens ?? []).filter(t => t.type !== 'checkbox')
  if (!tokens.length) {
    li.append(item.text ?? '')
    return li
  }
  for (const child of tokens) {
    if (child.type === 'text') {
      if (child.tokens?.length) renderInlineTokens(li, child.tokens)
      else li.append(child.text ?? '')
    } else if (child.type === 'paragraph') {
      if (item.loose) {
        const p = node('p')
        if (child.tokens?.length) renderInlineTokens(p, child.tokens)
        else p.textContent = child.text ?? ''
        li.append(p)
      } else if (child.tokens?.length) {
        renderInlineTokens(li, child.tokens)
      } else {
        li.append(child.text ?? '')
      }
    } else {
      const blockEl = renderBlockToken(child)
      if (blockEl) li.append(blockEl)
    }
  }
  return li
}

function renderBlockToken(tok) {
  switch (tok.type) {
    case 'space':
    case 'def':
      return null
    case 'heading': {
      // Map Markdown #..###### to h2..h6 so chat logs never introduce duplicate page <h1>s.
      const depth = Math.max(1, Math.min(6, Number(tok.depth) || 1))
      const tag = `h${Math.min(6, depth + 1)}`
      const el = node(tag, `sd-h sd-h${depth}`)
      if (tok.tokens?.length) renderInlineTokens(el, tok.tokens)
      else el.textContent = tok.text ?? ''
      return el
    }
    case 'paragraph': {
      const p = node('p', 'sd-p')
      if (tok.tokens?.length) renderInlineTokens(p, tok.tokens)
      else p.textContent = tok.text ?? ''
      return p
    }
    case 'text': {
      const p = node('p', 'sd-p')
      if (tok.tokens?.length) renderInlineTokens(p, tok.tokens)
      else p.textContent = tok.text ?? ''
      return p
    }
    case 'hr':
      return node('hr', 'sd-hr')
    case 'code':
      return renderCodeBlock(tok)
    case 'table':
      return renderTableBlock(tok)
    case 'blockquote': {
      const quote = node('blockquote', 'sd-blockquote')
      for (const child of tok.tokens ?? []) {
        const childEl = renderBlockToken(child)
        if (childEl) quote.append(childEl)
      }
      return quote
    }
    case 'list': {
      const list = node(tok.ordered ? 'ol' : 'ul', tok.ordered ? 'sd-ol' : 'sd-ul')
      if (tok.ordered && tok.start && tok.start !== 1) list.start = tok.start
      for (const item of tok.items ?? []) list.append(renderListItem(item))
      return list
    }
    case 'html': {
      const text = String(tok.text ?? tok.raw ?? '').trim()
      return text ? node('p', 'sd-p', text) : null
    }
    default: {
      const text = String(tok.text ?? tok.raw ?? '').trim()
      return text ? node('p', 'sd-p', text) : null
    }
  }
}

function lexStreamdown(rawText) {
  const input = String(rawText ?? '')
  if (!input) return { tokens: [], hasDef: false }
  try {
    const healed = remend(input)
    const rawTokens = marked.lexer(healed, { gfm: true, breaks: false })
    let hasDef = false
    const tokens = []
    for (const t of rawTokens) {
      if (t.type === 'def') {
        hasDef = true
        continue
      }
      if (t.type === 'space') continue
      if ((t.type === 'html' || t.type === 'text') && !String(t.text ?? t.raw ?? '').trim()) continue
      tokens.push(t)
    }
    return { tokens, hasDef }
  } catch {
    // Deeply nested pathological markdown (e.g. thousands of nested blockquotes) degrades cleanly.
    return {
      tokens: [{ type: 'paragraph', raw: input, text: input, tokens: [{ type: 'text', text: input }] }],
      hasDef: false,
    }
  }
}

export function parseStreamdownTokens(rawText) {
  return lexStreamdown(rawText).tokens
}

export function renderStreamdown(host, rawText, { streaming = false } = {}) {
  if (!host) return
  host.classList.add('sd-root')
  host.dataset.streaming = streaming ? 'true' : 'false'

  try {
    const { tokens, hasDef } = lexStreamdown(rawText)
    if (!tokens.length) {
      HOST_CACHE.delete(host)
      host.replaceChildren()
      return
    }

    const prev = hasDef ? [] : (HOST_CACHE.get(host) ?? [])
    let shared = 0
    while (
      shared < prev.length
      && shared < tokens.length
      && prev[shared].key === `${tokens[shared].type}:${tokens[shared].raw}`
      && host.childNodes[shared] === prev[shared].el
    ) {
      shared += 1
    }

    // Remove stale trailing nodes while preserving already-completed memoized blocks in place.
    while (host.childNodes.length > shared) {
      host.lastChild.remove()
    }

    const nextCache = prev.slice(0, shared)
    for (let i = shared; i < tokens.length; i += 1) {
      const tok = tokens[i]
      const el = renderBlockToken(tok)
      if (!el) continue
      host.append(el)
      nextCache.push({ key: `${tok.type}:${tok.raw}`, el })
    }
    HOST_CACHE.set(host, nextCache)
  } catch {
    HOST_CACHE.delete(host)
    const fallback = String(rawText ?? '')
    host.replaceChildren(...(fallback ? [node('p', 'sd-p', fallback)] : []))
  }
}
