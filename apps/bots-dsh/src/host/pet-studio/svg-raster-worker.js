import { readFile } from 'node:fs/promises'
import { parentPort, workerData } from 'node:worker_threads'
import { initWasm, Resvg } from '@resvg/resvg-wasm'
import { decodeDrawing, DRAWING_BYTES } from './references.js'

const wasm = new URL(import.meta.resolve('@resvg/resvg-wasm/index_bg.wasm'))
await initWasm(await WebAssembly.compile(await readFile(wasm)))
const render = new Resvg(workerData, {
  fitTo: { mode: 'width', value: 1024 }, font: { loadSystemFonts: false },
}).render()
const bytes = render.asPng()
if (bytes.length > DRAWING_BYTES || render.width !== 1024 || render.height !== 1024) throw new Error('Invalid PNG')
const { width, height } = decodeDrawing(bytes).pixels
if (width !== 1024 || height !== 1024) throw new Error('Invalid PNG')
parentPort.postMessage(bytes)
