// Automagik's own GitHub sign-in app, laid over the GitHub entry of the upstream catalog.
// catalog.js is upstream's file and stays without a diff (official-apps.test.js), so the
// default client id lives here and index.js applies it to the entry it serves.

// OWNER TO FILL IN: the client id of Automagik's own GitHub OAuth App, the one value
// "Sign in with GitHub" (the device flow) needs. Register the app under the automagik-si
// organization (Settings → Developer settings → OAuth Apps → New OAuth App), tick
// "Enable Device Flow", and paste its client id here. A device-flow client id is public and
// no client secret goes with it, so it ships in the code. AUTOMAGIK_GITHUB_OAUTH_CLIENT_ID
// overrides it. Empty (no such app exists yet): GitHub offers the machine's gh login and a
// pasted token instead, never a NOT SET UP dead end.
export const AUTOMAGIK_GITHUB_CLIENT_ID = ''

export const githubClientId = (env = process.env) => env.AUTOMAGIK_GITHUB_OAUTH_CLIENT_ID?.trim() || AUTOMAGIK_GITHUB_CLIENT_ID

// Read once, as catalog.js reads its own.
export const GITHUB_APP_CLIENT_ID = githubClientId()

// The GitHub catalog entry with Automagik's app as its device-flow client; any other entry as it is.
export function withGitHubApp(entry, id = GITHUB_APP_CLIENT_ID) {
  if (entry?.id !== 'github' || entry.auth?.client?.deviceFlow !== true || entry.auth.client.id === id) return entry
  return { ...entry, auth: { ...entry.auth, client: { ...entry.auth.client, id } } }
}
