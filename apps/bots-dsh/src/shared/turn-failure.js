export const TURN_FAILURE_RECORD = 'plugin:automagik/turn-failure'

export function requestProviderOf(event) {
  const provider = event?.type === 'request/header' ? event.data?.header?.config?.provider : event?.data?.provider
  return typeof provider === 'string' && provider !== '' ? provider : undefined
}
