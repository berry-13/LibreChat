# Discord Channels: Lia's review and v2 Stage 1 on top of dev

Status: design for review (phase 2). Nothing is pushed except this file; no PR is opened.

Phase 1 is merged: the 25 links of stack 19226 landed on `dev` as squash commits
`954524179b` (#19225) to `50e629ee63` (#19403), after #19224 and C1 #19715. What is left is
v2 Stage 1 (stack 19669, 12 PRs, still based on the old phase 1 branches) and Lia's review of
#19224, which now becomes follow-up work on `dev`. This plan folds both into five stacked PRs.

Ground checked on 2026-12-09:

- `dev` at `50e629ee63` equals the phase 1 code the v2 stack was built on, plus two later
  fixes (#19341's generated attachments in `/ask` replies, a Discord application settings
  tweak) and one unrelated commit. Rebasing the 46 v2 commits, Lia's changes and one test fix
  onto `dev` applied with no conflict: 48 commits, 118 files, +11,597 / -1,278
  (local `wip/discord-v2-on-dev`, not pushed).
- On that state every touched workspace type-checks (`bun check`: data-provider, data-schemas,
  api, channel-gateway, client) and the related Jest suites pass: data-provider 906,
  data-schemas 150 (storage specs on standalone and replica-set Mongo), api 532, gateway 5,
  client 260, `api/` 33.
- Authorship stays Marco Beretta on every commit.

| # | Branch | Base | Carries | Size (lines, of which tests) |
|---|---|---|---|---|
| 1 | `refactor/discord-channels-descriptor` | `dev` | Lia's review of #19258, linked sender | about 450, 200 |
| 2 | `feat/discord-operations-hardening` | 1 | #19655, #19656, #19657, #19662 | about 3,240, 1,715 |
| 3 | `feat/channel-provider-links` | 2 | #19660, #19661 with Lia's #19661 point, #19663 | about 4,070, 2,105 |
| 4 | `feat/discord-verified-linking` | 3 | #19664, #19665, #19666, #19671 | about 4,480, 2,440 |
| 5 | `feat/discord-verified-linking-ui` | 4 | #19667 | about 830, 530 |

Sizes are the v2 PRs' own diffs; the folded versions differ by the Lia changes only.

---

## 1. Register Discord through the Channels descriptor

**Scope.** Lia's points on the code that is already on `dev`:

- `packages/api/src/channels/registry.ts`: the API-local Channels capability (`ApiChannels`,
  with an optional typed `links` member) and `ApiChannelRegistration`, which is C1's
  `ProviderDescriptor<Name, never, Channels>`. No second registry; the shared descriptor is
  unchanged.
- `api/server/services/DiscordControl.js` composes `{ name: 'discord', channels: { normalize } }`
  and passes its channels to `createDiscordIngressRuntime` (wiring only).
- `packages/api/src/channels/discord/control.ts` checks the service token (refusing the Slack
  token), body size, timestamp skew, the application's key, the Ed25519 signature and the
  application id, answers `PING`, and only then strips the reply token and calls
  `channels.normalize(payload, applicationId)`. `normalize.ts` maps `/link`, `/status` and
  `/ask` (#19341) to one `DiscordCommand`; it never receives the reply token, credentials or an
  execution host. Control attaches the token and hands the command to the existing inbox
  admission. The gateway's raw signed relay, ACK marker and worker settlement are untouched.
- `createDiscordAskOwner` becomes `createDiscordAskSender`: the trigger principal is the user
  the active consent names, so Discord runs as the linked sender, never an Automation owner.

**Tests.** `normalizes only verified payloads and never hands the normalizer the reply token`
(forged signature, Slack token, application mismatch never reach the normalizer); the existing
signature, tenant and sender denial, duplicate delivery and uncertain ACK specs stay green.

**Work.** The Lia commit was written on top of v2; this link back-ports it to the pre-v2
`control.ts` (no telemetry, no code button or modal yet). Links 2 and 4 then extend the same
normalizer instead of the old inline parse.

## 2. Harden Discord operations

**Scope.** #19655 decision logs and Prometheus metrics (kept at the relay and in control, as
Lia asked), #19656 HKDF-derived keys (`v4:` values, `v3:` read with `CREDS_KEY_PREVIOUS`),
#19657 batched revision-guarded erasure, #19662 per-principal management rate limits and the
provider metadata cache. One theme: operating the merged integration safely. #19655's control
changes are re-expressed on top of link 1 (the decision's command comes from the normalizer's
result).

## 3. Provider-grouped channel links

**Scope.** #19660 provider link contracts and paginated link storage, #19661 the grouped links
API, #19663 the Settings provider rows and Manage dialog, for Slack and Discord.

**Lia's review, #19661.** `ChannelLinkAdapter` and its Slack and Discord implementations stay.
`Channels.js` keeps no adapter list: it passes the API's Channels registrations (Slack with its
link adapter, `DiscordControl.descriptor` now with `links`) to `createChannelLinkHandlers`,
which derives the recognized providers and the adapters from them. A registered provider
without links answers 503 `unavailable` on its own routes and never falls through to the legacy
`DELETE /links/:linkId`; an unregistered segment still does (`handlers.spec.ts`).

## 4. Verified Discord account linking

**Scope.** #19664 identity proof storage and fenced activation, #19665 the OAuth code exchange
that identifies the Discord account, #19666 the proof itself (PKCE, session-bound state,
`oauthUser.id === actorId`, token discarded), #19671 the mutual-proof code for `modal_pin`
deployments. #19671's button and modal mapping is added to link 1's normalizer, so every
interaction still goes verify, normalize, admit. The old "Confirm account" button stays
removed (v2 decision 11); a button click always reaches the component handler, including
Discord's integer component ids (the 2026-12-08 phase 1 fix keeps its test, rewritten for the
component path).

## 5. Finish linking in the browser

**Scope.** #19667 consent page, proof redirect and result page. Separate from link 4 so the
backend proof can be reviewed on its own; it needs link 4's data-provider unions, which the
client already renders by then. Includes the test fix that mocks the startup config the link
page logo reads.

---

## Lia's review, point by point

| Point | Where |
|---|---|
| Register through C1 `ProviderDescriptor.channels`, no second registry | Link 1, `channels/registry.ts` |
| Keep #19224's provider types, Slack aliases, credential guard, storage fences | On `dev`, untouched |
| `slackDispatch.ts` keeps C1's bootstrap flag and the credential guard | On `dev`, untouched |
| #19258: descriptor composed in `DiscordControl.js`, verify before normalize | Link 1 |
| Relay, ACK, settlement separate; no token, credentials or host in normalization | Link 1 |
| #19341 and #19671 extend the same mapping; #19655 metrics at the relay | Links 1, 4, 2 |
| Discord runs as the linked sender | Link 1 |
| #19661: no adapter list in `Channels.js`, no hard-coded provider set; derive from registrations | Link 3 |
| Recognized but unavailable providers never fall through to legacy DELETE | Link 3 |
| Keep #19225 actor/consent checks, #19660 link contracts and storage, Slack wire format | Unchanged |
| Optional typed `links` member on the API-local capability only | Link 1 defines it, link 3 uses it |

## Old PR to new link

| PR | New link | PR | New link |
|---|---|---|---|
| #19655 | 2 | #19662 | 2 |
| #19656 | 2 | #19663 | 3 |
| #19657 | 2 | #19664 | 4 |
| #19660 | 3 | #19665 | 4 |
| #19661 | 3 | #19666 | 4 |
| #19667 | 5 | #19671 | 4 |

The 25 phase 1 PRs are merged and need nothing. Phase 3 closes the 12 v2 PRs as superseded.

## Other branches checked

- No branch named like `feat-discord-integration-v2` exists on the fork or upstream; #19342 is
  merged with phase 1.
- `berry-13/discord-dev-integration` (PRs #18218 to #19204) is the pre-phase-1 prototype; its
  gateway sessions, threads, DMs and feedback are Stages 2 to 4 material.
- `wip/discord-link5`, `-link18`, `-link19` are handoff snapshots of merged phase 1 work.

## Unresolved

1. Link 1 needs a back-port of the Lia commit to pre-v2 `control.ts`, and links 2 and 4 a
   rewrite of their control changes onto the normalizer. Not started until the owner approves
   this shape.
2. `reviewctl precheck` (release 21ff39e) needs an open PR. Until phase 3, each link is
   validated with `node scripts/static-checks.mts --against <parent> --full` and
   `jest --findRelatedTests`.
3. A live `/link` with the OAuth proof and with `modal_pin` has not run against Discord.
4. v2 open question 5 (link routes answer 503 with no server log line) is not addressed.
