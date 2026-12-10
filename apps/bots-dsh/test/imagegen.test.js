import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import jpeg from 'jpeg-js'
import { PNG as PngCodec } from 'pngjs'
import { CODEX_IMAGES, CODEX_RECORD, OPENAI_IMAGES, OPENAI_RECORD, createImageGen, install, sseEvents } from '../src/host/imagegen.js'

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64')
const PARTIAL = Buffer.from('partial-image').toString('base64')
const ENV_KEY = 'sk-inherited-0123456789abcdef'
const GIVEN_KEY = 'sk-given-0123456789abcdef'
const ENV_SENTINEL = new RegExp(ENV_KEY)
const ENV_HINT = "An OPENAI_API_KEY from the environment is not used for images. Sign in to Codex from a Bot's chat, or save that key in Settings → Models."
// A token whose payload names the ChatGPT account, as the sign-in's tokens do.
const tokenFor = account => `x.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: account } })).toString('base64url')}.sig`

const folderOf = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bt-images-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
// A credential store holding `records`, whose modifyRecord runs its callback like DSH's.
const storeOf = (records, resolved) => ({
  records,
  readRecord: async key => records[key],
  modifyRecord: async (key, mutate) => { records[key] = await mutate(records[key]); return records[key] },
  resolve: async ref => ref === 'OPENAI_API_KEY' ? resolved : undefined,
})
const sse = events => new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
// Legacy compatibility tests require a host positively declaring consented shared scope.
const sharedHost = () => ({ authScope: 'shared', imageAccess: async () => ({ ready: false }),
  generateImage: async () => assert.fail('the signed-out shared host cannot draw') })

test('an isolated signed-out Bot never draws with an older ChatGPT grant', async t => {
  const store = storeOf({ [CODEX_RECORD]: { kind: 'grant', payload: {
    access: tokenFor('old-account'), accountId: 'old-account',
  } } })
  let calls = 0
  const images = createImageGen({ credentials: () => store,
    codex: () => ({ authScope: 'isolated', imageAccess: async () => ({ ready: false }),
      generateImage() { calls++ } }),
    folder: () => folderOf(t), fetch: async () => { calls++; throw new Error('unexpected') },
  })
  assert.equal(await images.access(), null)
  await assert.rejects(images.generate({ prompt: 'a fox' }))
  assert.equal(calls, 0)
})

test('image generation carries the selected Bot account ticket, including generation zero',
  async t => {
    const calls = []
    const codex = { authScope: 'isolated',
      imageAccess: async () => ({ ready: true, accountGeneration: 0 }),
      generateImage: async request => { calls.push(request); return { base64: PNG } },
    }
    const images = createImageGen({ credentials: () => storeOf({}), codex: () => codex,
      folder: () => folderOf(t) })
    await images.generate({ prompt: 'a fox' })
    assert.equal(calls[0].accountGeneration, 0)
  })

test('missing or unreadable ACP cannot authorize legacy image billing on reload', async t => {
  const dir = folderOf(t)
  const grant = { [CODEX_RECORD]: { kind: 'grant', payload: {
    access: tokenFor('old-account'), refresh: 'invented-refresh', expires: 1,
  } } }
  for (const codex of [() => undefined, () => ({}), () => { throw new Error('unavailable') },
    () => ({ authScope: 'isolated', generateImage() {} }),
    () => ({ imageAccess: async () => { throw new Error('unreadable') }, generateImage() {} }),
    () => ({ authScope: 'shared',
      imageAccess: async () => { throw new Error('unreadable') }, generateImage() {} })]) {
    const store = storeOf(grant)
    const read = store.readRecord
    store.readRecord = async key => {
      assert.notEqual(key, CODEX_RECORD, 'no legacy credential is even read')
      return read(key)
    }
    const images = createImageGen({ credentials: () => store, codex, folder: () => dir,
      fetch: async () => assert.fail('no legacy refresh or image request') })
    assert.equal(await images.access(), null)
    await assert.rejects(images.generate({ prompt: 'a fox' }))
  }
})

test('server-sent events are read whole across chunks', async () => {
  const text = 'event: a\ndata: {"x":1}\n\nevent: b\r\ndata: plain\r\n\r\n'
  const chunks = [text.slice(0, 7), text.slice(7, 20), text.slice(20)].map(part => new TextEncoder().encode(part))
  const seen = []
  for await (const item of sseEvents(chunks)) seen.push(item)
  assert.deepEqual(seen, [{ event: 'a', data: { x: 1 } }, { event: 'b', data: 'plain' }])
})

test('with an OpenAI key, the image streams its partials to the card, then is kept by its id', async (t) => {
  const dir = folderOf(t)
  const asked = []
  const fetch = async (url, init) => {
    asked.push({ url: String(url), body: JSON.parse(init.body), auth: init.headers.authorization })
    return sse([
      ['image_generation.partial_image', { type: 'image_generation.partial_image', b64_json: PARTIAL, partial_image_index: 0 }],
      ['image_generation.partial_image', { type: 'image_generation.partial_image', b64_json: PARTIAL, partial_image_index: 1 }],
      ['image_generation.completed', { type: 'image_generation.completed', b64_json: PNG, size: '1024x1024' }],
    ])
  }
  const images = createImageGen({ credentials: () => storeOf({ [OPENAI_RECORD]: { kind: 'api-key', key: 'sk-test' } }), folder: () => dir, fetch })
  assert.deepEqual(await images.access(), { kind: 'openai', model: 'gpt-image-1' })
  const made = await images.generate({ prompt: 'A clay fox', size: '1024x1024', callId: 'call-1' })
  assert.equal(asked[0].url, OPENAI_IMAGES)
  assert.equal(asked[0].auth, 'Bearer sk-test')
  assert.deepEqual(asked[0].body, { model: 'gpt-image-1', prompt: 'A clay fox', size: '1024x1024', quality: 'auto', n: 1, stream: true, partial_images: 2 })
  assert.match(made.file, /images[\\/]img-[a-z0-9-]+\.png$/)
  assert.deepEqual(readFileSync(made.file), Buffer.from(PNG, 'base64'))
  // The card asks for what it has not seen: both partials first, then none.
  const first = images.progress('call-1', 0)
  assert.equal(first.phase, 'done')
  assert.equal(first.id, made.id)
  assert.deepEqual(first.partials.map(partial => partial.index), [0, 1])
  assert.deepEqual(images.progress('call-1', 2).partials, [])
  assert.deepEqual(await images.imageFile(made.id), Buffer.from(PNG, 'base64'))
  assert.equal(await images.imageFile('../state'), undefined)
  // Nothing it answers carries the key.
  assert.doesNotMatch(JSON.stringify([await images.access(), first]), /sk-test/)
})

test('a ChatGPT sign-in that ran out is renewed in its own record, then draws on the Codex backend', async (t) => {
  const dir = folderOf(t)
  const fresh = tokenFor('acct-2')
  const store = storeOf({ [CODEX_RECORD]: { kind: 'grant', payload: { type: 'oauth', access: tokenFor('acct-1'), refresh: 'r-old', expires: 1_000, accountId: 'acct-1' } } })
  const asked = []
  const fetch = async (url, init) => {
    asked.push({ url: String(url), init })
    if (String(url) === 'https://auth.openai.com/oauth/token') return Response.json({ access_token: fresh, refresh_token: 'r-new', expires_in: 3600 })
    // This backend answers in one piece, without partials.
    return Response.json({ data: [{ b64_json: PNG }] })
  }
  const images = createImageGen({ credentials: () => store, codex: sharedHost,
    folder: () => dir, fetch, now: () => 5_000_000 })
  const made = await images.generate({ prompt: 'A lamp', callId: 'call-2' })
  const refresh = new URLSearchParams(asked[0].init.body)
  assert.equal(refresh.get('grant_type'), 'refresh_token')
  assert.equal(refresh.get('refresh_token'), 'r-old')
  assert.deepEqual(store.records[CODEX_RECORD].payload, { type: 'oauth', access: fresh, refresh: 'r-new', expires: 5_000_000 + 3_600_000, accountId: 'acct-2' })
  assert.equal(asked[1].url, CODEX_IMAGES)
  assert.equal(asked[1].init.headers['chatgpt-account-id'], 'acct-2')
  assert.equal(JSON.parse(asked[1].init.body).model, 'gpt-image-2')
  assert.equal(made.via, 'chatgpt')
  assert.equal(images.progress('call-2').partials.length, 0)
})

test('a backend that will not stream is asked again whole, and not asked to stream again', async (t) => {
  const dir = folderOf(t)
  const bodies = []
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    bodies.push(body)
    if (body.stream) return Response.json({ error: { message: 'Unknown parameter: stream' } }, { status: 400 })
    return Response.json({ data: [{ b64_json: PNG }] })
  }
  const store = storeOf({ [CODEX_RECORD]: { kind: 'grant', payload: { access: tokenFor('acct'), refresh: 'r', expires: 9e15 } } })
  const images = createImageGen({ credentials: () => store, codex: sharedHost,
    folder: () => dir, fetch })
  await images.generate({ prompt: 'One', callId: 'a' })
  await images.generate({ prompt: 'Two', callId: 'b' })
  assert.deepEqual(bodies.map(body => body.stream === true), [true, false, false])
})

test('with nothing connected, or a refusal, the tool says why and the card shows it failed', async (t) => {
  const dir = folderOf(t)
  const none = createImageGen({ credentials: () => storeOf({}), folder: () => dir, fetch: async () => { throw new Error('no call') } })
  assert.equal(await none.access(), null)
  await assert.rejects(none.generate({ prompt: 'x', callId: 'c' }), /No image service is connected/)
  const refusing = createImageGen({ credentials: () => storeOf({ [OPENAI_RECORD]: { kind: 'api-key', key: 'k' } }), folder: () => dir, fetch: async () => Response.json({ error: { message: 'Your request was rejected by the safety system.' } }, { status: 400 }) })
  await assert.rejects(refusing.generate({ prompt: 'x', callId: 'd' }), /rejected by the safety system/)
  assert.equal(refusing.progress('d').phase, 'failed')
  await assert.rejects(refusing.generate({ prompt: '   ', callId: 'e' }), /Say what to draw/)
})

// acp-dsh's acpAgents, as far as images use it: Codex's readiness and one drawing.
const codexOf = ({ ready = true, unsupported, reason = unsupported ? 'unsupported' : undefined, made = { base64: PNG, mimeType: 'image/png' }, fail } = {}) => {
  const calls = []
  return {
    calls,
    authScope: 'shared',
    imageAccess: async () => ({ ready, ...(reason ? { signedIn: true, reason } : {}), ...(unsupported ? { unsupported: true } : {}) }),
    generateImage: async (request) => {
      calls.push(request)
      if (fail) throw Object.assign(new Error(fail), { code: 'acp/image-usage-limit' })
      return made
    },
  }
}

test('an OPENAI_API_KEY inherited from the environment is not used: a signed-in Codex draws', async t => {
  const dir = folderOf(t)
  const codex = codexOf()
  const images = createImageGen({
    credentials: () => storeOf({}, { value: ENV_KEY, source: 'env' }),
    codex: () => codex, folder: () => dir, fetch: async () => assert.fail('no image request'),
  })
  const access = await images.access()
  const detail = await images.accessDetail()
  assert.deepEqual(access, { kind: 'codex' })
  assert.deepEqual(detail, { access: { kind: 'codex' } })
  const made = await images.generate({ prompt: 'A fox', callId: 'codex' })
  assert.equal(made.via, 'codex')
  assert.equal(codex.calls.length, 1)
  assert.doesNotMatch(JSON.stringify([access, detail, made, images.progress('codex'), codex.calls]), ENV_SENTINEL)
})

test('with only an inherited key, nothing draws and the refusal and settings say why, never the key', async () => {
  for (const codex of [undefined, codexOf({ ready: false }),
    { ...codexOf(), imageAccess: async () => ({ ready: false, signedIn: false }) }]) {
    const images = createImageGen({ credentials: () => storeOf({}, { value: ENV_KEY, source: 'env' }),
      codex: () => codex, folder: () => assert.fail('no image file'), fetch: async () => assert.fail('no image request') })
    const access = await images.access()
    const detail = await images.accessDetail()
    assert.equal(access, null)
    assert.deepEqual(detail, { access: null, environmentKey: 'ignored' })
    await assert.rejects(images.generate({ prompt: 'A fox', callId: 'refused' }), error => {
      assert.equal(error.code, 'bot/unavailable')
      assert.match(error.message, /^No image service is connected: an OPENAI_API_KEY inherited from the environment.*not used for images.*sign in to Codex.*save that key in Settings → Models/)
      assert.doesNotMatch(error.message, /OpenAI\s+(?:API\s+)?key/i)
      assert.doesNotMatch(JSON.stringify([error, error.message]), ENV_SENTINEL)
      return true
    })
    const progress = images.progress('refused')
    assert.notEqual(progress?.phase, 'generating')
    assert.deepEqual(codex?.calls ?? [], [])
    assert.doesNotMatch(JSON.stringify([access, detail, progress]), ENV_SENTINEL)
  }
})

const CONFIG_REFUSAL = 'Codex is signed in, but it could not load its own configuration, so it cannot draw. Ask the user to fix Codex\'s config file; then generate_image can draw.'

test('a Codex-specific cause comes first and the inherited key is still named', async () => {
  for (const [options, wording] of [
    [{ reason: 'account' }, 'Codex is signed in on this computer, but the user has not confirmed its account for Bots. Ask the user to confirm it in a Bot\'s chat (choose a Codex model there); then generate_image can draw.'],
    [{ reason: 'config' }, CONFIG_REFUSAL],
    [{ reason: 'unreadable' }, 'Codex is signed in, but it could not be checked for safe drawing, so it cannot draw now. Ask the user to try again later.'],
    [{ unsupported: true }, 'Codex is signed in, but this Codex version is not supported for drawing yet. Ask the user to update Automagik; then generate_image can draw.'],
  ]) {
    const codex = codexOf({ ready: false, ...options })
    for (const resolved of [{ value: ENV_KEY, source: 'env' }, undefined]) {
      const images = createImageGen({ credentials: () => storeOf({}, resolved), codex: () => codex,
        folder: () => assert.fail('no image file'), fetch: async () => assert.fail('no image request') })
      const detail = await images.accessDetail()
      assert.deepEqual(detail, resolved ? { access: null, environmentKey: 'ignored' } : { access: null })
      await assert.rejects(images.generate({ prompt: 'A fox', callId: 'cause' }), error => {
        if (resolved) {
          assert.ok(error.message.startsWith(wording))
          assert.match(error.message.slice(wording.length), /^ Also, an OPENAI_API_KEY inherited from the environment Automagik was started in is not used for images; to use that key, save it in Settings → Models\.$/)
        } else {
          assert.equal(error.message, wording)
          assert.doesNotMatch(error.message, /OPENAI_API_KEY|Settings → Models/)
        }
        assert.doesNotMatch(error.message, /OpenAI\s+(?:API\s+)?key/i)
        assert.doesNotMatch(JSON.stringify([error, error.message, detail, images.progress('cause')]), ENV_SENTINEL)
        return true
      })
    }
    assert.deepEqual(codex.calls, [])
  }
})

test('a key of unnamed source is skipped and reported like nothing connected', async () => {
  const disconnected = 'No image service is connected. Ask the user to sign in to Codex (from a Bot\'s chat or Connect AI); then generate_image can draw.'
  for (const [resolved, codex, wording] of [
    [{ value: ENV_KEY }, undefined, disconnected],
    [{ value: ENV_KEY, source: '' }, undefined, disconnected],
    [{ value: ENV_KEY, source: 7 }, undefined, disconnected],
    [{ value: ENV_KEY }, codexOf({ ready: false, reason: 'config' }), CONFIG_REFUSAL],
  ]) {
    const images = createImageGen({ credentials: () => storeOf({}, resolved), codex: () => codex,
      folder: () => assert.fail('no image file'), fetch: async () => assert.fail('no image request') })
    const access = await images.access()
    const detail = await images.accessDetail()
    assert.equal(access, null)
    assert.deepEqual(detail, { access: null })
    await assert.rejects(images.generate({ prompt: 'A fox', callId: 'unnamed' }), error => {
      assert.equal(error.message, wording)
      assert.doesNotMatch(error.message, /OPENAI_API_KEY/)
      assert.doesNotMatch(JSON.stringify([access, detail, error, error.message, images.progress('unnamed')]), ENV_SENTINEL)
      return true
    })
  }
})

test('a key the person gave the app still draws through the Images API', async t => {
  const dir = folderOf(t)
  for (const [records, resolved] of [
    ...['file', 'user-env', 'project-env', 'keychain'].map(source => [{}, { value: GIVEN_KEY, source }]),
    [{ [OPENAI_RECORD]: { kind: 'api-key', key: GIVEN_KEY } }, { value: ENV_KEY, source: 'env' }],
  ]) {
    const requests = []
    const fetch = async (url, init) => {
      requests.push({ url, init })
      return Response.json({ data: [{ b64_json: PNG }] })
    }
    const images = createImageGen({ credentials: () => storeOf(records, resolved), folder: () => dir, fetch })
    const access = await images.access()
    const detail = await images.accessDetail()
    assert.deepEqual(access, { kind: 'openai', model: 'gpt-image-1' })
    assert.deepEqual(detail, { access })
    const made = await images.generate({ prompt: 'A fox', callId: 'given' })
    assert.equal(made.via, 'openai')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, OPENAI_IMAGES)
    assert.equal(requests[0].init.headers.authorization, `Bearer ${GIVEN_KEY}`)
    assert.doesNotMatch(JSON.stringify([access, detail, made, images.progress('given'), requests]), ENV_SENTINEL)
  }
})

test('with no OpenAI key, a signed-in Codex draws: in one piece, kept by its id, nothing stored read', async (t) => {
  const dir = folderOf(t)
  const codex = codexOf()
  const grant = { [CODEX_RECORD]: { kind: 'grant', payload: { access: tokenFor('acct'), refresh: 'r', expires: 9e15 } } }
  const images = createImageGen({ credentials: () => storeOf(grant), codex: () => codex, folder: () => dir, fetch: async () => { throw new Error('no request leaves for Codex') } })
  assert.deepEqual(await images.access(), { kind: 'codex' })
  const made = await images.generate({ prompt: 'A fox', size: '1536x1024', quality: 'high', background: 'transparent', callId: 'k' })
  assert.equal(made.via, 'codex')
  assert.deepEqual(codex.calls.map(({ signal, ...rest }) => rest), [{ prompt: 'A fox', size: '1536x1024', quality: 'high', background: 'transparent' }])
  assert.equal(readFileSync(made.file).toString('base64'), PNG)
  const progress = images.progress('k')
  assert.equal(progress.phase, 'done')
  assert.equal(progress.via, 'codex')
  assert.equal(progress.count, 0, 'no partial images through Codex')
})

test('an OpenAI key still comes first, unchanged; a signed-out Codex falls to the earlier grant last', async (t) => {
  const dir = folderOf(t)
  const codex = codexOf()
  const keyed = createImageGen({ credentials: () => storeOf({ [OPENAI_RECORD]: { kind: 'api-key', key: 'sk-test' } }), codex: () => codex, folder: () => dir })
  assert.deepEqual(await keyed.access(), { kind: 'openai', model: 'gpt-image-1' })
  const grant = { [CODEX_RECORD]: { kind: 'grant', payload: { access: tokenFor('acct'), refresh: 'r', expires: 9e15 } } }
  const fallback = createImageGen({ credentials: () => storeOf(grant), codex: () => codexOf({ ready: false }), folder: () => dir })
  assert.deepEqual(await fallback.access(), { kind: 'chatgpt', model: 'gpt-image-2' })
  const nothing = createImageGen({ credentials: () => storeOf({}), codex: () => codexOf({ ready: false }), folder: () => dir })
  assert.equal(await nothing.access(), null)
  await assert.rejects(nothing.generate({ prompt: 'x', callId: 'n' }), /sign in to Codex/)
  assert.deepEqual(codex.calls, [])
})

test('a signed-in Codex that is not supported for drawing gives way to the earlier grant, and says so when nothing else draws', async (t) => {
  const dir = folderOf(t)
  const codex = codexOf({ ready: false, unsupported: true })
  const grant = { [CODEX_RECORD]: { kind: 'grant', payload: { access: tokenFor('acct'), refresh: 'r', expires: 9e15 } } }
  assert.deepEqual(await createImageGen({ credentials: () => storeOf(grant), codex: () => codex, folder: () => dir }).access(), { kind: 'chatgpt', model: 'gpt-image-2' })
  const alone = createImageGen({ credentials: () => storeOf({}), codex: () => codex, folder: () => dir })
  assert.equal(await alone.access(), null)
  await assert.rejects(alone.generate({ prompt: 'x', callId: 'u' }), /not supported for drawing yet.*update Automagik/)
  assert.deepEqual(codex.calls, [], 'Codex is never started')
  // A Codex whose check did not hold for another reason gives way too, and says which.
  for (const [reason, said] of [['config', /could not load its own configuration.*fix Codex's config file/], ['unreadable', /could not be checked for safe drawing.*try again later/]]) {
    const other = codexOf({ ready: false, reason })
    assert.deepEqual(await createImageGen({ credentials: () => storeOf(grant), codex: () => other, folder: () => dir }).access(), { kind: 'chatgpt', model: 'gpt-image-2' })
    await assert.rejects(createImageGen({ credentials: () => storeOf({}), codex: () => other, folder: () => dir }).generate({ prompt: 'x', callId: reason }), said)
    assert.deepEqual(other.calls, [])
  }
})

test('a Codex refusal is the tool\'s answer and the card shows it failed', async (t) => {
  const dir = folderOf(t)
  const images = createImageGen({ credentials: () => storeOf({}), codex: () => codexOf({ fail: 'Codex has reached its usage limit on this ChatGPT plan.' }), folder: () => dir })
  await assert.rejects(images.generate({ prompt: 'A fox', callId: 'f' }), (error) => {
    assert.equal(error.code, 'bot/unavailable')
    assert.match(error.message, /usage limit/)
    return true
  })
  assert.equal(images.progress('f').phase, 'failed')
  assert.match(images.progress('f').error, /usage limit/)
})

// The card's own helpers, bundled with a stand-in React.
const bundle = await build({
  stdin: { contents: "export { imageIdOf, ratioOf, PAINT_FACES, imagesRowOf } from './src/client/image-cell.js'; export { FACES } from './src/client/clay-art.js'", resolveDir: dirname(dirname(fileURLToPath(import.meta.url))) },
  bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent', external: ['react', 'react-dom'],
})
const cell = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, { module: cell, exports: cell.exports, require: () => ({ createElement: () => null, useEffect: () => {}, useRef: () => ({}), useState: v => [v, () => {}] }) })

test('the Images row says why an inherited key is not used', () => {
  const { imagesRowOf } = cell.exports
  const ignored = imagesRowOf({ access: null, environmentKey: 'ignored' })
  const codexHint = "Sign in to Codex from a Bot's chat, and every Bot can draw images in its chats."
  assert.equal(ignored.hint, ENV_HINT)
  assert.equal(ignored.value, 'Not connected')
  assert.equal(imagesRowOf({ access: null }).hint, codexHint)
  assert.equal(imagesRowOf(null).hint, codexHint)
  assert.equal(imagesRowOf({ access: { kind: 'codex' } }).value, 'Codex, on your ChatGPT plan')
  assert.equal(imagesRowOf({ kind: 'openai', model: 'gpt-image-1' }).value, 'Your OpenAI key · gpt-image-1')
  assert.equal(imagesRowOf(undefined).value, 'Loading…')
  assert.doesNotMatch(JSON.stringify(ignored), ENV_SENTINEL)
  const client = readFileSync(new URL('../src/client/image-cell.js', import.meta.url), 'utf8')
  assert.ok(client.includes("call('image-access', { detail: true })"))
})

test('the inherited-key hint has its Chinese and pt-BR entries', () => {
  const locales = readFileSync(new URL('../src/client/i18n.js', import.meta.url), 'utf8')
  const prefix = `  '${ENV_HINT.replaceAll("'", "\\'")}': '`
  const line = locales.split('\n').find(line => line.startsWith(prefix))
  assert.ok(line, 'Chinese entry is present')
  const zh = line.slice(prefix.length, -2)
  const pt = JSON.parse(readFileSync(new URL('../../locale-pt-br-dsh/src/client/locales/pt-BR/omni-ui.json', import.meta.url), 'utf8'))[ENV_HINT]
  assert.match(zh, /Codex.*设置 → 模型/)
  assert.match(pt, /Codex.*Configurações → Modelos/)
  for (const text of [ENV_HINT, zh, pt]) assert.doesNotMatch(text, /sk-|OpenAI\s+(?:API\s+)?key/i)
})

test('the card finds the image the tool kept, frames it in the asked shape, and paints with Omni\'s own faces', () => {
  const { imageIdOf, ratioOf, PAINT_FACES, FACES } = cell.exports
  assert.equal(imageIdOf('Drew the image with the user\'s OpenAI key and saved it as /w/images/img-1234abcd-ef.png. It is on screen'), 'img-1234abcd-ef')
  assert.equal(imageIdOf('C:\\w\\images\\img-1234abcd-ef.png'), 'img-1234abcd-ef')
  assert.equal(imageIdOf('No image service is connected.'), undefined)
  assert.equal(ratioOf('1536x1024'), '3 / 2')
  assert.equal(ratioOf('auto'), '1 / 1')
  // The owner's "Omni paints" cycle: focused, pleased, focused, delighted, focused, curious.
  assert.deepEqual([...PAINT_FACES].map(face => FACES.indexOf(face)), [3, 1, 3, 2, 3, 4])
})

// An image an agent makes with its own tool reaches the team workspace through acp-dsh's keeper
// call, and the card's progress follows it like a generate_image call.
test('an agent\'s image is kept by id in the images folder, and its card follows it', async (t) => {
  const dir = folderOf(t)
  const images = createImageGen({ credentials: () => storeOf({}), folder: () => dir })
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  images.agentImages.start({ callId: 'acp_1', sessionId: 's1', via: 'Codex' })
  assert.equal(images.progress('acp_1').phase, 'generating')
  const kept = await images.agentImages.keep({ callId: 'acp_1', sessionId: 's1', base64: png, mimeType: 'image/png', via: 'Codex' })
  assert.match(kept.id, /^img-/)
  assert.equal(kept.file, join(dir, 'images', `${kept.id}.png`))
  assert.deepEqual(readFileSync(kept.file), Buffer.from(png, 'base64'))
  assert.equal(images.progress('acp_1').phase, 'done')
  assert.equal(images.progress('acp_1').id, kept.id)
  assert.deepEqual(await images.imageFile(kept.id), Buffer.from(png, 'base64'))
  images.agentImages.fail({ callId: 'acp_2', error: 'The image was stopped before it was finished.' })
  assert.equal(images.progress('acp_2').phase, 'failed')
  await assert.rejects(images.agentImages.keep({ callId: 'acp_3', base64: '' }), /without an image/)
  assert.equal(images.progress('acp_3').phase, 'failed')
})

test('the plugin hands acp-dsh its image keeper once the agents service is there', () => {
  const registered = []
  let cleanup
  const ctx = {
    inject: (names, attach) => {
      assert.deepEqual(names, ['acpAgents'])
      attach({ acpAgents: { keepImages: (keeper) => { registered.push(keeper); return () => registered.pop() } }, effect: (execute) => { cleanup = execute() } })
    },
    tools: { register: () => () => {} },
  }
  const rt = { ctx, teamFolder: () => undefined, teamTools: [] }
  install(rt)
  assert.equal(registered.length, 1)
  assert.equal(registered[0], rt.images.agentImages)
  cleanup()
  assert.equal(registered.length, 0)
})

test('the agent image keeper converts a JPEG to a valid PNG', async (t) => {
  const dir = folderOf(t)
  const images = createImageGen({ credentials: () => storeOf({}), folder: () => dir })
  const data = Buffer.from([255, 0, 0, 255])
  const base64 = Buffer.from(jpeg.encode({ width: 1, height: 1, data }, 90).data).toString('base64')
  const kept = await images.agentImages.keep({ callId: 'acp-jpeg', base64, mimeType: 'image/jpeg' })
  assert.equal(kept.file, join(dir, 'images', kept.id + '.png'))
  const png = PngCodec.sync.read(readFileSync(kept.file))
  assert.equal(png.width, 1)
  assert.equal(png.height, 1)
  assert.equal(images.progress('acp-jpeg').phase, 'done')
})

test('the agent image keeper reports a malformed JPEG as a conversion failure', async (t) => {
  const dir = folderOf(t)
  const images = createImageGen({ credentials: () => storeOf({}), folder: () => dir })
  const base64 = Buffer.from('ffd8ff', 'hex').toString('base64')
  const message = 'The image could not be converted to PNG. Try again.'
  await assert.rejects(images.agentImages.keep({ callId: 'acp-malformed', base64, mimeType: 'image/jpeg' }), { message })
  assert.equal(images.progress('acp-malformed').phase, 'failed')
})

test('the agent image keeper refuses an unsupported image type', async (t) => {
  const dir = folderOf(t)
  const images = createImageGen({ credentials: () => storeOf({}), folder: () => dir })
  await assert.rejects(images.agentImages.keep({ callId: 'acp-webp', base64: PNG, mimeType: 'image/webp' }),
    { message: 'The agent answered with an unsupported image type.' })
  assert.equal(images.progress('acp-webp').phase, 'failed')
})
