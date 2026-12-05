// Lightweight malformed tool history detector & orphan tool_use HTTP 400 classifier.
// Detects unmatched tool_use / tool-call blocks or orphan tool_result blocks so clean-part
// recovery can rotate out of a damaged Session without dragging in full log rewriting.

const ORPHAN_TOOL_ERROR_TEXT = /(?:\btool_use(?:_id)?\b.*\btool_result\b|\btool_result\b.*\btool_use(?:_id)?\b|\btool_calls?\b.*\btool_call_id\b|\btool_call_id\b.*\btool_calls?\b|\btool_call_id\b[^.\n]{0,80}\b(?:not\s+found|missing|without\s+(?:a\s+)?(?:corresponding|preceding|matching)|has\s+no\s+(?:corresponding|matching)|did\s+not\s+have\s+response|must\s+(?:be\s+followed\s+by|have\s+a\s+(?:preceding|corresponding)))\b|\b(?:unmatched|orphan(?:ed)?|unexpected)\s+[`'"]?(?:tool_(?:use|result|call)(?:_id)?|tool_call_id)\b|\bwithout\s+(?:a\s+corresponding\s+)?[`'"]?tool_(?:use|result|call)\b|\borphan(?:ed)?\s+tool(?:_(?:use|result|call))?\b|no\s+tool\s+call\s+found\s+for\s+(?:function|tool)\s+call\s+output|messages\s+with\s+role\s+['"]?tool['"]?\s+must\s+be\s+a\s+response\s+to\s+a\s+preceding\s+message)/i

export function isOrphanToolUseError(failure) {
  if (!failure || typeof failure !== 'object') return false
  const status = failure.status
  if (status !== undefined && status !== 400) return false
  const msg = String(failure.message ?? failure.rawMessage ?? '')
  return ORPHAN_TOOL_ERROR_TEXT.test(msg)
}

const toolCallIdsOf = (message) => {
  const ids = []
  if (Array.isArray(message?.toolCalls)) {
    for (const call of message.toolCalls) {
      if (typeof call?.id === 'string' && call.id !== '') ids.push(call.id)
    }
  }
  if (Array.isArray(message?.content)) {
    for (const block of message.content) {
      if ((block?.type === 'tool-call' || block?.type === 'tool_use') && typeof (block.toolCallId ?? block.id) === 'string') {
        const id = block.toolCallId ?? block.id
        if (id !== '') ids.push(id)
      }
    }
  }
  return ids
}

const toolResultIdsOf = (message) => {
  const ids = []
  if (typeof message?.toolCallId === 'string' && message.toolCallId !== '') {
    ids.push(message.toolCallId)
  }
  if (Array.isArray(message?.content)) {
    for (const block of message.content) {
      if ((block?.type === 'tool-result' || block?.type === 'tool_result') && typeof (block.toolCallId ?? block.tool_use_id) === 'string') {
        const id = block.toolCallId ?? block.tool_use_id
        if (id !== '') ids.push(id)
      }
    }
  }
  return ids
}

export function findMalformedToolHistory(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return { malformed: false }
  let pending = new Set()

  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    if (message.role === 'assistant') {
      if (pending.size > 0) {
        return { malformed: true, kind: 'orphan-tool-use', callIds: [...pending] }
      }
      const calls = toolCallIdsOf(message)
      for (const id of calls) pending.add(id)
      continue
    }

    const results = toolResultIdsOf(message)
    if (message.role === 'tool' || results.length > 0) {
      for (const id of results) {
        if (!pending.has(id)) {
          return { malformed: true, kind: 'orphan-tool-result', callIds: [id] }
        }
        pending.delete(id)
      }
      continue
    }

    if (message.role === 'user' && pending.size > 0) {
      return { malformed: true, kind: 'orphan-tool-use', callIds: [...pending] }
    }
  }

  if (pending.size > 0) {
    return { malformed: true, kind: 'orphan-tool-use', callIds: [...pending] }
  }
  return { malformed: false }
}
