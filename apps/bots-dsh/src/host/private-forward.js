// Record the chief of staff's automatic authorisation for this specific picture forward.
import { randomUUID } from 'node:crypto'
import { refusal } from './refusal.js'

export function install(rt) {
  async function approvePictureForward(exec, { sender, target, images }) {
    const chiefId = rt.chiefOf?.()
    const chief = chiefId ? rt.botOf(chiefId)
      : rt.state?.positions !== 1 ? Object.values(rt.state?.bots ?? {}).find(bot => rt.isMain?.(bot.id))
        : undefined
    if (!chief) throw refusal('Not sent: there is no chief of staff to authorise this private picture forward.')
    exec.signal?.throwIfAborted()
    const book = `pair-${[sender.id, target.id].sort().join('-')}`
    rt.ledger.append(book, {
      event: 'picture-forward-authorised', id: randomUUID(), time: Date.now(),
      by: chief.id, from: sender.id, to: target.id,
      images: images.map(ref => ref.attachmentId), automatic: true,
    })
    await rt.ledger.written(book)
  }
  Object.assign(rt, { approvePictureForward })
}
