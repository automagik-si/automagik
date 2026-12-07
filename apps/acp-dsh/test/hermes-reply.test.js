// Hermes over ACP (acp-hermes) ends a reply by sending it again in one chunk, sometimes with a
// "💭 **Reasoning:**" block first, then its terminal status footer `<model> · <N>% · <cwd>`.
// The chunk shapes below are those of real Hermes turns as the Desktop stored them (12-06,
// gpt-6.2-astra), with the words and the cwd replaced: the body streams in small deltas, then
// one chunk holds "\n\n" + [💭 block] + the body again + "\n\n<model> · <N>% · ", and a last
// chunk holds the cwd. A reply with no copy still ends with the footer, in two chunks.
// The stopgap (hermes-reply.js) applies to acp-hermes only.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { probe } from './support/state-probe.js'

const FOOT = '\n\ngpt-6.2-astra · 14% · '
const CWD = '~/workspace/agents/example'
const chunk = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const thought = text => ({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } })

// What the run hands the adapter for one prompt, adjacent texts joined.
async function reply(t, provider, updates) {
  const p = probe(t, { provider })
  const end = p.begin()
  for (const update of updates) await p.run.onUpdate(update, 'current')
  await end()
  const out = []
  for (const event of p.run.queue) {
    const last = out.at(-1)
    if (event.type === 'text' && last?.type === 'text') last.text += event.text
    else out.push(event.type === 'end' ? { type: 'end' } : { ...event })
  }
  return out
}

const streamed = ['\n\nE', 'XAMPLE', '-ACP', '-02', ' #', ' Example', ' on', ' Hermes']
const body = streamed.join('')

test('Hermes: the body sent again with the status footer is shown once, without the footer', async t => {
  const out = await reply(t, 'acp-hermes', [...streamed.map(chunk), chunk(`${body}${FOOT}`), chunk(CWD)])
  assert.deepEqual(out, [{ type: 'text', text: body }, { type: 'end' }])
})

test('Hermes: a 💭 block in the copy goes to the thought channel, once', async t => {
  const reasoning = '**Assessing result**'
  const copy = `\n\n💭 **Reasoning:**\n\`\`\`\n${reasoning}\n\`\`\`\n\n${body.slice(2)}${FOOT}`
  // Already sent as a thought (as in the captures): not repeated.
  const seen = await reply(t, 'acp-hermes', [thought(reasoning), ...streamed.map(chunk), chunk(copy), chunk(CWD)])
  assert.deepEqual(seen, [{ type: 'thought', text: reasoning }, { type: 'text', text: body }, { type: 'end' }])
  // Not sent before: it is routed to the thought channel rather than dropped.
  const unseen = await reply(t, 'acp-hermes', [...streamed.map(chunk), chunk(copy), chunk(CWD)])
  assert.deepEqual(unseen, [{ type: 'text', text: body }, { type: 'thought', text: reasoning }, { type: 'end' }])
})

test('Hermes: a reply with no copy loses only its footer', async t => {
  const words = ['No background', ' work is running', '.']
  const out = await reply(t, 'acp-hermes', [...words.map(chunk), chunk('\n\ngpt-6.2-astra · 22% · '), chunk(CWD)])
  assert.deepEqual(out, [{ type: 'text', text: words.join('') }, { type: 'end' }])
})

test('another provider gets the same chunks unchanged', async t => {
  const updates = [...streamed.map(chunk), chunk(`${body}${FOOT}`), chunk(CWD)]
  const out = await reply(t, 'acp-claude', updates)
  assert.deepEqual(out, [{ type: 'text', text: `${body}${body}${FOOT}${CWD}` }, { type: 'end' }])
})

test('Hermes: text that only resembles the copy or the footer mid-reply is untouched', async t => {
  // A footer-shaped line followed by more of the reply.
  const mid = [chunk('Before.'), chunk(FOOT), chunk(CWD), chunk('\n\nAfter.')]
  assert.deepEqual(await reply(t, 'acp-hermes', mid),
    [{ type: 'text', text: `Before.${FOOT}${CWD}\n\nAfter.` }, { type: 'end' }])
  // The body repeated with the footer, then more text: not the end, so nothing is removed.
  const more = [...streamed.map(chunk), chunk(`${body}${FOOT}`), chunk(CWD), chunk('\n\nStill going.')]
  assert.deepEqual(await reply(t, 'acp-hermes', more),
    [{ type: 'text', text: `${body}${body}${FOOT}${CWD}\n\nStill going.` }, { type: 'end' }])
  // A repeated paragraph with no footer, and a footer-like line that is not the exact format.
  const loose = [...streamed.map(chunk), chunk(body), chunk('\n\ngpt-6.2-astra · 14.5% · '), chunk(CWD)]
  assert.deepEqual(await reply(t, 'acp-hermes', loose),
    [{ type: 'text', text: `${body}${body}\n\ngpt-6.2-astra · 14.5% · ${CWD}` }, { type: 'end' }])
  // A tool call between the footer and the end: the footer was not the end of the text.
  const tool = [chunk('Done.'), chunk(FOOT), chunk(CWD),
    { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Read x', kind: 'read', status: 'pending' }]
  const out = await reply(t, 'acp-hermes', tool)
  assert.deepEqual(out.filter(event => event.type === 'text'), [{ type: 'text', text: `Done.${FOOT}${CWD}` }])
})
