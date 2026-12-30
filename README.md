<p align="center"><img src="apps/desktop/assets/icon.png" width="112" alt="The Automagik mark"></p>

<h1 align="center">Automagik</h1>

<p align="center"><b>AI that belongs to everyone — a team of AI helpers that lives in your chats.</b></p>

<p align="center">Open building blocks of superintelligence, part of <a href="https://weunfold.ai/">we unfold</a>.<br>
Use one helper on your own machine, or bring the whole family together.</p>

<p align="center">
  <a href="https://automagik.si/#film"><img src="apps/landing/assets/screens/pip-delegates.png" width="720" alt="Automagik at work: Pip, the Main Bot, hands a request to Genie"></a>
</p>

<p align="center"><b>The film: our own GTM team.</b> The team launching Automagik, at work. Music only, no voice-over.<br>
<a href="https://automagik.si/#film">Watch the film on automagik.si</a></p>

<p align="center">
  <a href="https://github.com/automagik-si/automagik/releases/latest/download/Automagik-Mac.dmg"><b>⬇ Download for Mac</b></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/automagik-si/automagik/releases/latest/download/Automagik-Linux.deb"><b>⬇ Download for Linux</b></a>
</p>

<p align="center">Automagik Cloud is invite-only early access (not open for public sign-up yet). <a href="https://automagik.si/cloud/">Join the Cloud waitlist on automagik.si</a></p>

<p align="center"><sub>Open-source projects across the family (<a href="LICENSE">Automagik</a>, <a href="https://github.com/automagik-si/genie">Genie</a>, <a href="https://github.com/automagik-si/omni">Omni</a>, <a href="https://github.com/automagik-si/arca">Arca</a>, <a href="https://github.com/automagik-si/arca-os">Arca OS</a>, <a href="https://github.com/automagik-si/alexandria">Alexandria</a>, <a href="https://github.com/automagik-si/workit">Workit</a>) are Apache-2.0.<br>
Automagik Desktop runs on Mac with Apple silicon (macOS 13 or newer) and Linux on a 64-bit PC.</sub></p>

---

## Two modes

**Team mode** is the desktop app: a team of long-lived Bots, each with its own name, role, model and memory. They talk to you, to each other and in group chats, run scheduled tasks, and each drives a browser of its own. With an [Omni](https://github.com/automagik-si/omni) connected, your WhatsApp, Telegram, Slack and other channels sit in the same window, and the Bot you put on a chat acts when something happens there. The team runs on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH).

**Code mode** is your code agents in the real [Herdr](https://herdr.dev) window, with the Automagik pack: a sidebar of spaces, Bots and workers across coding harnesses. Nothing in Herdr is rebuilt. The app's **Team | Code** switch shows the Code side inside the app; the **Herdr** button on a Code row brings the Herdr window forward on the space for that Bot's folder, and the **Work** button (a briefcase) in Herdr's footer brings you back. The app download alone does not set Code mode up: it needs Herdr and the pack, and [the pack's installer](herdr/README.md#install) sets up both.

## Building blocks

Each block in this repository is usable on its own:

- **[Desktop & Team mode](apps/desktop/README.md)** ([`apps/bots-dsh`](apps/bots-dsh/README.md)): the Bot team on DeepSeek Harness — long-lived Bots with their own name, role, model and memory, group chats, schedules and the Bot browser.
- **[Code mode (Herdr)](herdr/README.md)** & **[`am`](am/README.md)**: your code agents in the real Herdr window with the Automagik pack (nothing in Herdr is rebuilt), plus `am` for standalone or headless hosts.
- **[Mobile / Pocket](apps/pocket/README.md)**: your coding agents on your Android phone (Android 8.0+), paired to your own machines over Pocket Link (no Cloud account needed).
- **[Usage meter (`usagemeter`)](meter/usagemeter/README.md)**: the local Rust token meter that records usage and cost on the machine and answers `usagemeter query`.
- **[Automagik ID](apps/id/README.md)**: one passkey and OAuth identity (`id.automagik.si`, live and enabled by default in Desktop) shared across Automagik tools.
- **[Automagik Cloud](https://automagik.si/cloud/)**: private hosted workspaces and organisations with one sign-in — invite-only early access, not open for public sign-up yet (not Apache-2.0; no prices or dates published; public contracts in [RFC 0024](docs/rfcs/0024-automagik-cloud.md) and [RFC 0032](docs/rfcs/0032-automagik-id.md)).

## What makes it yours

- **Your model.** Connect the AI account you already have, or an API key from a provider you use. Each Bot runs on the model you give it.
- **Your files and memory, on your computer.** What the team keeps is in one folder, `.automagik` in your home folder. Each Bot keeps notes across its conversations, each group chat keeps its own, and the team shares one more. Your chats stay in your Omni. What your Bots read and write goes to the AI account you connected, under that company's terms.
- **Secrets the Bots never see.** When a Bot needs an API key, a token or a password, it asks with a card in its own chat. You type the value; the Bot never sees it.
- **It asks before it acts as you.** Before a Bot sends a message as you to a person, deletes something or disconnects a channel, it shows you exactly what it will do and asks first. The exceptions: your Main Bot and an Omni Bot read your chats and post to a group, a WhatsApp channel or your own chat with yourself without asking. Any other Bot reads and posts only where you allow: the first time it wants a chat it asks, and you answer **Once**, **Always** or **No**; after **Always** it posts to that group without asking again.

## Install

The current release is always at [Releases](https://github.com/automagik-si/automagik/releases/latest).

**Mac** (Apple silicon, macOS 13 or newer):

1. [Download Automagik for Mac](https://github.com/automagik-si/automagik/releases/latest/download/Automagik-Mac.dmg).
2. Open **Automagik-Mac.dmg** and drag the Automagik icon onto the Applications folder.
3. Open **Automagik** from Applications.

**Linux** (64-bit PC):

1. [Download Automagik for Linux (.deb)](https://github.com/automagik-si/automagik/releases/latest/download/Automagik-Linux.deb) for Ubuntu or Debian.
2. Double-click it and choose **Install**, or run `sudo apt install ./Automagik-Linux.deb`.
3. Open **Automagik** from your apps.

On another Linux, use the [AppImage](https://github.com/automagik-si/automagik/releases/latest/download/Automagik-Linux.AppImage). On Windows, use [the plugins in your own DSH Desktop](#install-into-your-own-dsh).

The app has two things to connect when you are ready: an Omni and an AI account. Both can wait. The full guide, updates, your data and uninstall are in [apps/desktop](apps/desktop/README.md). Code mode installs separately: [herdr](herdr/README.md#install). Mobile (Android): [apps/pocket](apps/pocket/README.md#install). `am` alone on a host without the Herdr app (install, verify, update, roll back): [am/README.md](am/README.md).

**For your code agent**: `npx skills add automagik-si/automagik --skill am` adds the skill that teaches it `am`, Automagik's one command.

## Automagik family

Automagik is a modular family — start with one project or bring them together:

| Project | What it does | Repository | Website |
|---|---|---|---|
| **Automagik** | Desktop & Mobile agent team, Herdr Code mode pack, `am`, `usagemeter`, Automagik ID & DSH plugins | **this repo** | [automagik.si](https://automagik.si) |
| **[Genie](https://github.com/automagik-si/genie)** | Turn a wish into a branch, a test run and a report you approve (`genie desktop` opens on the team) | [automagik-si/genie](https://github.com/automagik-si/genie) | [automagik.si/genie](https://automagik.si/genie/) |
| **[Omni](https://github.com/automagik-si/omni)** | Connect WhatsApp, Telegram, Slack, Discord and other channels to your Bot team (`omni desktop`) | [automagik-si/omni](https://github.com/automagik-si/omni) | [automagik.si/omni](https://automagik.si/omni/) |
| **[Arca](https://github.com/automagik-si/arca)** | Be your own cloud — self-host Automagik, Omni, Postgres, NATS & agent sandboxes over an Iroh QUIC P2P mesh with passkey approvals | [automagik-si/arca](https://github.com/automagik-si/arca) | [automagik.si/arca](https://automagik.si/arca/) |
| **[Arca OS](https://github.com/automagik-si/arca-os)** | Immutable bare-metal host OS for Arca (Arca OS 2 Firecracker-native and IncusOS images; erases target disk on install) | [automagik-si/arca-os](https://github.com/automagik-si/arca-os) | — |
| **[Alexandria](https://github.com/automagik-si/alexandria)** | Open Intelligence unified model (`alex`), live benchmarks, Open Books & verified consumer-GPU recipes | [automagik-si/alexandria](https://github.com/automagik-si/alexandria) | [automagik.si/alexandria](https://automagik.si/alexandria/) |
| **[Workit](https://github.com/automagik-si/workit)** | Safe Google Workspace CLI (`wk`) & hosted [Streamable HTTP MCP server](https://workit.automagik.si/mcp) (optional read-only M365 pilot, Automagik ID auth) | [automagik-si/workit](https://github.com/automagik-si/workit) | [automagik.si/workit](https://automagik.si/workit/) |

Also in the family:

- **[`usagemeter`](meter/usagemeter/README.md)**: local token efficiency and cost intelligence across coding agents — no account, no upload.
- **[Automagik Cloud](https://automagik.si/cloud/)** (also branded **Arca Cloud**): invite-only early access, not open for public sign-up yet (no prices or dates published; join the waitlist or request a demo via [automagik.si/cloud](https://automagik.si/cloud/)). Not part of the Apache-2.0 open-source license; public contracts live in [RFC 0024](docs/rfcs/0024-automagik-cloud.md) and [RFC 0032](docs/rfcs/0032-automagik-id.md).

## This repository

Automagik's plugins for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH), the Automagik desktop and mobile apps, the Herdr pack (`herdr/`), standalone `am` (`am/`), the usage meter (`meter/`), and Automagik ID (`apps/id/`).

| Folder | Package | What it is |
|---|---|---|
| [`apps/bots-dsh`](apps/bots-dsh/README.md) | `@automagik/bots-dsh` | The Bot team: long-lived Bots, group chats, memory, settings, scheduled tasks, the Bot browser. Omni's and Genie's plugins build on it. |
| [`apps/welcome-dsh`](apps/welcome-dsh/README.md) | `@automagik/welcome-dsh` | The welcome: the octopus, the team step, and Connect AI through DSH's own sign-ins. |
| [`apps/alex-dsh`](apps/alex-dsh/README.md) | `@automagik/alex-dsh` | Native DSH provider plugin for Automagik Alex models, Automagik ID device-code login, and Alex Cyber playbooks. |
| [`apps/acp-dsh`](apps/acp-dsh/README.md) | `@automagik/acp-dsh` | Agents other than DSH's own, over ACP (Agent Client Protocol), as DSH models: the agent's tool calls show as DSH tool cards and ask through DSH's approval dialog (RFC 0003). |
| [`apps/locale-pt-br-dsh`](apps/locale-pt-br-dsh/README.md) | `@automagik/locale-pt-br-dsh` | Português: the Bot team's Brazilian Portuguese under DSH's own Portuguese entry. Adds no language of its own, so Settings › General › Language keeps one Portuguese row. |
| [`apps/multiuser-dsh`](apps/multiuser-dsh/README.md) | `@automagik/multiuser-dsh` | Server-side caller admission and attribution for gated workspaces (RFC 0038). |
| [`apps/vault-dsh`](apps/vault-dsh/README.md) | `@automagik/vault-dsh` | Bitwarden fields for approved Bot commands, with unlock and mapping in Settings › Secrets (RFC 0034). |
| [`apps/vault-bitwarden-dsh`](apps/vault-bitwarden-dsh/README.md) | `@automagik/vault-bitwarden-dsh` | Bitwarden import into Vault. |
| [`apps/vault-bitwarden-secrets-dsh`](apps/vault-bitwarden-secrets-dsh/README.md) | `@automagik/vault-bitwarden-secrets-dsh` | Bitwarden Secrets Manager import into Vault. |
| [`apps/vault-onepassword-dsh`](apps/vault-onepassword-dsh/README.md) | `@automagik/vault-onepassword-dsh` | 1Password service account import into Vault. |
| [`apps/desktop`](apps/desktop/README.md) | (the app) | The Automagik desktop app: DSH of its own with the Bot team, the welcome, Automagik ID, and Omni's channels and canvases. `omni desktop` opens it with Omni preloaded, `genie desktop` with Genie. |
| [`apps/pocket`](apps/pocket/README.md) | (Android app) | Automagik Mobile (Pocket): Android companion paired to your machines via Pocket Link. |
| [`apps/id`](apps/id/README.md) | `@automagik/id` | Automagik ID: shared passkey and OAuth identity service (`id.automagik.si`). |
| [`herdr`](herdr/README.md) | (Herdr pack) | Automagik Herdr pack: autonomous teams of coding agents across harnesses inside Herdr. |
| [`am`](am/README.md) | (CLI) | `am`, Automagik's one command for standalone or headless hosts. |
| [`meter/usagemeter`](meter/usagemeter/README.md) | `usagemeter` | Local Rust token meter for coding agents. |

Omni's own plugins (its channels and canvases) live with Omni, in [automagik-si/omni](https://github.com/automagik-si/omni) (`apps/omni-channels-dsh`, `apps/omni-canvas-dsh`), and carry Omni's version.

### Install into your own DSH

- **The desktop app**: download it from [Releases](https://github.com/automagik-si/automagik/releases/latest), or run `omni desktop`. See [apps/desktop](apps/desktop/README.md).
- **Into your own DSH**: the plugins run in DSH Desktop on macOS, Linux and native Windows. Add the Automagik market to DSH's plugin market and install from there:

  ```
  https://raw.githubusercontent.com/automagik-si/dsh-marketplace/main/index.json
  ```

  Every Omni also serves a market at `https://<your-omni>/api/market/index.json` with the release of these plugins it was tested with.

  Quit DSH Desktop completely before running `dsh plugin --profile desktop` commands. If the ACP adapter installer cannot find pnpm or npm, install Node.js with npm and restart DSH Desktop. To run your own Omni messaging server on Windows, use WSL.

Nothing here is published to npm. The plugins install as git sources pinned to a release commit, or from the tarballs each release carries (`plugins.json` lists their integrity).

### Develop

Bun for the repository's own tooling; the plugins run on Node, as DSH does (`node --test`, esbuild), with Bun installing them; the desktop app uses npm for Electron.

```sh
bun install && bun run check                    # versions, release tooling, market index
cd apps/bots-dsh && bun install && bun run harness && bun run test
cd apps/welcome-dsh && bun install && bun run harness && bun run test
cd apps/desktop && npm ci && npm test
node scripts/boot-check.mjs                     # boot the plugins with Omni's in headless Chromium
```

<details>
<summary>History (rename from omni-dsh / 3.11.x)</summary>

`@automagik/bots-dsh` and `@automagik/welcome-dsh` were `@automagik/omni-dsh` and `@automagik/omni-ai-dsh` in `automagik-dev/omni` (`apps/omni-ui-dsh`, `apps/omni-ai-dsh`), and the desktop app was `automagik-dev/omni-desktop`. They moved here with their history. What did not change with the names: plugin ids (`omni-ui`, `omni-ai`), routes and browser-storage prefixes. From 3.12 the team's home is Automagik's own (`~/.automagik/bots`, or `~/.automagik/desktop/bots` in the app), and the app's identity is Automagik's (`ai.namastex.automagik`): an app from 3.11.x or before is installed afresh, not updated.

- The Bot team's client bundle also answers to its former name, so channels and canvas plugins built before the rename keep working on it.
- In your own DSH: install `@automagik/bots-dsh` from the market. With both installed, the newer one runs (they share the plugin id); remove `@automagik/omni-dsh` when you like. A settings row in your profile's `cordis.patch.yml` that names `@automagik/omni-dsh` needs its `name:` changed to `@automagik/bots-dsh` to keep applying.

</details>

<details>
<summary>Versions and releases</summary>

One version for the whole repository, `3.N.P` (`scripts/version.ts`), above the 2.x builds `omni-desktop` released. A merge into `dev` is a release when it changes something that ships, decided by path (`scripts/lane.ts`). A desktop change, or a plugin change that moves DSH or what a plugin installs with, cuts a full release, `3.N.0`, with the app (`desktop-build.yml`); any other change to one part alone (the plugins, the Herdr pack, Pocket, `am` or usagemeter) cuts a patch without a desktop build. `release.yml` tags `v<version>`, publishes what that release carries and moves `main` to it; a release that carries the plugins is also listed in [`marketplace/automagik.json`](marketplace/automagik.json). `follow-omni.yml` moves the desktop app to each newer Omni release and cuts a release with it.

| Branch | What |
|---|---|
| `dev` | Integration: pull requests land here; releases are cut from it |
| `main` | The latest release, moved by `release.yml` only |

</details>

### License

This repository is Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). [Genie](https://github.com/automagik-si/genie), [Omni](https://github.com/automagik-si/omni), [Arca](https://github.com/automagik-si/arca), [Arca OS](https://github.com/automagik-si/arca-os), [Alexandria](https://github.com/automagik-si/alexandria), and [Workit](https://github.com/automagik-si/workit) are Apache-2.0 in their own repositories. Automagik Cloud is not part of this license (invite-only early access; public contracts in [RFC 0024](docs/rfcs/0024-automagik-cloud.md) and [RFC 0032](docs/rfcs/0032-automagik-id.md)).

[Privacy](https://automagik.si/privacy/) · [Terms](https://automagik.si/terms/) · Part of [we unfold](https://weunfold.ai/)
