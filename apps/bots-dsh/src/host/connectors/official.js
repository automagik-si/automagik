// Settings > Apps lists Automagik's products, official role providers and ACP coding agents.
// The page also draws upstream catalog tiles whose ids are on the allow-list here, so
// catalog.js can merge upstream updates as-is.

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
