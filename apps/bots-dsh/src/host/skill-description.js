import { readFileSync } from 'node:fs'
import { credentialShapes } from './redact.js'
import { parseSkillMd } from './skill-check.js'
import { textSkillFields, textSkillMd } from './skill-library-rules.js'
import { CALL_TIMEOUT, RETRYABLE, checkLead, chooseReviewer, descriptionFrame, frameOptions, leadReviewer,
  reviewText } from './skill-review.js'

export const SKILL_DESCRIPTION_INSTRUCTIONS = readFileSync(new URL('./skill-description.md', import.meta.url), 'utf8')
export const PENDING_DESCRIPTION = 'Pending.'
export const DESCRIPTION_REFUSED = 'DESCRIPTION_REFUSED'
export const DESCRIPTION_FAILED = 'Not saved: the model could not write a valid one-line description for this skill. Make sure the skill clearly says what it does, then try again.'
export const quoteDescription = value => JSON.stringify(value ?? '')
  .replace(/[\u2028\u2029\ufeff]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))

export function withDescription(bytes, value) {
  if (!parseSkillMd(bytes).ok) return bytes
  const hasBom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const bom = hasBom ? '\uFEFF' : ''
  if (!hasBom) {
    let fields
    try { fields = textSkillFields(bytes) } catch { /* Use the original frontmatter layout. */ }
    if (fields) {
      const { name, body } = fields
      return value === undefined ? Buffer.from(`---\nname: ${name}\n---\n\n${body}\n`)
        : textSkillMd({ name, description: value, content: body })
    }
  }

  const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replaceAll('\r\n', '\n').split('\n')
  const end = lines.indexOf('---', 1)
  const out = [lines[0]]
  let insertAt = 1
  for (let i = 1; i < end; i++) {
    const start = i
    const match = /^([\w-]+):\s*(.*?)\s*$/.exec(lines[i])
    if (match) {
      const [, , field] = match
      while (i + 1 < end && (/^\s/.test(lines[i + 1]) || !field && lines[i + 1].startsWith('- '))) i++
    }
    if (match?.[1] === 'description') continue
    out.push(...lines.slice(start, i + 1))
    if (match?.[1] === 'name') insertAt = out.length
  }
  if (value !== undefined) out.splice(insertAt, 0, `description: ${quoteDescription(value)}`)
  return Buffer.from(bom + out.concat(lines.slice(end)).join('\n'))
}

function descriptionReply(text, token) {
  const line = String(text ?? '').trim()
  if (line === DESCRIPTION_REFUSED) return { why: 'refused' }
  // Older readers count UTF-16 units, which can outnumber code points.
  if (!line || [...line].length > 200 || line.length > 200 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(line) ||
      /[`*#|<>\[\]{}"“”«»!\\]/u.test(line) || /^['‘’]|['‘’]$/u.test(line) ||
      /^\s*[\p{L}\p{N} _-]{1,40}\s*:/u.test(line) || !/[.。]$/u.test(line) || line.endsWith('..') ||
      line.includes('://') || line.includes('www.') || line.includes('@') ||
      /(^|\s)(~|\.{1,2})?\//u.test(line) || /[A-Za-z]:\\/.test(line) ||
      line.includes(DESCRIPTION_REFUSED) || line.includes(token) || credentialShapes(line) !== line) {
    return { why: 'invalid' }
  }
  return { line }
}

const prompt = frame => ({
  system: SKILL_DESCRIPTION_INSTRUCTIONS,
  messages: [{ role: 'user', content: [{ type: 'text', text: frame.message }] }],
})

async function askNative(rt, options, frame, check) {
  const signal = AbortSignal.timeout(CALL_TIMEOUT)
  const live = () => { signal.throwIfAborted(); check() }
  let dispatched = false
  const dispatch = () => {
    live()
    // The auxiliary assembler can retry transient transport errors.
    if (dispatched) throw new Error('The description request already started.')
    dispatched = true
  }
  let abort
  try {
    live()
    const stopped = new Promise((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
    })
    const request = { ...options, tools: [], purpose: 'compaction', signal, ...prompt(frame) }
    const response = await Promise.race([stopped, rt.assembleLlm(request, {
      check: live, dispatch: { check: dispatch }, requireProviderFinish: true,
    })])
    if (response.observedFinish?.kind !== 'stop') {
      return { why: response.finish.kind === 'error' ? 'provider-error' : 'incomplete' }
    }
    return { text: reviewText(response.blocks()) }
  } catch (error) {
    return { why: error?.code === 'bot/reviewer-changed' ? 'reviewer-changed' : signal.aborted ? 'timeout' : 'provider-error' }
  } finally {
    if (abort) signal.removeEventListener('abort', abort)
  }
}

async function askAside(rt, bound, frame, check) {
  const reservations = rt.machineReservations
  let release
  try {
    check()
    release = reservations?.workStarted?.(bound.provider)
    const { text } = await bound.service.answerReview({
      provider: bound.provider, model: bound.model, effort: bound.effort, purpose: 'review', timeoutMs: CALL_TIMEOUT,
      accountGeneration: bound.generation, binding: bound.binding, check,
      admit: async () => {
        if (await reservations?.imageGate?.(bound.provider)) {
          throw Object.assign(new Error('The account is reserved.'), { code: 'acp/aside-unavailable' })
        }
        check()
      },
      readPrompt: () => {
        const fields = prompt(frame)
        const masked = rt.redactModelFields?.(fields) ?? fields
        return { system: masked.system, text: masked.messages[0].content[0].text }
      },
      onPartial: () => {},
    })
    return { text }
  } catch (error) {
    const reasons = {
      'acp/aside-timeout': 'timeout',
      'acp/aside-cut-off': 'incomplete',
      'acp/aside-unavailable': 'unavailable',
      'acp/aside-tool-refused': 'tool-refused',
      'acp/aside-reviewer-model': 'mixed-reviewer',
      'bot/reviewer-changed': 'reviewer-changed',
    }
    return { why: Object.hasOwn(reasons, error?.code) ? reasons[error.code] : 'provider-error' }
  } finally {
    release?.()
  }
}

export async function writeSkillDescription(rt, { name, bytes }, { check }) {
  const route = await chooseReviewer(rt)
  check()
  const source = withDescription(bytes, undefined)
  let frame
  try { frame = descriptionFrame(name, source, SKILL_DESCRIPTION_INSTRUCTIONS) }
  catch { return { why: 'coverage' } }

  const result = route ? await askNative(rt, await frameOptions(rt, route), frame, check) : { why: 'no-model' }
  check()
  if (Object.hasOwn(result, 'text')) return descriptionReply(result.text, frame.token)
  if (!RETRYABLE.has(result.why)) return result

  const bound = await leadReviewer(rt, route?.ref)
  check()
  if (!bound) return result
  if (bound.unsupported) return { why: 'lead-unsupported' }
  let fallbackFrame
  try { fallbackFrame = descriptionFrame(name, source, SKILL_DESCRIPTION_INSTRUCTIONS) }
  catch { return { why: 'coverage', via: 'fallback' } }
  const live = () => { check(); checkLead(rt, bound) }
  const fallback = bound.connectedBy === 'acp' ? await askAside(rt, bound, fallbackFrame, live)
    : await askNative(rt, await frameOptions(rt, bound), fallbackFrame, live)
  check()
  try { checkLead(rt, bound) } catch (error) {
    if (error?.code !== 'bot/reviewer-changed') throw error
    return { why: 'reviewer-changed', via: 'fallback' }
  }
  return Object.hasOwn(fallback, 'text') ? descriptionReply(fallback.text, fallbackFrame.token) : { ...fallback, via: 'fallback' }
}
