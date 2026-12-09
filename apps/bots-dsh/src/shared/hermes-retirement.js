export const HERMES_REMOTE_NOTICE = 'hermes-remote-retirement'
export const RETIREMENT_TITLE = 'Remote Hermes is being retired'
export const RETIREMENT_DETAIL = 'Hermes now runs on this computer. Your Remote Hermes chats, history and schedules keep working.'
export const isRemoteHermes = ref => typeof ref === 'string' && ref.startsWith('hermes-remote/')
export const isLocalHermes = ref => typeof ref === 'string' && ref.startsWith('acp-hermes/')
export const hermesSchedules = (view, sessionId) => (view?.tasks ?? [])
  .filter(task => task.sessionId === sessionId && task.status !== 'ended').map(task => task.id).sort()
