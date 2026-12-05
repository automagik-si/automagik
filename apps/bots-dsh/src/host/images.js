// Images for text-only models. Every model may take images; before a Session request
// reaches a model that cannot read them, each image becomes text from a vision model.
// Texts are kept per attachment, so later requests repeat the same words and the
// prompt cache still hits.
import { assembleLlmStream } from './models.js'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isAgentLoopRequest, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { OCR_CACHE_MAX, OCR_PROMPT, OCR_RETRY_MS, OCR_TIMEOUT_MS } from './constants.js'
import { replaceFile } from './files.js'
import { splitRef } from './text.js'
import { freezeLoopRequest } from './secrets.js'
import { carryPrefixReusableCompaction } from './cache-prefix.js'
import { pictureGrant } from './shared-uploads.js'

export function offloadTargets(session, beforeSeq) {
  const targets = []
  for (const seq of session.surface.nodes) {
    if (seq >= beforeSeq) continue
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message' && event?.type !== 'tool/result') continue
    const message = session.deriveEventMessage(event)
    const imageIndexes = []
    let imageIndex = 0
    for (const block of message?.content ?? []) {
      if (block?.type !== 'image') continue
      if (block.offloaded !== true) imageIndexes.push(imageIndex)
      imageIndex += 1
    }
    if (imageIndexes.length > 0) targets.push({ seq, imageIndexes })
  }
  return targets
}

export function install(rt) {
  const { ctx, config, home } = rt

  // `textOnlyModels` names models whose provider claims image input but rejects it.
  const textOnlyModels = new Set(config.textOnlyModels ?? [])
  const ocrPath = join(home, 'ocr.json')
  let ocrCache = null
  let ocrWriting = Promise.resolve()
  const ocrPending = new Map()
  const ocrFailed = new Map()

  const liveImages = message => Array.isArray(message?.content)
    && message.content.some(block => block?.type === 'image' && !block.offloaded)

  async function readsImages(provider, model) {
    if (textOnlyModels.has(`${provider}/${model}`)) return false
    try {
      const info = await ctx.llm.resolveModelInfo(provider, model)
      return info.inputModalities === undefined || info.inputModalities.includes('image')
    } catch {
      return true
    }
  }

  async function readsImagesStrict(provider, model) {
    if (textOnlyModels.has(`${provider}/${model}`)) return false
    try {
      return (await ctx.llm.resolveModelInfo(provider, model)).inputModalities?.includes('image') === true
    } catch {
      return false
    }
  }

  const tracksNativeReview = options => isAgentLoopRequest(options) && !options.provider?.startsWith('acp-')
    && typeof rt.beginReviewGeneration === 'function'
  async function* reviewStream(options, next) {
    const attempt = rt.reviewAttempt?.(options.sessionId)
    const capable = options.messages.some(message => message.source?.resultReview?.v === 1 && liveImages(message))
      && await readsImagesStrict(options.provider, options.model)
    const generation = rt.beginReviewGeneration({
      sessionId: options.sessionId, messages: options.messages, provider: options.provider, model: options.model,
      nativeIds: (row, carried) => capable && Array.isArray(row.content) ? row.content
        .filter(block => block?.type === 'image' && !block.offloaded && carried.includes(block.attachment?.attachmentId))
        .map(block => block.attachment.attachmentId) : [],
    })
    let ok = false
    try {
      for await (const chunk of next()) {
        if (chunk.type === 'finish') ok = !['error', 'aborted'].includes(chunk.reason?.kind)
        yield chunk
      }
    } finally {
      const completed = ok && !options.signal?.aborted
      rt.reviewGenerationOutput(generation, { confirmed: completed, completed, attempt })
    }
  }

  // The configured `ocrModel` first, then served models that declare image input, the
  // DSH default among them first. A provider with no key set is skipped.
  async function ocrRoute(sessionId) {
    const models = (await rt.catalog({ noCommands: rt.botRunnerRequired?.(sessionId) })).filter(entry => entry.needsKey !== true)
    const served = new Set(models.map(entry => entry.ref))
    const declared = models.filter(entry => entry.input?.includes('image')).map(entry => entry.ref)
    const fallback = rt.defaultRef()
    for (const ref of new Set([config.ocrModel, ...declared.filter(ref => ref === fallback), ...declared])) {
      const route = splitRef(ref)
      if (!route || !served.has(ref)) continue
      rt.assertBotRunnerProvider?.(route.provider, sessionId)
      if (await readsImages(route.provider, route.model)) return { ref, ...route }
    }
    return undefined
  }

  async function loadOcr() {
    if (ocrCache !== null) return
    try {
      ocrCache = new Map(Object.entries(JSON.parse(await readFile(ocrPath, 'utf8'))))
    } catch (error) {
      if (error?.code !== 'ENOENT') rt.warn('ds-bot: unreadable OCR cache %s: %s', ocrPath, error)
      ocrCache = new Map()
    }
  }

  function saveOcr() {
    while (ocrCache.size > OCR_CACHE_MAX) ocrCache.delete(ocrCache.keys().next().value)
    const snapshot = JSON.stringify(Object.fromEntries(ocrCache))
    ocrWriting = ocrWriting.then(async () => {
      await mkdir(home, { recursive: true })
      const temp = `${ocrPath}.${process.pid}.tmp`
      await writeFile(temp, snapshot, 'utf8')
      await replaceFile(temp, ocrPath)
    }).catch(error => rt.warn('ds-bot: OCR cache write failed: %s', error))
  }

  // `sessionId` is the Session the reading is for; its usage counts there.
  async function readImage(attachment, sessionId) {
    const route = await ocrRoute(sessionId)
    if (route === undefined) throw new Error('no vision model is available')
    const callOptions = {
      provider: route.provider,
      model: route.model,
      sessionId,
      messages: rt.tagUsage([{ role: 'user', content: [{ type: 'image', attachment }, { type: 'text', text: OCR_PROMPT }] }], { sessionId, kind: 'image' }),
      maxTokens: 8192,
      signal: AbortSignal.timeout(OCR_TIMEOUT_MS),
    }
    const assembler = await (rt.assembleLlm ? rt.assembleLlm(callOptions) : assembleLlmStream(ctx, callOptions, { backoff: rt.config?.llmRetryBackoff }))
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') throw new Error(finish.failure?.message ?? finish.kind)
    const text = assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
    if (text === '') throw new Error('the vision model returned no text')
    const model = (await rt.catalog({ noCommands: rt.botRunnerRequired?.(sessionId) })).find(entry => entry.ref === route.ref)?.name ?? route.model
    return { text, model }
  }

  // Resolves to the cached reading, or to null when the image cannot be read now.
  async function imageReading(attachment, sessionId) {
    const id = String(attachment.attachmentId)
    if (ocrCache.has(id)) return ocrCache.get(id)
    const failed = ocrFailed.get(id)
    if (failed && Date.now() - failed.at < OCR_RETRY_MS) return null
    if (!ocrPending.has(id)) {
      ocrPending.set(id, readImage(attachment, sessionId).then((reading) => {
        ocrCache.set(id, reading)
        ocrFailed.delete(id)
        saveOcr()
        return reading
      }, (error) => {
        rt.warn('ds-bot: could not read image %s: %s', id, error)
        ocrFailed.set(id, { at: Date.now() })
        return null
      }).finally(() => ocrPending.delete(id)))
    }
    return ocrPending.get(id)
  }

  const imageLabel = attachment => (attachment.name
    ? `"${attachment.name}"`
    : `sha256:${String(attachment.attachmentId).slice('sha256:'.length, 'sha256:'.length + 8)}`)

  function imagePath(attachment) {
    try {
      const hostPath = ctx.get?.('attachments')?.imageHostPath?.(attachment)
      if (hostPath === undefined) return undefined
      return ctx.get?.('fs')?.processPathFromHostPath?.(hostPath) ?? hostPath
    } catch {
      return undefined
    }
  }

  function imageAsText(attachment, reading) {
    const label = imageLabel(attachment)
    const path = imagePath(attachment)
    const saved = path === undefined ? '' : ` Read-only copy saved at ${JSON.stringify(path)}.`
    return {
      type: 'text',
      text: reading === null
        ? `[Image ${label}: you cannot see images and it could not be read right now.${saved} Ask the user what it shows if it matters.]`
        : `[Image ${label}.${saved} You cannot see images, so ${reading.model} read it for you:]\n${reading.text}\n[End of image ${label}]`,
    }
  }

  // Members read the group as text, so a picture posted there reaches every member,
  // vision model or not, as its reading; the image block itself also rides with the
  // prompt for members whose model or tools can inspect it directly.
  async function imagesForGroup(attachments, sessionId) {
    await loadOcr()
    return Promise.all(attachments.map(async (attachment) => {
      const reading = await imageReading(attachment, sessionId)
      const label = imageLabel(attachment)
      const path = imagePath(attachment)
      const saved = path === undefined ? '' : ` (read-only copy saved at ${JSON.stringify(path)})`
      return reading === null
        ? `[Image ${label}${saved}: it could not be read right now. Ask the user what it shows if it matters.]`
        : `[Image ${label}${saved}, read by ${reading.model}:]\n${reading.text}\n[End of image ${label}]`
    }))
  }

  async function withImagesAsText(messages, sessionId) {
    if (!messages.some(liveImages)) return messages
    await loadOcr()
    const images = new Map()
    for (const message of messages) {
      if (!liveImages(message)) continue
      for (const block of message.content) {
        if (block?.type === 'image' && !block.offloaded) images.set(String(block.attachment.attachmentId), block.attachment)
      }
    }
    const readings = new Map(await Promise.all([...images].map(async ([id, attachment]) => [id, await imageReading(attachment, sessionId)])))
    return messages.map(message => (liveImages(message)
      ? {
          ...message,
          content: message.content.map(block => (block?.type === 'image' && !block.offloaded
            ? imageAsText(block.attachment, readings.get(String(block.attachment.attachmentId)))
            : block)),
        }
      : message))
  }

  ctx.on('llm/stream', function resultPictureStream(options, next) {
    if (rt.isCacheAffinityRewritten?.(options) || options.sessionId === undefined || rt.ownRequest(options)) return next()
    const stream = tracksNativeReview(options) ? () => reviewStream(options, next) : next
    if (!(options.messages ?? []).some(message => Array.isArray(message?.content) && message.content.some(block => block?.type === 'image'))) return stream()
    return (async function* imagesAsTextOrPass() {
      await rt.load()
      let messages = options.messages
      const bot = rt.sharedUploads && rt.botOfSession(options.sessionId)
      if (bot) {
        const grants = rt.sharedUploads.grantedTo(options.sessionId)
        for (const message of messages) {
          if (!pictureGrant(rt, message, bot)) continue
          for (const block of Array.isArray(message.content) ? message.content : []) {
            if (block?.type === 'image' && /^sha256:[a-f0-9]{64}$/.test(block.attachment?.attachmentId)) grants.add(block.attachment.attachmentId.slice(7))
          }
        }
        if (options.provider !== 'hermes-remote') messages = await rt.sharedUploads.withPaths(messages, options.sessionId, options.provider, options.signal)
      }
      const textOnly = rt.roomOf(options.sessionId) === undefined && !(await readsImages(options.provider, options.model))
      if ((!textOnly || !messages.some(liveImages)) && messages === options.messages) {
        yield* stream()
        return
      }
      // `next` cannot take new messages, so the rewritten request starts over; it
      // already carries path prefixes and no live image needing OCR, so it passes.
      const request = carryPrefixReusableCompaction(options, {
        ...options,
        messages: textOnly ? await withImagesAsText(messages, options.sessionId) : messages,
      })
      if (isAgentLoopRequest(options)) markAgentLoopRequest(freezeLoopRequest(request))
      yield* ctx.llm.stream(request)
    })()
  })

  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle' || !agent?.session || !rt.isBotSession(agent.id) || rt.readOnly() !== undefined) return
    const beforeSeq = agent.session.seq
    setImmediate(() => {
      void (async () => {
        try {
          if (!ctx.sessions.messageProjections.some(projection => projection.type === 'image/offload')) return
          const targets = offloadTargets(agent.session, beforeSeq)
          if (targets.length === 0) return
          agent.session.append('image/offload', { targets })
          await ctx.sessions.flush(agent.session)
        } catch (error) {
          rt.warn('ds-bot: old images for %s not offloaded: %s', agent.id, error)
        }
      })()
    })
  })

  Object.assign(rt, { imagesForGroup, readsImagesStrict })
}
