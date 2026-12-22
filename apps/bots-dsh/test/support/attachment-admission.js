import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
async function commandClass() {
  // Expose the installed command class in memory. Admission and receipt code runs as shipped.
  const url = import.meta.resolve('@deepseek-ai/dsh-api-session-controller')
  const hook = registerHooks({
    load(specifier, context, next) {
      if (specifier !== url) return next(specifier, context)
      return { format: 'module', shortCircuit: true, source: `${readFileSync(new URL(url), 'utf8')}\nexport { SessionCommandController };\n` }
    },
  })
  try { return (await import(url)).SessionCommandController } finally { hook.deregister() }
}

export async function realAdmission(home) {
  const [{ Context }, { LocalAttachmentStore }, { FileUploads }, { createSession }, SessionCommandController] = await Promise.all([
    import('@deepseek-ai/cordis'), import('@deepseek-ai/dsh-attachment-local'),
    import('@deepseek-ai/dsh-client-file-upload'), import('../session-fixture.mjs'), commandClass(),
  ])
  const store = new LocalAttachmentStore(new Context(), { dshHome: join(home, 'dsh') })
  const agents = new Map()
  const uploads = Object.assign(Object.create(FileUploads.prototype), {
    ctx: { agents, attachments: store }, stagedFiles: new WeakMap(),
  })
  const append = (session, type, data, opts) => {
    const event = session.append(type, data, opts)
    uploads.observeSessionEvent(session, event)
    return event
  }
  for (const id of ['a', 'b']) {
    const session = createSession(id)
    agents.set(id, {
      id, session, model: { current: () => ({ provider: 'test', model: 'image' }) },
      followup(message) { append(session, 'user/message', message, { surfaceOp: 'append' }) },
    })
  }
  const commands = new SessionCommandController({
    agents, attachments: store, fileUploads: uploads, llm: { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) },
  }, {
    resolveAgent: async id => ({ agent: agents.get(id) }),
    serializeImageAdmission: async (_, admit) => admit(),
  }, home)
  return { agents, commands, store, uploads }
}
