import { parentPort } from 'node:worker_threads'
import { runImageTask } from './image-task.js'

parentPort?.once('message', async input => {
  try {
    const result = await runImageTask(input, phase => parentPort.postMessage({ phase }))
    parentPort.postMessage(result)
  } catch (error) {
    const message = error?.code === 'bot/refused'
      ? error.message : 'The pet images could not be assembled. Try again.'
    parentPort.postMessage({ error: message })
  }
})
