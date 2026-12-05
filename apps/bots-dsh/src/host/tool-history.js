// Lightweight malformed tool history detector & orphan tool_use HTTP 400 classifier.
// Detects unmatched tool_use / tool-call blocks or orphan tool_result blocks so clean-part
// recovery can rotate out of a damaged Session without dragging in full log rewriting.

const ORPHAN_TOOL_ERROR_TEXT = /(?:\btool_use(?:_id)?\b.*\btool_result\b|\btool_result\b.*\btool_use(?:_id)?\b|\btool_call_id\b|tool call result|unexpected\s+[`'"]?tool_(?:use|result)(?:_id)?|without\s+(?:a\s+corresponding\s+)?[`'"]?tool_(?:use|result)|orphan(?:ed)?\s+tool)/i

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
  const seenCalls = new Set()
  let pending = new Set()

  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    if (message.role === 'assistant') {
      if (pending.size > 0) {
        return { malformed: true, kind: 'orphan-tool-use', callIds: [...pending] }
      }
      const calls = toolCallIdsOf(message)
      for (const id of calls) {
        if (seenCalls.has(id)) {
          return { malformed: true, kind: 'duplicate-tool-use', callIds: [id] }
        }
        seenCalls.add(id)
        pending.add(id)
      }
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
