import { call } from './api.js'
import { t } from './i18n.js'

// Settings → Pets keeps its list right: every change to the pet library made in this window (a Hatch, a
// Rename, a Delete) tells each open page, which reads the list again.
const libraryListeners = new Set()
export function onPetLibraryChange(listener) {
  libraryListeners.add(listener)
  return () => { libraryListeners.delete(listener) }
}
const changed = (reply) => {
  for (const listen of [...libraryListeners]) {
    try { listen() } catch { /* One page never stops another page or the change itself. */ }
  }
  return reply
}
export const petStudio = (action, payload, signal) => {
  const reply = call('pet-studio-' + action, payload, signal)
  return action === 'save' ? reply.then(changed) : reply
}
export const petLibrary = (action, payload) => call('pet-' + action, payload).then(changed)

export const REFERENCE_TYPES = 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml'
const types = new Set(REFERENCE_TYPES.split(','))
const REFERENCE_SIDE = 1536

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = reject
    image.src = url
  })
}

export async function studioReference(file, byteLimit) {
  const unreadable = () => new Error(t('Use a PNG, JPEG, WebP, GIF or SVG reference image.'))
  if (!types.has(file.type)) throw unreadable()
  const url = URL.createObjectURL(file)
  try {
    // The image stays detached, including SVG and the first frame of GIF.
    const image = await loadImage(url)
    if (!image.naturalWidth || !image.naturalHeight) throw unreadable()
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    let scale = Math.min(1, REFERENCE_SIDE / Math.max(image.naturalWidth, image.naturalHeight))
    for (;;) {
      canvas.width = Math.max(1, Math.floor(image.naturalWidth * scale))
      canvas.height = Math.max(1, Math.floor(image.naturalHeight * scale))
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
      if (!blob) throw unreadable()
      if (blob.size <= byteLimit) {
        const bytes = new Uint8Array(await blob.arrayBuffer())
        let binary = ''
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
        return { mimeType: 'image/png', base64: btoa(binary), name: file.name }
      }
      if (canvas.width === 1 && canvas.height === 1) throw unreadable()
      scale *= Math.min(0.9, Math.sqrt(byteLimit / blob.size) * 0.95)
    }
  } catch {
    throw unreadable()
  } finally {
    URL.revokeObjectURL(url)
  }
}

function webpUrl(base64) {
  const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0))
  return URL.createObjectURL(new Blob([bytes], { type: 'image/webp' }))
}

export function studioPreview({ sheet, sleep }) {
  const atlas = webpUrl(sheet)
  try {
    return { version: 2, sheet: atlas, sleep: webpUrl(sleep) }
  } catch (error) {
    URL.revokeObjectURL(atlas)
    throw error
  }
}
