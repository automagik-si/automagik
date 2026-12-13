/** Server-sent events from a response body, as { event, data } with data parsed when it is JSON. */
export async function* sseEvents(body) {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true })
    let at
    while ((at = buffer.search(/\r?\n\r?\n/)) >= 0) {
      const block = buffer.slice(0, at)
      buffer = buffer.slice(at).replace(/^\r?\n\r?\n/, '')
      let event = 'message'
      const data = []
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
      }
      if (data.length === 0) continue
      const text = data.join('\n')
      let parsed = text
      try { parsed = JSON.parse(text) } catch { parsed = text }
      yield { event, data: parsed }
    }
  }
}
