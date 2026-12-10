// The agent-image helpers: which calls are image calls, where their PNG comes from, and the
// scrubber that takes the agent's links to its locally saved images out of its streamed reply.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentImageOf, ImageLinks, isImageCall, savedPathsOf, scrubImageLinks } from '../src/host/agent-image.js'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

test('an image call is known by its title, and its PNG comes from its update, never its saved file', () => {
  assert.equal(isImageCall({ title: 'Image generation' }), true)
  assert.equal(isImageCall({ title: 'Generate image' }), true)
  assert.equal(isImageCall({ title: 'Run ls', structuredName: 'Bash' }), false)
  const saved = '/home/me/.codex/generated_images/a.png'
  assert.equal(agentImageOf({ title: 'Image generation', content: [{ type: 'content', content: { type: 'image', data: PNG, mimeType: 'image/png', uri: saved } }] }), PNG)
  // A block that is not a PNG is not taken.
  assert.equal(agentImageOf({ title: 'Image generation', content: [{ type: 'image', data: PNG, mimeType: 'image/jpeg' }] }), undefined)
  assert.equal(agentImageOf({ title: 'Image generation', content: [], rawOutput: { result: PNG, savedPath: saved } }), PNG)
  // Another call's image is not one the agent made: neither its raw output nor its image block.
  assert.equal(agentImageOf({ title: 'Run', content: [], rawOutput: { result: PNG } }), undefined)
  assert.equal(agentImageOf({ title: 'Read', content: [{ type: 'image', data: PNG, mimeType: 'image/png' }] }), undefined)
  const generate = { title: 'Image generation' }
  assert.deepEqual(savedPathsOf([
    { ...generate, rawOutput: { savedPath: saved } },
    { ...generate, content: [{ type: 'content', content: { type: 'image', uri: '/tmp/x.png' } }] },
    { title: 'Read', content: [{ type: 'image', uri: '/home/me/photo.png' }] },
  ]), [saved, '/tmp/x.png'])
})

test('links to the agent\'s saved images leave the reply; other links stay', () => {
  const at = '/home/me/.codex/generated_images/019a/ig_1.png'
  assert.equal(scrubImageLinks(`Here: ![a fox](${at}) done`), 'Here:  done')
  assert.equal(scrubImageLinks(`See [the fox](${at}).`), 'See the fox.')
  assert.equal(scrubImageLinks(`See [${at}](${at}).`), 'See the image.')
  assert.equal(scrubImageLinks(`Saved to \`${at}\`.`), 'Saved to `the image`.')
  assert.equal(scrubImageLinks('![w](C:\\Users\\me\\.codex\\generated_images\\a.png)'), '')
  assert.equal(scrubImageLinks('![w](file:///home/me/.codex/generated_images/a.png)x'), 'x')
  // A path the agent's own call reported is ours wherever it is.
  assert.equal(scrubImageLinks('![w](/tmp/out/a.png)', ['/tmp/out/a.png']), '')
  // Other links and URLs are the agent's to give.
  for (const kept of ['![w](/repo/docs/a.png)', '[site](https://example.com/generated_images/a.png)', 'https://example.com/generated_images/a.png', '[1] a note']) {
    assert.equal(scrubImageLinks(kept), kept)
  }
})

test('the streamed reply holds a link until it is whole, wherever the chunks split it', () => {
  const reply = 'Here it is: ![a fox](/home/me/.codex/generated_images/a.png) and `~/.codex/generated_images/b.png`. Bye [1] now.'
  const expected = 'Here it is:  and `the image`. Bye [1] now.'
  for (let size = 1; size <= reply.length; size++) {
    const links = new ImageLinks()
    let out = ''
    for (let at = 0; at < reply.length; at += size) out += links.push(reply.slice(at, at + size))
    out += links.flush()
    assert.equal(out, expected, `chunks of ${size}`)
  }
  // Plain words go out at once; only a pending link or path waits.
  const links = new ImageLinks()
  assert.equal(links.push('Hello there '), 'Hello there ')
  assert.equal(links.push('![a'), '')
  assert.equal(links.flush(), '![a')
})

// #871 (L5): where the agent sends a structured name, a built-in tool is what its name says.
test('a built-in call titled like image generation is not an image call; Codex and MCP calls are as before', () => {
  // Claude Code names its calls: a command or a file read whose title starts like an image tool.
  for (const structuredName of ['Bash', 'Read', 'Write']) {
    const call = { title: 'generate_image.py --prompt fox', structuredName, content: [], rawOutput: { result: PNG, savedPath: '/tmp/out/fox.png' } }
    assert.equal(isImageCall(call), false, structuredName)
    assert.equal(agentImageOf(call), undefined, structuredName)
    assert.deepEqual(savedPathsOf([call]), [], structuredName)
  }
  assert.equal(isImageCall({ title: 'Generate image of a fox', structuredName: 'Bash' }), false)
  // A built-in whose own name is image generation is one.
  assert.equal(isImageCall({ title: 'A fox', structuredName: 'generate_image' }), true)
  assert.equal(isImageCall({ title: 'Generate image', structuredName: 'image_generation' }), true)
  // Codex sends no name: its exact title, and the other spellings, as before.
  assert.equal(isImageCall({ title: 'Image generation' }), true)
  assert.equal(isImageCall({ title: 'generate_image' }), true)
  assert.equal(isImageCall({ title: 'image_gen fox' }), true)
  assert.equal(isImageCall({ title: 'generate_image', structuredName: '' }), true)
  // Codex's exact title stays an image call whatever name an adapter may add later.
  assert.equal(isImageCall({ title: 'Image generation', structuredName: 'imagegen' }), true)
  assert.equal(agentImageOf({ title: 'Image generation', structuredName: 'imagegen', content: [], rawOutput: { result: PNG } }), PNG)
  // An MCP call is known by its title, as before.
  assert.equal(isImageCall({ title: 'generate_image', structuredName: 'mcp__studio__generate_image' }), true)
  assert.equal(isImageCall({ title: 'Generate image of a fox', structuredName: 'mcp__studio__draw' }), true)
  assert.equal(isImageCall({ title: 'List files', structuredName: 'mcp__studio__generate_image' }), false)
  assert.equal(isImageCall({ structuredName: 'generate_image' }), false)
})

test('Grok tool identity overrides the title and exposes the flat saved image path', () => {
  const path = '/isolated/.grok/sessions/cwd/session/images/red-circle.jpg'
  const image = { title: 'imagine: a red circle', imageTool: true, rawOutput: { path } }
  const other = { title: 'image_gen', imageTool: false, rawOutput: { path } }
  assert.equal(isImageCall(image), true)
  assert.equal(isImageCall(other), false)
  assert.deepEqual(savedPathsOf([image, other]), [path])
})

test('Grok image paths and session-relative links are scrubbed as whole targets', () => {
  const at = '/isolated/.grok/sessions/cwd/session/images/red-circle.jpg'
  const relative = 'images/red-circle.jpg'
  const saved = [relative, at]
  const cases = [
    [at, 'the image'],
    ['`' + at + '`', '`the image`'],
    ['file://' + at, 'the image'],
    [relative + '.', 'the image.'],
    ['Generated `' + relative + '`.', 'Generated `the image`.'],
    ['![a red circle](' + relative + ')', ''],
    ['[a red circle](' + relative + ')', 'a red circle'],
    ['[images/red-circle.jpg](' + relative + ')', 'the image'],
    [relative + '.bak', relative + '.bak'],
    ['my' + relative, 'my' + relative],
  ]
  for (const [reply, expected] of cases) assert.equal(scrubImageLinks(reply, saved), expected, reply)
})

test('the streamed reply holds Grok image paths across every chunk size', () => {
  const at = '/isolated homes/.grok/sessions/cwd/session/images/red-circle.jpg'
  for (const [reply, expected] of [
    ['Generated `images/red-circle.jpg`.', 'Generated `the image`.'],
    ['Saved to `' + at + '`. Done.', 'Saved to `the image`. Done.'],
    ['Saved to file://' + at + '.', 'Saved to the image.'],
    ['Keep myimages/red-circle.jpg and images/red-circle.jpg.bak.', 'Keep myimages/red-circle.jpg and images/red-circle.jpg.bak.'],
  ]) {
    for (let size = 1; size <= reply.length; size++) {
      const links = new ImageLinks(() => [at])
      let out = ''
      for (let pos = 0; pos < reply.length; pos += size) out += links.push(reply.slice(pos, pos + size))
      out += links.flush()
      assert.equal(out, expected, reply + ' in chunks of ' + size)
    }
  }
})
