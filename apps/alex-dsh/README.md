# `@automagik/alex-dsh`

Native DeepSeek Harness (DSH) provider plugin for **Automagik Alex** (`https://llm.automagik.si/v1`) and **Alex Cyber** security playbooks.

## Features

- **Native DSH Model Settings (`llm-pi-ai.providers.alex`)**: Registers the OpenAI-compatible Automagik Alex provider with DSH-validated `compat` defaults (`supportsDeveloperRole: false`, `supportsStore: true`, `supportsReasoningEffort: true`, `supportsUsageInStreaming: true`, `thinkingFormat: "openai"`, `maxTokensField: "max_tokens"`, `requiresReasoningContentOnAssistantMessages: true`).
- **All 12 Alex Models**:
  - `alex` — Alex Auto (131,072 ctx / 49,152 max tokens, reasoning)
  - `alex-free` — Alex Free (131,072 ctx / 49,152 max tokens, reasoning)
  - `alex-eco` — Alex Eco (131,072 ctx / 49,152 max tokens, reasoning)
  - `alex-fast` — Alex Fast (131,072 ctx / 49,152 max tokens, reasoning)
  - `alex-swarm` — Alex Swarm (131,072 ctx / 49,152 max tokens, reasoning)
  - `alex-voice` — Alex Voice (8,192 ctx / 384 max tokens, sub-100ms realtime)
  - `alex-vision` — Alex Vision (65,536 ctx / 16,384 max tokens, text + image, reasoning)
  - `alex-cx` — Alex CX (131,072 ctx / 49,152 max tokens, reasoning)
  - `alex-code` — Alex Code (131,072 ctx / 49,152 max tokens, reasoning)
  - `alex-translate` — Alex Translate (131,072 ctx / 49,152 max tokens, reasoning)
  - `alex-cyber-blue` — Alex Cyber Blue (131,072 ctx / 49,152 max tokens, defensive security, `store: false` default)
  - `alex-cyber-red` — Alex Cyber Red (131,072 ctx / 49,152 max tokens, authorized offensive audit, `store: false` default)
- **Dual Authentication Modes**:
  - **Automagik ID OIDC Device-Code Login** (`POST /oidc/cli/device` and `POST /oidc/cli/device/poll` with strict `id.automagik.si` / gateway origin verification), automatically provisioning and saving the personal virtual key into DSH `ctx.credentials` (`AUTOMAGIK_LLM_API_KEY`).
  - **Direct API Key** (`AUTOMAGIK_LLM_API_KEY`) with strict header-safe validation and atomic credential rollback if DSH refuses the route mutation.
  - **Idempotent Auto-Activation**: On startup (and when credentials update), automatically registers `llm-pi-ai.providers.alex` whenever `AUTOMAGIK_LLM_API_KEY` is already configured, without overwriting explicit user route customizations.
- **Alex Cyber Playbooks**: Bundles all 6 bilingual (`en` and `pt-BR`) security playbooks with `"store": false` defaults, API quickstart snippets (`cURL`, `Python`, `JavaScript`), and injection-free structured `argv` launch builders for **Automagik**, **DSH**, **`omp`**, and **Claude Code**.

## Cordis Service API (`ctx.alex`)

Once loaded through `cordis.patch.yml` (`id: automagik-alex`), the plugin provides `ctx.alex`:

- `ctx.alex.status()` — returns provider registration and credential state.
- `ctx.alex.models()` — returns the canonical 12-model Alex family metadata.
- `ctx.alex.connectApiKey(apiKey, options?)` — validates and stores `AUTOMAGIK_LLM_API_KEY` and wires `llm-pi-ai.providers.alex`.
- `ctx.alex.startDeviceLogin(options?)` — initiates an Automagik ID device-code login.
- `ctx.alex.completeDeviceLogin({ deviceCode, intervalSec, expiresInSec, signal, onStatus })` — polls until approved, stores the provisioned key, and wires `llm-pi-ai.providers.alex`.
  An optional gateway-returned `base_url` is saved on `llm-pi-ai.providers.alex` after validation against `https://*.automagik.si` or the configured gateway origin and the required `/v1` path.
- `ctx.alex.disconnect(options?)` — removes the user `alex` route and unsets its unshared writable key.
- `ctx.alex.playbooks({ lang })` — returns the 6 localized Alex Cyber playbooks.
- `ctx.alex.buildLaunchSpec(playbookId, { harness, lang, model })` — returns structured `argv`, display `command`, `prompt`, `store: false`, and Automagik deeplink.

## Development

```bash
bun run harness
npm run lint
npm test
```
