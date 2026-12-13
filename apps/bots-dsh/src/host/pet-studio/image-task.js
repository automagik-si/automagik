import { createWebpCodec, decodeImageAsync, encodePngAsync, referenceBoardAsync } from './codec.js'
import {
  assertComposition, composeFrames, matteImage, resample, validateComposition,
} from './compose.js'

export async function runImageTask(input, onPhase = () => {}) {
  const { base, sheet, baseKey, sheetKey, codec, manifest } = input
  const options = { codec }
  const drawing = await decodeImageAsync(base, options)
  if (input.mode === 'matte') {
    const { maxSide, byteLimit } = input
    const image = matteImage(drawing.pixels, baseKey)
    const scale = Math.min(1, maxSide / Math.max(image.width, image.height))
    const resized = scale === 1 ? image : resample(image,
      Math.ceil(image.width * scale), Math.ceil(image.height * scale), [scale, 0, 0, scale, 0, 0])
    const data = await encodePngAsync(resized, options)
    if (data.length <= byteLimit) return { png: data }
    return { png: (await referenceBoardAsync([resized], { byteLimit, codec })).data }
  }

  const poses = await decodeImageAsync(sheet, options)
  const frames = composeFrames(drawing.pixels, poses.pixels, { baseKey, sheetKey, onPhase })
  onPhase('checking')
  const webp = await createWebpCodec(codec)
  const exact = { lossless: 1, exact: 1 }
  const atlas = await webp.encode(frames.sheet, exact)
  const strip = await webp.encode(frames.sleep, exact)
  const report = validateComposition(frames, {
    sheetBytes: Buffer.from(atlas), sleepBytes: Buffer.from(strip),
    decodedSheet: await webp.decode(atlas), decodedSleep: await webp.decode(strip),
    manifest, petId: manifest?.id,
  })
  assertComposition(report)
  return { sheet: Buffer.from(atlas), sleep: Buffer.from(strip), report }
}
