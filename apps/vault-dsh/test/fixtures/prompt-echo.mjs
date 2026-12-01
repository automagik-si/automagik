import { writeSync } from 'node:fs'
import { createInterface } from 'node:readline'

writeSync(2, '? Two-step login code: ')
const input = createInterface({ input: process.stdin })
input.once('line', line => {
  writeSync(1, JSON.stringify({ success: true, data: { raw: line } }))
  input.close()
  process.stdin.destroy()
})
