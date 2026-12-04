import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { parentPort } from 'node:worker_threads'
import { assertComposition, composeFrames, matteImage, resample, validateComposition } from './compose.js'
import { decodeDrawing, encodePng, referenceBoard } from './references.js'

async function codec() {
  const encoderPath = import.meta.resolve('@jsquash/webp/encode.js')
  // Resolve the codec's dependency from its own install, including in pnpm's layout.
  const { simd } = createRequire(encoderPath)('wasm-feature-detect')
  const [encoder, decoder, useSimd] = await Promise.all([
    import(encoderPath), import('@jsquash/webp/decode.js'), simd(),
  ])
  const compile = async path => WebAssembly.compile(await readFile(new URL(path, encoderPath)))
  const [encodeWasm, decodeWasm] = await Promise.all([
    compile(useSimd ? './codec/enc/webp_enc_simd.wasm' : './codec/enc/webp_enc.wasm'),
    compile('./codec/dec/webp_dec.wasm'),
  ])
  await encoder.init(encodeWasm)
  decoder.init(decodeWasm)
  return { encode: encoder.default, decode: decoder.default }
}

async function compose({ base, sheet, baseKey, sheetKey }) {
  const phase = value => parentPort.postMessage({ phase: value })
  phase('cutting-out')
  const frames = composeFrames(decodeDrawing(base).pixels, decodeDrawing(sheet).pixels,
    { baseKey, sheetKey, onPhase: phase })
  phase('checking')
  const { encode, decode } = await codec()
  const options = { lossless: 1, exact: 1 }
  const atlas = await encode(frames.sheet, options)
  const strip = await encode(frames.sleep, options)
  // Only the two buffers just encoded above may enter this decoder.
  const report = validateComposition(frames, {
    sheetBytes: Buffer.from(atlas), sleepBytes: Buffer.from(strip),
    decodedSheet: await decode(atlas), decodedSleep: await decode(strip),
  })
  assertComposition(report)
  parentPort.postMessage({ sheet: atlas, sleep: strip, report }, [atlas, strip])
}

async function matte({ base, baseKey, maxSide, byteLimit }) {
  const image = matteImage(decodeDrawing(base).pixels, baseKey)
  const scale = Math.min(1, maxSide / Math.max(image.width, image.height))
  const resized = scale === 1 ? image : resample(image, Math.ceil(image.width * scale), Math.ceil(image.height * scale),
    [scale, 0, 0, scale, 0, 0])
  const data = encodePng(resized)
  const png = data.length <= byteLimit ? data : referenceBoard([resized], byteLimit).data
  parentPort.postMessage({ png })
}

parentPort?.once('message', input => {
  const work = input.mode === 'matte' ? matte(input) : compose(input)
  work.catch(error => {
    parentPort.postMessage({ error: error?.code === 'bot/refused' ? error.message : 'The pet images could not be assembled. Try again.' })
  })
})
