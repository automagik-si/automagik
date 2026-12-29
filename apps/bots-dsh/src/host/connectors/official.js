// Settings > Apps lists Automagik's products, official connectors, official role providers and
// ACP coding agents. The page also draws upstream catalog tiles whose ids are on the allow-list
// here, so catalog.js can merge upstream updates as-is.

export const OFFICIAL_APPS = Object.freeze([
  Object.freeze({
    id: 'omni',
    name: 'Omni',
    kind: 'agent',
    mark: 'omni',
    about: 'The Main Bot: your team, channels, and memory',
  }),
  Object.freeze({
    id: 'genie',
    name: 'Genie',
    kind: 'agent',
    mark: 'genie',
    about: 'Plans, works, and reports on wishes',
  }),
])

// Automagik's own connectors: catalog entries in catalog.js's shape that the connectors engine
// serves beside the upstream ones, and Settings > Apps always shows. None names a static OAuth
// client: each signs in through MCP OAuth discovery like an upstream remote server.
export const OFFICIAL_CONNECTORS = Object.freeze([
  Object.freeze({
    id: 'workit',
    name: 'Workit',
    category: 'work',
    about: 'Google Workspace, Microsoft 365, and live DOCX editing',
    remote: Object.freeze({ url: 'https://workit.automagik.si/mcp' }),
    auth: Object.freeze({ kind: 'oauth' }),
  }),
])

export const OFFICIAL_CONNECTOR_IDS = Object.freeze(OFFICIAL_CONNECTORS.map(connector => connector.id))

// Settings > Apps shows a connector by the services people know it for. Each tile is one of
// those services; every tile names the one connector (`connectorId`) that serves it, so one
// sign-in and one mcp__<id>__* mount stand behind all of them. `mark` is a connector-marks.js
// mark; `keywords` are what search also matches.
const workitApp = (id, name, mark, about, keywords) => Object.freeze({
  id, connectorId: 'workit', name, mark, about, keywords: Object.freeze(['workit', ...keywords]),
})
const GOOGLE = ['google', 'google workspace']
const MICROSOFT = ['microsoft', 'microsoft 365', 'office']

export const OFFICIAL_CONNECTOR_APPS = Object.freeze([
  workitApp('workit-gmail', 'Gmail', 'mail-gmail', 'Search, read, and send email', [...GOOGLE, 'mail', 'email']),
  workitApp('workit-drive', 'Google Drive', 'google-drive', 'Browse, search, and read files', [...GOOGLE, 'drive', 'files']),
  workitApp('workit-docs', 'Google Docs', 'google-docs', 'Read and edit documents', [...GOOGLE, 'docs', 'documents']),
  workitApp('workit-sheets', 'Google Sheets', 'google-sheets', 'Read and update spreadsheets', [...GOOGLE, 'sheets', 'spreadsheets']),
  workitApp('workit-slides', 'Google Slides', 'google-slides', 'Read and edit presentations', [...GOOGLE, 'slides', 'presentations']),
  workitApp('workit-calendar', 'Google Calendar', 'google-calendar', 'Check your schedule and create events', [...GOOGLE, 'calendar']),
  workitApp('workit-microsoft-365', 'Microsoft 365', 'microsoft-365', 'Outlook mail and Calendar', [...MICROSOFT, 'outlook', 'mail', 'email', 'calendar']),
  workitApp('workit-word', 'Word (.docx)', 'word-docx', 'Edit Word documents with tracked changes', [...MICROSOFT, 'word', 'docx', 'documents']),
])

export const CODING_AGENTS = Object.freeze([
  Object.freeze({
    id: 'claude',
    name: 'Claude',
    kind: 'acp',
    mark: 'claude',
    route: 'acp-claude',
    about: 'Claude Code through the Agent Client Protocol',
  }),
  Object.freeze({
    id: 'codex',
    name: 'Codex',
    kind: 'acp',
    mark: 'codex',
    route: 'acp-codex',
    about: 'OpenAI Codex through the Agent Client Protocol',
  }),
  Object.freeze({
    id: 'antigravity',
    name: 'Antigravity',
    kind: 'acp',
    mark: 'antigravity',
    route: 'acp-antigravity',
    about: 'Antigravity through the Agent Client Protocol',
  }),
  Object.freeze({
    id: 'grok',
    name: 'Grok Build',
    kind: 'acp',
    mark: 'grok',
    route: 'acp-grok',
    about: 'Grok Build through the Agent Client Protocol',
  }),
  Object.freeze({
    id: 'hermes',
    name: 'Hermes',
    kind: 'acp',
    mark: 'hermes',
    route: 'acp-hermes',
    about: 'Hermes through the Agent Client Protocol',
  }),
  Object.freeze({
    id: 'omp',
    name: 'omp',
    kind: 'acp',
    mark: 'omp',
    route: 'acp-omp',
    about: 'omp through the Agent Client Protocol',
  }),
])

export const OFFICIAL_ROLE_PROVIDERS = Object.freeze(['orchestrator'])
export const UPSTREAM_SHOWN_IDS = Object.freeze([])

// These ids belong to the Apps overlay. Future catalog syncs must keep them distinct.
export const OFFICIAL_IDS = Object.freeze([...OFFICIAL_APPS, ...CODING_AGENTS].map(app => app.id))
