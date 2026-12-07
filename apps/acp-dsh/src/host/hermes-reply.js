// STOPGAP pending a Hermes-side fix: Hermes over ACP (acp-hermes only) ends a reply by sending it
// again in one agent_message_chunk, sometimes with its "💭 **Reasoning:**" block first, then the
// status footer of its terminal UI, `<model> · <N>% · <cwd>`, which shows the person's folder.
// Seen on the wire (stored Hermes turns, 12-06): the body streams in deltas starting "\n\n", then
// one chunk "\n\n" + [💭 block] + the body again + "\n\n<model> · <N>% · ", then one chunk with
// the cwd. This removes only those exact shapes, and only when the prompt ends right after them:
// the copy (the chunk equal to the streamed body, or that body with the 💭 block before it) and
// the footer. The 💭 text goes to the thought channel unless the agent already sent it as a
// thought this prompt. Anything else, or anything after them, is passed on as it came.

// The footer's start at the end of a chunk: model, integer percent, then the path to come.
const FOOTER_START = /\n\n[^\s·]+ · \d+% · $/
// The whole footer: a single line, its path starting with ~ or /.
const FOOTER = /^\n\n[^\s·]+ · \d+% · [~/][^\n]*$/
const THOUGHT_HEAD = '\n\n💭 **Reasoning:**\n```\n'
const THOUGHT_TAIL = '\n```\n\n'

export class HermesReply {
  constructor() {
    // The text shown since the last tool call: what the copy repeats.
    this.said = ''
    // The thoughts sent this prompt.
    this.thoughts = ''
    // Text held back as a possible copy and footer: { text (as it came), footer, thought }.
    this.held = undefined
  }

  /** The events to pass on for one message chunk. */
  text(chunk) {
    if (this.held !== undefined) {
      // The footer's path, in the chunks after its start.
      if (!chunk.includes('\n')) {
        this.held.text += chunk
        this.held.footer += chunk
        return []
      }
      return [...this.flush(), ...this.text(chunk)]
    }
    const start = FOOTER_START.exec(chunk)
    if (start === null) return this.say(chunk)
    const head = chunk.slice(0, start.index)
    const copy = this.copyOf(head)
    if (copy !== undefined) {
      this.held = { text: chunk, footer: start[0], thought: copy.thought }
      return []
    }
    this.held = { text: start[0], footer: start[0], thought: undefined }
    return head === '' ? [] : this.say(head)
  }

  /** A thought the agent sent: kept so a 💭 copy of it is not sent twice. */
  thought(text) {
    this.thoughts += text
  }

  /** Another kind of update came (a tool call, a thought, a plan): what was held was no footer. */
  flush({ toolCall = false } = {}) {
    const held = this.held
    this.held = undefined
    const out = held === undefined ? [] : this.say(held.text)
    if (toolCall) this.said = ''
    return out
  }

  /** The prompt ended: a held copy and footer are dropped, its 💭 text kept as a thought. */
  end() {
    const held = this.held
    if (held === undefined || !FOOTER.test(held.footer)) return this.flush()
    this.held = undefined
    this.said = ''
    return held.thought !== undefined && !this.thoughts.includes(held.thought)
      ? [{ type: 'thought', text: held.thought }] : []
  }

  say(text) {
    this.said += text
    return [{ type: 'text', text }]
  }

  // The chunk's text before the footer, when it is the streamed body again, exactly, or that
  // body with the 💭 block after its leading "\n\n".
  copyOf(head) {
    const said = this.said
    if (!said.startsWith('\n\n') || said.length <= 2) return undefined
    if (head === said) return { thought: undefined }
    const rest = THOUGHT_TAIL + said.slice(2)
    if (!head.startsWith(THOUGHT_HEAD) || !head.endsWith(rest)) return undefined
    const thought = head.slice(THOUGHT_HEAD.length, head.length - rest.length)
    if (thought === '' || THOUGHT_HEAD + thought + rest !== head) return undefined
    return { thought }
  }
}
