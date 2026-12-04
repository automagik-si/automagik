import { decodeImage } from '../../../acp-dsh/src/host/agent-image.js'

// Mirror aside-run.js imageBlocks while leaving the model reply under test control.
export function fakeSvgReview(reply, { imageSupport = true } = {}) {
  return async request => {
    const prompt = request.readPrompt()
    const { images } = prompt
    const refuse = message => Object.assign(new Error(message), { code: 'acp/aside-unavailable' })
    if (images !== undefined) {
      if (!Array.isArray(images) || images.length > 4) throw refuse('An aside can read up to four images.')
      if (images.length && !imageSupport) throw refuse('This agent did not offer image input.')
      for (const image of images) {
        if (!image || !decodeImage(image, 4 * 1024 * 1024)) {
          throw refuse('An aside image must be a PNG, JPEG or WebP of at most 4 MiB.')
        }
      }
    }
    return reply(request, prompt)
  }
}
