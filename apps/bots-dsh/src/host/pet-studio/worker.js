import { Worker } from 'node:worker_threads'
import { abortable } from '../attachment-text.js'
import { BOARD_BYTES, refuse } from './constants.js'

const ASSEMBLY_FAILED = 'The pet images could not be assembled. Try again.'

export async function imageWorker(input, { signal, onPhase = () => {} }) {
  signal?.throwIfAborted()
  const worker = new Worker(new URL('./compose-worker.js', import.meta.url), {
    resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 },
  })
  try {
    const work = new Promise((resolve, reject) => {
      worker.on('message', message => {
        if (message.phase) {
          try { onPhase(message.phase) } catch (error) { reject(error) }
        }
        else if (message.error) reject(refuse(message.error))
        else resolve(message)
      })
      worker.once('error', reject)
      worker.once('exit', () => reject(refuse(ASSEMBLY_FAILED)))
      worker.postMessage(input)
    })
    return await abortable(() => work, signal)
  } catch (error) {
    if (signal?.aborted) throw signal.reason
    throw error?.code === 'bot/refused' ? error : refuse(ASSEMBLY_FAILED)
  } finally {
    await worker.terminate()
  }
}

export async function composeInWorker(input, options = {}) {
  const { sheet, sleep, report } = await imageWorker(input, options)
  return { sheet: Buffer.from(sheet), sleep: Buffer.from(sleep), report }
}

export async function matteInWorker(base, baseKey, options = {}) {
  const { signal, maxSide = 512, byteLimit = BOARD_BYTES } = options
  const input = { mode: 'matte', base, baseKey, maxSide, byteLimit }
  const { png } = await imageWorker(input, { signal })
  return Buffer.from(png)
}
