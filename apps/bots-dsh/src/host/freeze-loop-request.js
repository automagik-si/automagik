// Rebuilt loop requests keep DSH's frozen content and envelope contract.
export function freezeLoopRequest(request) {
  const pending = [request.messages, request.system]
  while (pending.length > 0) {
    const node = pending.pop()
    if (node === null || typeof node !== 'object' || Object.isFrozen(node)) continue
    if (node instanceof AbortSignal) continue
    Object.freeze(node)
    for (const child of Object.values(node)) pending.push(child)
  }
  return Object.freeze(request)
}
