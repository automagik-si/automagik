// The words Bitwarden setup shares between the host (host/bitwarden-cloud.js runs the setup and refuses
// who may not take it) and the Connect Bitwarden card (client/bitwarden-card.js draws each step and
// each refusal). One list, so the card can name the step a failure belongs to.

// The setup's steps, in the order the host runs them: [step, title]. A failure's reason is setup-<step>.
export const SETUP_STEPS = Object.freeze([
  ['manager', 'Check the plugin manager'],
  ['vault', 'Turn on Vault'],
  ['service', 'Start Vault'],
  ['bws', 'Fetch bws 2.1.0'],
  ['provider', 'Turn on Bitwarden Secrets Manager'],
  ['ready', 'Start Bitwarden Secrets Manager'],
])

// RFC 0034 Q10 amendment: on Automagik Cloud only the team owner's own session changes Bitwarden.
export const OWNER_ONLY = 'Only the team owner, signed in to this Automagik Cloud workspace, can change Bitwarden here.'
// Off Cloud, a page that is not on this computer may not run the setup or hand over a token.
export const SETUP_LOCAL_ONLY = 'Set Bitwarden up in Settings on this computer.'
export const TOKEN_LOCAL_ONLY = 'Change Bitwarden in Settings on this computer.'

// The Secrets Manager servers the token form offers; a custom server is an https URL.
export const BITWARDEN_SERVERS = Object.freeze(['us', 'eu'])
