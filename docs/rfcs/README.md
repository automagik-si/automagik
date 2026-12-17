# Automagik RFCs

An RFC here is a short design for one open decision surface: something that needs a decision
before code, sets a public contract, or adds a trust boundary. Work that is already scoped as an
issue ships as a plain fix and needs no RFC.

**[Pocket retirement](../pocket-retirement.md)** supersedes the Android app, Link,
phone bridge and APK delivery sections below. Their original decisions remain for reference.
Desktop live chat and the shared meter remain supported.

## Status values

| Status | Meaning |
|---|---|
| Proposed | Written and waiting for the owner's approval. Each open question carries a recommended answer; nothing is scheduled. |
| Queued | Written, not yet in delivery. Its open questions wait for the owner. |
| Accepted | Scheduled by the owner, with no delivery merged yet. Its deliveries are filed in milestone order. |
| In delivery | Accepted, with some deliveries merged and the rest still open. A question left open is answered before the delivery it blocks. |
| Delivered | Every delivery merged. The RFC is kept as the record of the design. |
| Proposal-only | A proposal to another project; nothing ships in this repository. |
| Parked | Not scheduled. It keeps its number and can be picked up again. |
| Superseded | Replaced by a later RFC or owner decision, named in its Status. Kept as the record. |

## Process

1. An RFC lands as docs only. Every commit in the PR is typed `docs(rfcs): ...`, so the merge
   cuts no release (see [0001](0001-roadmap-and-milestones.md)).
2. The owner schedules it and answers the questions that block it. The RFC moves to Accepted,
   and to In delivery when its first delivery merges.
3. Each delivery becomes one issue under an outcome-named milestone, and one PR that closes it.
   A delivery is small, complete for users at merge (or hidden behind a setting), and on one
   release lane: plugin-only (3.N.P) or desktop (3.N). A PR never mixes the two.
4. When the last delivery merges, the RFC moves to Delivered.

Security gaps are named by title only until their fix merges. Details go to a private advisory.

## Index

| # | Title | Status | Milestone |
|---|---|---|---|
| [0001](0001-roadmap-and-milestones.md) | Roadmap and milestones | In delivery (delivery 3 only: `docs/` never ships; deliveries 1 and 2 not done) | n/a (process) |
| [0002](0002-browser-group-1-completion.md) | Browser Group 1 completion | In delivery (delivery 1 (3a): #1190; delivery 3 (3c): #1855; delivery 2 (3b) split 2026-11-20 by the owner's delegate: 2a, browser navigation and request policy on launched Chrome, and 2b, the remaining hosts and cases, open; delivery 4 (3d) open) | 1. Safe browser and everyday fixes |
| [0003](0003-model-routes-and-acp.md) | Model routes and ACP | In delivery (deliveries 1-4, 6 and 7: #187, #189, #537, #557, #558, #559, #563, #569, #585, #594; 5 open; amended 2026-11-06: DSH's tool set on ACP routes and live switching; 2026-11-08: required desktop CLIs, replay independent of the bridge; 2026-11-09: Bots switching onto and off agents, sign-in from the Bot's chat, one sign-in per subscription and a menu of what is set up; research: [ACP tools spike](../research/acp-dsh-tools-spike.md), [council note](../research/dsh-022-council.md); 2026-11-10: delivery 7's replay at a harness change to be replaced by [0030](0030-code-mode-in-the-app.md)'s handoff note; 2026-11-19 (#969 8b: the bridge credential survives a bridge process exit); amended 2026-11-23 (#2061): switching agents carries the conversation) · Amended by [RFC 0050](0050-teams-positions-roles.md) | 2 (route descriptor), 3. Other agents in the same chat |
| [0004](0004-composer-chat-kinds.md) | Composer and chat kinds | Accepted (unverified: no delivery PR found; only #187, the picker's prerequisite, merged) | 2. One message box |
| [0005](0005-workspace-and-genie-projects.md) | Workspace and Genie projects | Queued (no delivery PR found) | 4. Projects in one place (Publish not scheduled) |
| [0006](0006-herdr-terminal-mode.md) | Herdr terminal mode | Superseded (D27: herdr-app as the code window, RFC 0013; its Workers section, a herdr subagents provider for DSH, is replaced by [0028](0028-code-workers.md), Accepted 2026-11-19) | not scheduled |
| [0007](0007-desktop-speed.md) | Desktop speed | In delivery (delivery 2: #184; delivery 4 in part: #179; slice 3 measured with no gain, not built; slices 1, 5 and 6 not found) | 1 (marks, stable port), 5. The app opens fast |
| [0008](0008-platform-and-web-instances.md) | Platform and web instances | Queued (amended 2026-11-09 by [0024](0024-automagik-cloud.md), #866: web sign-in, the desktop client, questions 2, 6, 7 and the threat model) | not scheduled |
| [0009](0009-personal-customization.md) | Personal customization | Queued (no delivery PR found) | after 2 (proposed: Make it yours) |
| [0010](0010-desktop-sandbox.md) | Desktop sandbox and supervision | Queued (answers: D19; question 2 open; only the RFC: #188) | not scheduled |
| [0011](0011-monorepo-parts-and-releases.md) | Monorepo parts and releases | Accepted (process in use; delivery unverified: open work #207 and #215; #250 Play flavor deferred to Pocket; #190, #203 and #210 merged 2026-11-03; the owner OKd one version and the jump; amendment accepted 2026-11-16 by the owner: the member runner's carrier, inside am under am's key) | n/a (process) |
| [0012](0012-am-cli-and-parts.md) | am, one CLI and parts | In delivery (deliveries 1-2: #254, #258, #263; 3-10 not found; answers: D35; #206 amendment approved 2026-11-20: delivery 9a in delivery; #1007 amendment approved 2026-11-21: Pocket Link's part, see 0046) | none (ships outside the five milestones) |
| [0013](0013-work-code-switch.md) | The work and code switch | In delivery (deliveries 1-6: #211, #237, #238, #259, #265, #272; 7 (one install) and 8 (shared Bots) open; D27 replaced 2026-11-10 by [0030](0030-code-mode-in-the-app.md), accepted 2026-11-19) | none (ships outside the five milestones) |
| [0014](0014-shared-bot-registry.md) | Shared Bot registry | In delivery (delivery 1: #260; universal-Bot amendment: #666, #670, #674, #684; 2-9 unconfirmed) · Amended by [RFC 0050](0050-teams-positions-roles.md) | none (ships outside the five milestones) |
| [0015](0015-live-chat-projection.md) | Live chat projection | In delivery (deliveries 1-5: #267, #273, #280, #282, #286, #574; later work: #523, #655, #670, #675, #680; 6-8 unconfirmed; amended 2026-11-07: writes on DSH chats, global Bots included; amended 2026-11-19 by [0036](0036-bot-management-from-pocket.md): Bot management from Pocket; amended 2026-11-20 by [0033](0033-attachments-from-pocket.md): images on DSH chats; amended 2026-11-20 by [0040](0040-group-chats-in-pocket.md): group chats in Pocket) | none (ships outside the five milestones) |
| [0016](0016-windows-wslc.md) | Windows on a Linux sandbox (WSL containers) | In delivery (delivery 2: #349; the Windows build turned off by #284; 3-6 open; accepted 2026-11-04, by the owner; answers: D38, D39, Q1-Q9) | not scheduled |
| [0017](0017-usagemeter-crate.md) | usagemeter in the monorepo | In delivery (deliveries 1, 2, 4, 5 and 6: #751, #783, #822, #834, #836, #838; deliveries 3, 7, 8 and 9 open; answers: Q1-Q6 and Q8, 2026-11-08; question 7 open) | none (ships outside the five milestones) |
| [0018](0018-meter-query-contract.md) | The meter query contract | In delivery (M0-M1: #764, #806, #814; M2, M4 and M5 not merged; M3's evidence table landed with RFC 0021's #875) | none (ships outside the five milestones) |
| [0019](0019-gitlab-mirror.md) | The GitLab mirror | Queued (answers: 1-11, 2026-11-09; GitLab canonical, the switch gated on G1-G8; only the RFC: #791; deliveries 0-1 unverified) | none (ships outside the five milestones) |
| [0020](0020-unfold-plugins-leave.md) | Unfold plugins leave Automagik | Delivered (2026-11-09: #790; hand-over #780, commit d0453789; Unfold's prerelease unfold-dsh-v3.108.7, weunfold/unfold#3; removal #854, commit 14b8fc50; answers: Q1-Q5, 2026-11-09; no question open) | none (ships outside the five milestones) |
| [0021](0021-meter-attribution.md) | Meter attribution | In delivery (deliveries 1-6: #817, #825, #827, #835, #875; #849 closed, carried by #875; delivery 7 (reaching machines) met on one machine, accepted by the owner 2026-11-12, #1115; delivery 8 open pending the owner-approved `repair --apply` on the affected store and one clean week afterward; Q1-Q6 answered by Chat 2026-11-09, Decided 5 and 6 reopened by the owner 2026-11-10; amended by [0026](0026-bot-tag-coverage.md): Decided 5 and 6) | none (ships outside the five milestones) |
| [0022](0022-desktop-chat-view.md) | The desktop chat is a view of the main bot | In delivery (answers: Q1-Q8, 2026-11-09; Q2 by the owner, the rest by Chat, Q6 re-decided and Decided 9 (H before phase 1) after review; only the RFC: #847; amended by RFC 0028 (Accepted 2026-11-19): Code workers on a host-side grant beside delivery H, the rejection kept; revised 2026-11-10: Team and Code, the left bar, humanized bots, before #631, the owner's instance; the revision approved by the owner's delegate 2026-11-19, Q9-Q17 answered with its recommendations; merged: 1L's rendered face #1393; amends 0024 (f); wording amended 2026-11-21 (RFC 0030 Q9: Code mode means the Code side; one pane's xterm face is the terminal face), no design change) | none (ships outside the five milestones) |
| [0023](0023-dsh-upstream-agent-context-and-chat-rows.md) | DSH upstream: agent context, a chat tail slot, a draft hook and a session terminal field | Proposal-only (a proposal to DSH; nothing ships here) | none (a proposal to DSH; nothing ships here) |
| [0024](0024-automagik-cloud.md) | Automagik Cloud: two identity models, workspaces and the rail | Accepted (2026-11-10, by the owner; council 2026-11-09: proceed with conditions, folded in; owner's answers: identity and billing, 2026-11-09; isolation, identity stand-up, hosting, the goal and Q18, 2026-11-10; Chat: Decided 19-25, 2026-11-09; amended by [0025](0025-cloud-economics.md): Q8, D14, (g); (f)'s machine-link rule: amendment proposed by [0022](0022-desktop-chat-view.md)'s (l), Q17, 2026-11-10; Invitations by project accepted by the owner, 2026-11-12, Decided 27; amendment for #1426 (instance id, account evidence and reservations) approved by the owner's delegate on 2026-11-20, its questions 1-5 answered with its recommendations) · Amended by [RFC 0050](0050-teams-positions-roles.md) | none (ships outside the five milestones) |
| [0025](0025-cloud-economics.md) | Automagik Cloud economics: billing, managed tokens and agentic payments | Accepted (2026-11-10, by the owner; council 2026-11-09: revise, conditions folded in; owner's decisions 2026-11-09; Chat: legal review scope, 2026-11-09; amends RFC 0024) | none (ships outside the five milestones) |
| [0026](0026-bot-tag-coverage.md) | Bot-tag coverage | In delivery (2026-11-19, approved by the owner's delegate: C1-C4 and G1-G4 stand, C4's target stays the owner's; deliveries 1-3, 4b, 5 and 6 merged before it: #914, #945, #949, #1018, #990, #1060; #897 closed; 4a is DSH's; amends RFC 0021: Decided 5 and 6) | none (ships outside the five milestones) |
| [0027](0027-automagik-site-and-readme.md) | README, launch film and automagik.si | Accepted (2026-11-10, by the owner: the story, the site base and the 2026-11-16 deadline; Q1-Q4 answered 2026-11-10, Q5 open; D1-D4 and D3b open; M1/M2 folded) | none (ships outside the five milestones) |
| [0028](0028-code-workers.md) | Code workers: a DSH Bot delegates to agents in Herdr | Accepted (2026-11-19, approved by the owner's delegate: Q1-Q4 answered with the RFC's recommendations; owner's direction 2026-11-10: keep RFC 0022's view, and let any DSH Bot delegate under a scoped grant; replaces 0006's Workers section; amends 0022; amended 2026-11-19 (approved by the owner's delegate): the durable wake log, `wake.jsonl` in the team's home, defined as delivery 0b (0 and 0b in either order); 0b merged #1827; amended 2026-11-20 (approved by the owner's delegate): reports are not batched on DSH rc.2, one message each in order, batching waits for a DSH admission operation; amended 2026-11-21: the `lead` worker kind, writing in RFC 0030's Q8 answer; Q5 (one lead per Bot) and Q6 (held sends) answered with their recommendations, approved by the owner's delegate 2026-11-21; delivery 1 waits for delivery 0, the herdr-core grant; wording amended 2026-11-21 (RFC 0030 Q9: Code mode means the Code side; one pane's xterm face is the terminal face), no design change; scoped thread-report note proposed by [RFC 0051](0051-threads-and-the-orchestrator.md), #2335, pending owner approval) | none (ships outside the five milestones) |
| [0029](0029-pr-reviewer-bot.md) | The PR Reviewer bot | In delivery (delivery 2 merged: ci.yml's merge_group trigger and the CI result job; delivery 3 in part: the merge rules as code (.github/pr-reviewer.json, scripts/pr-reviewer/rules.ts), the bot itself waits on delivery 1's App; delivery 1 waits on the owner registering the App and the release environment; the rest of 3 and 4-6 open; amendment of 2026-11-20 approved by the owner's delegate (#991): D3a, D3b, D4a and D5a move without the App; D5a merged, the dev ruleset as a disabled template, #1937; D4a merged, the watch's decisions offline; D3a merged in full, the offline review engine; the rest waits on the App, the dry-run token or the ruleset; approved by the owner's delegate on 2026-11-19; answers: Q1-Q8, 2026-11-10, by the owner, #1010: one GitHub App, Automagik Genie, reviews and makes the release pushes; the owner can bypass; the Tester is renamed the Dogfooder; Q9, 2026-11-19, by the owner's delegate: proof images on a rolling review-proof prerelease, the RFC's recommendation; Q10-Q12, 2026-11-20, by the owner's delegate, option (a) each: a separate proof repository, a 30-day public-read dry-run token, the ruleset as a disabled template; no question open) | none (ships outside the five milestones) |
| [0030](0030-code-mode-in-the-app.md) | Code mode inside the Automagik app | In delivery (accepted by the owner's delegate 2026-11-19, #1007: the app draws the coding team and its herdr-core terminals, the pack's mods become DSH plugins; Q1-Q14 answered with the RFC's recommendations; delivery 0 met 2026-11-19 (0022's revision approved); 2026-11-20 amendment approved by the owner's delegate the same day: the inventory of what has merged, the order of what is left, outside dependencies, Q15-Q23 answered with its recommendations; Q18 narrowed 2026-11-21 by the owner's delegate: the Code side in a gated browser needs member admission on and RFC 0038 delivery 3; replaces 0013's D27; amends 0003's live switching at a harness change; amended 2026-11-23 (#2061): switching agents carries the conversation) | none (ships outside the five milestones) |
| [0031](0031-auto-permission-level.md) | Auto, a permission level where a model decides each step | In delivery (accepted by the owner's delegate 2026-11-19, #1092; questions 1-6 answered with the RFC's recommendations; merged: delivery 1 #1085, delivery 2 #1106, the amendment #1264, every route #1110; owed: question 5's Claude Code capture and the amendment's Codex dependency; the 2026-11-19 amendment (#870, Auto under the Workspace profile) approved by the owner's delegate 2026-11-20, A1-A2 answered with its recommendations, owes deliveries 3 and 4; amends RFC 0003 with its delivery 2) | none (ships outside the five milestones) |
| [0032](0032-automagik-id.md) | Automagik ID | In delivery (delivery 1 merged: #1094, #1118, #1377; deliveries 2-5 open; questions (a)-(d) decided and (e)-(g) open; replaces RFC 0024's identity-provider sections) · Amended by [RFC 0056](0056-id-workload-identity-wag-idjag-wif.md) | none (independent Worker deployment) |
| [0033](0033-attachments-from-pocket.md) | Attachments from Pocket | Accepted (2026-11-19, approved by the owner's delegate: amends RFC 0015's chat route with attachments; delivery 0: the 0015 amendment; delivery 4a: the documents contract in RFC 0015) | none (ships outside the five milestones) |
| [0034](0034-vault-plugin-bitwarden-first.md) | Vault plugin, Bitwarden first | Accepted (2026-11-19, approved by the owner's delegate: Q1-Q12 answered as decided, Q6 by the delegated #1668 contract; delivery 0, the RFC: #1655; no delivery merged; Q10 amended 2026-12-06 by the owner: Bitwarden Secrets Manager on Cloud, set up and its token changed only by the team owner's session, audited) | none (ships outside the five milestones) |
| [0036](0036-bot-management-from-pocket.md) | Bot management from Pocket | Accepted (2026-11-19, approved by the owner's delegate: Q1 by the approval, Q2-Q6 the most conservative option, D1-D6; amends RFC 0015; no delivery merged) · Amended by [RFC 0050](0050-teams-positions-roles.md) | none (ships outside the five milestones) |
| [0037](0037-roles-not-types.md) | One Bot; roles make the difference | Accepted (2026-11-19, approved by the owner's delegate: one Bot, roles make the difference; P1-P6 in order; Q1-Q10 answered with the RFC's recommendations; the role is the marketplace unit, Genie is the only crew kind it converts, and community roles wait for P5; no delivery merged) · Amended by [RFC 0050](0050-teams-positions-roles.md) | none (ships outside the five milestones) |
| [0038](0038-cloud-multiuser-caller-principal.md) | Cloud multiuser safeguard: the caller principal, and no Bot can forge it | In delivery (approved by the owner's delegate on 2026-11-20, #1372: Q1 answered as amended, the gate reroutes a member's or guest's `/api` and app index to the adapter's private carrier because DSH holds `/api` and its connection hook runs after the cookie admission; Q2-Q8 with the RFC's recommendations; amended 2026-11-20, delivery 5 specified (#1373: the role table, a per-caller stream carrier, one `automagik` policy owned by multiuser-dsh, the Bot UI's caller routes, a `people` field on the Bot record), approved by the owner's delegate the same day, Q1-Q4 with its recommendations; narrowed the same day by the owner's delegate (member and guest prompting moves to delivery 5e, native reads are conditional future work); merged: delivery 1 (#1892), delivery 5b (`b86e0234e`), 5c (#1923) and 5d (#1940); 5e-1 adds gate and adapter contracts, 5e-2' follows for owner authorship, and member and guest prompting waits for DSH (RFC 0045); deliveries 2–4 and 6 open; amended 2026-11-21: the gated owner's proof for the Code side, approved per RFC 0030 Q18 (owner's delegate, 2026-11-20; narrowed 2026-11-21: member admission on and delivery 3's readiness, Cloud mode off), delivery 7 open) · Amended by [RFC 0050](0050-teams-positions-roles.md) | none (ships outside the five milestones) |
| [0039](0039-person-scoped-approval-grants.md) | Scoped approval grants the person makes | In delivery (accepted 2026-11-20 by the owner's delegate, #1718: #136's questions 1, 2, 3 and 5 and the dsh bridge's `allow_always` fallback answered with the RFC's recommendations; builds on [0031](0031-auto-permission-level.md) and #1740; merged: delivery 2 (#1815), delivery 3's task end (#1859) and group Sessions (#1894); 2026-11-20 amendment: part moves and a Bot's deletion keep DSH's cancellation without the withdrawn line; 2026-11-21 amendment: delivery 4 grants no shell step while a persistent shell is registered, so none on the desktop profile today; open question 6: a persistent shell) | none (ships outside the five milestones) |
| [0040](0040-group-chats-in-pocket.md) | Group chats in Pocket | Accepted, in delivery (2026-11-20, approved by the owner's delegate, #1180: Q1-Q7 answered with the RFC's recommendations; list, read, send text, stop and answer members' approvals in the team's group chats from a paired phone; amends [0015](0015-live-chat-projection.md); deliveries 1-3 under way, none merged) · Amended by [RFC 0050](0050-teams-positions-roles.md) | none (ships outside the five milestones) |
| [0041](0041-web-self-update.md) | Web self-update in the app | Accepted (owner decisions 2026-11-18: Q2, Q6 "Para tudo na hora" and "automagik reinicia os bots parados ao reinicio", Q7; Q1, Q3, Q4, Q5 decided by the chief of staff; mock approved and repaired in #1546, landed with this RFC by its takeover (deliveries 1 and 2); layout follow-up #1719; renumbered on 2026-11-20 from 0035 (#1546) to 0041; technical amendment 2026-11-20: Q5 re-decided (the supervisor is the parent of DSH), the version store, the update set and the verifier's shipping; deliveries 3-8 open) | none (ships outside the five milestones) |
| [0042](0042-antigravity-blocked-prompts.md) | Antigravity's blocked prompts | Accepted, in delivery (2026-11-20, approved by the owner's delegate, #917: Q1-Q5 answered with the RFC's recommendations; the sidebar draws an Antigravity pane stopped at its folder-trust or file-access prompt as Needs you from a screen match of the captured prompt shapes, and the hc guard refuses a send into it; delivery 0, the capture, waits for the laptop; none merged) | none (ships outside the five milestones) |
| [0043](0043-accounts-across-linked-machines.md) | Accounts across linked machines | In delivery (2026-11-20, approved by the owner's delegate, #424 and #438: Q1-Q11 answered with the RFC's recommendations; a plan per tool for the Accounts panel, one account everywhere, a per-machine pin or an even spread, each machine read back and retried; Claude never copied (#453); 0a found no qualified transport, so the linked grant trial and 3a (Codex copying) are blocked and left to the owner, Codex staying on this computer only; deliveries 1 (#1901) and 2 (#1914) merged; amendment (RFC 0030 Q19, Q23) approved by the owner's delegate on 2026-11-21: Q12-Q17 answered with its recommendations, this computer's Codex writer and the plan without the pack as deliveries 4 and 5; on 2026-11-21 the owner's delegate withdrew the trial and 3a, Codex staying on this computer only, which closes #424 and #438) | none (ships outside the five milestones) |
| [0044](0044-sandboxed-bots-core-scope.md) | Sandboxed Bots: the rest of the hc boundary, and what herdr-core must add | Accepted (2026-11-20, approved by the owner's delegate, #628 and #631: Q1-Q5, Q7 and Q8 answered with the RFC's recommendations; Q6: R1-R6 posted as one comment on herdr-core#171, in English, no PR offered; the proxy re-verified against the served core and `force` refused (delivery 1, approved ahead), exact-bytes approval, the chosen mask residuals, one owner-named canary, then team-scoped `keys` and linked machines after upstream; `attach` refused; macOS feasibility after the canary; none merged) · Amended by [RFC 0050](0050-teams-positions-roles.md) | none (ships outside the five milestones) |
| [0045](0045-dsh-upstream-authored-input-and-caller-turns.md) | DSH upstream: authored input, a caller-scoped turn and a drain | Proposal-only (a proposal to DSH; nothing ships here; from RFC 0038 delivery 5e, #1928, and RFC 0030 delivery 4, #1007) | none (a proposal to DSH; nothing ships here) |
| [0046](0046-pocket-link-without-herdr-app.md) | Pocket Link without herdr-app: Pocket's own part, installed and paired by `am` | Accepted (Pocket's; 2026-11-21, by the owner's delegate: the direction, RFC 0030 Decisions (2026-11-21), 4, and its six questions, each the recommended option; amends 0012; none merged; #1007) | none (ships outside the five milestones) |
| [0047](0047-connector-caller-scope.md) | Connectors follow their caller: a saved key's Bot scope and the per-Bot switch in every Session | Accepted (2026-11-21, by the owner's delegate, #1322: Q1-Q7 decided, each the recommended option; one owner resolver for every Session kind, admission at each connector call and transport start from current saved state, connector-owned keys by instance; none merged) | none (ships outside the five milestones) |
| [0048](0048-the-solver.md) | The Solver | Superseded (2026-11-28, effective when [RFC 0050](0050-teams-positions-roles.md) merges. Solver Bots migrate to Orchestrator.) | none (ships outside the five milestones) |
| [0049](0049-skills-for-bots.md) | Skills for Bots | Accepted (2026-11-24: the owner's decisions and the lead's rulings in #2074; no delivery merged) | none (ships outside the five milestones) |
| [0050](0050-teams-positions-roles.md) | Teams, positions and roles | Accepted (2026-11-28, by the owner's delegate, effective on merge; additive `coordination.sqlite` trial-snapshot note proposed by [RFC 0051](0051-threads-and-the-orchestrator.md), #2335, pending owner approval) | none (ships outside the five milestones) |
| [0051](0051-threads-and-the-orchestrator.md) | Threads and the Orchestrator | Proposed (2026-12-05 redesign of Accepted 2026-11-28 RFC 0051, pending owner approval, #2335; prior 2026-11-28 baseline accepted under the owner's delegated authority, see Answers) | none (ships outside the five milestones) |
| [0052](0052-calls-and-voice-engines.md) | Calls and voice engines (Voice role and call engine) | Accepted (`call-handoff` `coordination.sqlite` + `depth = 0` note proposed by [RFC 0051](0051-threads-and-the-orchestrator.md), #2335, pending owner approval) | none |
| [0053](0053-decisions.md) | Decisions | In delivery (accepted 2026-11-28 by the owner's delegate, #2177; delivery 1 merged in #2187; amended 2026-11-28 in #2188 for admission results and judgment reads, effective on merge) | none |
| [0054](0054-pluggable-memory-provider-seam.md) | Pluggable memory provider seam | Proposed | none (ships outside the five milestones) |
| [0055](0055-ae2-facts-and-task-leases.md) | ae/2 facts and am task claim leases | Proposed (#2543; judged before any implementation issue is opened) | none (ships outside the five milestones) |
| [0056](0056-id-workload-identity-wag-idjag-wif.md) | Workload identity, OAuth WAG, ID-JAG & RS256 Cloud WIF | Accepted | none |
| [0057](0057-id-microsoft-entra-sign-in.md) | Microsoft Entra ID sign-in on Automagik ID | Proposed | none (independent Worker deployment) |
| [0058](0058-id-github-sign-in.md) | GitHub sign-in on Automagik ID | Proposed | none (independent Worker deployment) |
| [0059](0059-enterprise-domain-tenant-routing.md) | Scalable domain-based enterprise tenant routing | Proposed | none (ships outside the five milestones) |

Milestones, in the owner's order:

1. Safe browser and everyday fixes
2. One message box
3. Other agents in the same chat
4. Projects in one place
5. The app opens fast

Personal customization (0009) is scheduled after milestone 2; it stays Queued until then. Every
other RFC follows the state in its row above, and an open question is answered before the
delivery it blocks.
Milestones and one issue per delivery are created after the PR that lands these RFCs merges.

### Fixes without an RFC

These ship as plain issue fixes in milestone 1, "Safe browser and everyday fixes".

| Issue | Fix |
|---|---|
| #120 | Task workers start at the Bot's level (see below). |
| #88, #91 | The composer's two-row layout and the queue dock overlap. 0004 builds on it. |
| #153 | The model dock crash. It ships before 0004's picker slice. |
| #141 | Drafts lost when the localhost origin changes. 0007's stable port (#184) keeps the origin when the port is free; the issue stays open for a composer store that does not depend on the origin. |

**Task workers start at the Bot's level (#120).** Today a task session starts at a fixed level,
not at its Bot's. The fix starts a worker or a wish at `min(requested level, Bot's level)`. A
caller can lower the level but never raise it. A worker never starts at Full access unless the
owner chose Full access for that Bot. When a level that never asks rejects an approval on its
own, the owner sees a notice; it is not dropped silently. If the Genie plugin passes its own
level when it starts a task, the matching change in the Genie repository is tracked by a linking
issue (see 0001).

## Template

Copy this into `NNNN-short-name.md`. Keep it to about 60-150 lines.

```markdown
# RFC NNNN: Title

| Field | Value |
|---|---|
| Status | Queued |
| Milestone | outcome name |
| Lanes | plugin (3.N.P), desktop (3.N) |
| Created | YYYY-MM-DD |

## Summary
Two to four sentences: what changes for users, and what it decides.

## Motivation
The problem, who has it, and the issues it links.

## Design
What is built. Plain sentences, no code dumps.

## Contracts introduced
Every public id, route, path and storage key this RFC creates or changes.
For each one, the compatibility rule for existing installs.

## Threat model
Required when the RFC adds a trust boundary. Who can reach it, what it can do,
how it is authenticated, and how to undo it.

## Deliveries
Numbered slices. Each one says:
- release lane: plugin-only (3.N.P) or desktop (3.N);
- acceptance check: the one test or observation that proves it;
- rollback: what reverting the release does, and what it cannot undo.

## Open questions
Each question with a recommended answer.

## Links
Issues, PRs and other RFCs.
```
