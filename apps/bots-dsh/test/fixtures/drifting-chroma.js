const corners = [[255, 45, 255], [255, 32, 255], [251, 53, 237], [250, 53, 239]]
export const side = 128
export const character = [54, 188, 145]
export const nearKeyDetail = [251, 53, 237, 255]

export function driftingChroma() {
  const data = Buffer.alloc(side * side * 4)
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const u = x / (side - 1), v = y / (side - 1)
      const inset = Math.min(x, y, side - 1 - x, side - 1 - y)
      const coverage = inset >= 30 ? 1 : [0.14, 0.22][inset - 28] ?? 0
      const color = character.map((value, c) => {
        const top = corners[0][c] * (1 - u) + corners[1][c] * u
        const bottom = corners[2][c] * (1 - u) + corners[3][c] * u
        const background = top * (1 - v) + bottom * v
        return Math.round(value * coverage + background * (1 - coverage))
      })
      data.set([...color, 255], (y * side + x) * 4)
    }
  }
  for (let y = 60; y < 68; y++) {
    for (let x = 60; x < 68; x++) data.set(nearKeyDetail, (y * side + x) * 4)
  }
  return { width: side, height: side, data }
}
