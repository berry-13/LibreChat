# Discord Channels: one final version in eight links

Status: design for review (phase 2). Nothing here is opened as a PR yet.

Phase 1 (25 PRs, GitHub stack 19226) and v2 Stage 1 (12 PRs, stack 19669) are replayed onto
current `dev` (`989cce3652`, which already carries #19224 and C1 #19715), Lia's review of
#19224 is applied once on the combined code, and the final tree is cut into eight links along
seams a reviewer recognises. Every file lands in exactly one link at its final state; only
wiring and index files grow link by link. The top link's tree is byte-identical to the
integration branch `wip/discord-unified-integration`, so nothing was lost or rewritten in the
split.

Authorship stays Marco Beretta (`81851188+berry-13@users.noreply.github.com`) on every commit.

| # | Branch (on `berry-13/LibreChat`) | Base | Files | Lines (+/-) | of which tests |
|---|---|---|---|---|---|
| 1 | `refactor/discord-unified-contracts` | `dev` | 32 | +1,205 / -38 | 444 |
| 2 | `feat/discord-unified-storage` | 1 | 36 | +6,571 / -13 | 3,037 |
| 3 | `feat/discord-unified-management` | 2 | 25 | +5,810 / -6 | 3,102 |
| 4 | `feat/discord-unified-ingress` | 3 | 27 | +3,460 / -25 | 1,512 |
| 5 | `feat/discord-unified-delivery` | 4 | 14 | +1,610 / -9 | 782 |
| 6 | `feat/discord-unified-linking` | 5 | 47 | +6,987 / -443 | 4,627 |
| 7 | `feat/discord-unified-settings-ui` | 6 | 31 | +2,626 / -14 | 1,319 |
| 8 | `feat/discord-unified-deployment` | 7 | 7 | +513 / 0 | 349 |

Three links are well above the 1,500-line guideline. Roughly half of each is the test suite
that is its acceptance evidence (storage specs on standalone and replica-set Mongo, the Discord
REST client contract, the end-to-end ingress spec); the reviewable code is 800 to 3,500 lines
per link. Splitting further would separate code from the tests that prove it.

---

## 1. Provider contracts and registration

**Scope.** Wire types and config only: provider-scoped channel identities (Slack identities can
no longer carry a Discord application or guild and the reverse), the `channels.discord` config
block with the operator policy, Discord management and link types, provider link contracts
(`ChannelLinkProvider`, summary and page shapes), data-provider endpoints, data services and
query keys, and the channel-level storage changes that scope consent and response storage by
provider (`channelIdentity`, `channelProvider`, `channelScope`, `responseScope`).

**Registration.** `packages/api/src/channels/registry.ts` defines the API-local Channels
capability (`ApiChannels`, with an optional typed `links` member) and
`ApiChannelRegistration`, which is C1's `ProviderDescriptor<Name, never, Channels>`. No second
registry: the shared descriptor in data-provider is unchanged.

**Folds.** #19225, #19228, the contract halves of #19242 #19246 #19251 #19252 #19344 and #19660.

**Not here on purpose.** The browser consent and personal-link unions in
`types/channelIdentity.ts` ship with link 6, together with the client that renders them, so
every link type-checks with the client it ships beside.

## 2. Storage and data model

**Scope.** `packages/data-schemas`: the Discord application registry with fenced publication,
guild installations, destination bindings, install flow and browser-session state, interaction
inbox and admissions, ordered effects, destination-scoped consent, identity proofs, the agent
binding directory, webhook pause and the `$currentDate` database clock; batched revision-guarded erasure; the
paginated link storage `identity.ts` reads (`page`, `tally`, `revokeAll`).

**What changed from v1/v2.** Phase 1 collection names stay and v2 fields are added in place
(owner decision). No transactions, no pipeline updates, no `$$NOW`: every write is a
single-document CAS, so standalone, replica set and DocumentDB behave the same
(`documentdb.spec.ts` pins the operators).

**Folds.** #19230 #19239 #19240 #19256 #19257 #19325 #19657 #19664, the storage halves of
#19246 #19251 #19252 #19344 #19660.

## 3. Applications, installations and bindings (management API)

**Scope.** The Discord REST client (application, bot and guild verification; a 429 is a typed
`rate_limited` failure, the bucket pacer is Stage 2), the HKDF key hierarchy (`v4:` values, `v3:` read with `CREDS_KEY_PREVIOUS`), the slash
command manifest and guild registration, the management service and its HTTP handlers (apps,
OAuth guild install bound to the browser session and OpenID, installations, bindings,
per-agent binding directory, command registration), per-principal management rate limits and
the provider metadata cache. CJS: `DiscordManagement.js`, `DiscordLimits.js`,
`routes/discord.js` (management routes only), mounted from `routes/channels.js`. RUM privacy
strips request and response bodies on the credential routes this link adds.

**Folds.** #19242 #19246 #19249 #19251 #19252 #19263 #19344 #19656 #19662 #19665.

## 4. Signed ingress and control

**Scope.** The gateway's raw signed relay (`packages/channel-gateway/src/discord`), the API
control handlers, the normalizer, the ingress runtime that admits into the inbox, the signed
component ids and the linking modal, decision telemetry and Prometheus metrics.

**Lia's review, #19258.** `DiscordControl.js` composes the API-local Discord registration
`{ name: 'discord', channels: { normalize } }` and passes its channels to
`createDiscordIngressRuntime`. `control.ts` checks the service token (and refuses the Slack
token), body size, timestamp skew, the application's public key, the Ed25519 signature and
the application id, answers `PING`, and only then strips the reply token and calls
`channels.normalize(payload, applicationId)`. The normalizer (`normalize.ts`) maps link,
status, ask (#19341), the code button and the PIN modal (#19671) to one `DiscordCommand`; it
never receives the reply token, credentials or an execution host. Control attaches the token
and hands the command to the existing inbox submission. The gateway's relay, ACK marker and
worker settlement are untouched, and #19655's metrics stay at the relay.

**Folds.** #19258 #19655, the ingress halves of #19331 #19341 #19666 #19671.

## 5. Commands, execution and delivery

**Scope.** The worker that drains the inbox, command authority, `/status` and `/link` replies,
`/ask` through the agent trigger service with throttled private or public delivery, memory
opt-out for Discord asks (`resume.js`, `routes/agents/index.js` call one helper), webhook
delivery with rate-limit telemetry. CJS adds `/control/work` and the execution runtime.

**Lia's review.** Discord runs as the linked sender: `createDiscordAskOwner` is renamed
`createDiscordAskSender`, and the trigger envelope's principal is the user the active consent
names, never an Automation owner.

**Folds.** #19331 #19341, the worker halves of #19655 #19656 #19671.

## 6. Account linking

**Scope.** Browser consent for a `/link` ticket, the OAuth identify proof (PKCE, session-bound,
`oauthUser.id === actorId`, token discarded), the mutual-proof PIN fallback, personal Discord
connections, the provider-grouped links API (`/links/summary`, `/links/:provider`, single and
bulk revoke), and the browser side: consent page, proof result page, Settings provider rows
and Manage dialog. The end-to-end ingress spec lands here because it walks ingress, worker and
linking together.

**Lia's review, #19661.** `ChannelLinkAdapter` and its Slack and Discord implementations stay.
`Channels.js` no longer keeps an adapter list: it passes the API's Channels registrations
(`slack` with its link adapter, and `DiscordControl.descriptor`, now with `links`) to
`createChannelLinkHandlers`, which derives both the recognized provider set and the adapters
from them. A registered provider without links answers 503 `unavailable` on its own routes and
never falls through to the legacy `DELETE /links/:linkId`; an unregistered segment still does.

**Folds.** #19337 #19339 #19661 #19663 #19666 #19667 #19671, the browser halves of #19225 #19660.

## 7. Discord Settings and agent builder UI

**Scope.** `Settings > Account > Discord`: applications, the guided server install with
OAuth2 Code Grant callout and recovery, installations and command registration; the agent
builder's Discord binding (inspect, bind, unbind, live directory); the install resume route and
result page; `Button` gains the `alert-action` variant the binding recovery action uses. English strings only; every control
is a `@librechat/client` primitive.

**Folds.** #19342 ("Manage Discord Applications and Servers in Settings") #19343 #19399, the UI
halves of #19249 #19344.

## 8. Deployment and docs

**Scope.** `docker-compose.discord.yml` and the build overlay, the Compose verification
(`e2e/discord/compose.mjs`, `control.mjs` exercising the real control handlers and Mongo),
`docs/discord-setup.md`, `.env.example` and `librechat.example.yaml`.

**Folds.** #19403, the docs parts of #19655 #19656.

---

## Lia's review, point by point

| Point | Where |
|---|---|
| Register through C1 `ProviderDescriptor.channels`, no second registry | `channels/registry.ts` (link 1) types the API-local capability on the shared descriptor; registrations are composed in `DiscordControl.js` and `Channels.js` |
| Keep #19224's provider types, Slack aliases, credential guard, storage fences | Already on `dev`; untouched |
| `slackDispatch.ts` keeps C1's bootstrap flag and the credential guard | Untouched by the stack; both on `dev` |
| #19258: descriptor composed in `DiscordControl.js`; verify before normalize | Link 4, see above; test `normalizes only verified payloads and never hands the normalizer the reply token` |
| Relay, ACK, settlement separate; no token, credentials or host in normalization | Link 4 |
| #19341 and #19671 extend the same mapping; #19655 metrics at the relay | `normalize.ts` maps ask, button and modal; telemetry unchanged |
| Discord runs as the linked sender | Link 5, `createDiscordAskSender` |
| #19661: drop the adapter list and the hard-coded provider set; derive from registrations | Link 6 |
| Recognized but unavailable providers never fall through to legacy DELETE | Link 6, `handlers.spec.ts` |
| Keep #19225 actor/consent checks, #19660 link contracts and storage, Slack wire format | Moved as is |
| Tests: signature denial, tenant/sender denial, duplicate delivery, uncertain ACK, legacy fallthrough | signature: `control.spec.ts` (4); tenant and sender: `ingress.spec.ts` "rejects the wrong account, tenant or stale binding" and the PIN red-team cases (6); duplicate and uncertain ACK: `inbox.spec.ts` "converges on one occurrence after concurrent delivery and a lost acknowledgement" (2) and the ingress replay cases (6); legacy fallthrough: `handlers.spec.ts` (6) |
| Extra link hooks only as an optional typed `links` member on the API-local capability | `ApiChannels.links` |

## Old PR to new link

| Old PR | Title | New link(s), main first |
|---|---|---|
| #19225 | Scope Channel Identities and Consent by Provider | 1 |
| #19228 | Operator Policy for Discord Channels | 1 |
| #19230 | Reserve Discord Applications With Fenced Publication | 2, 1 |
| #19239 | Fence Discord Guild Installation and Revocation | 2 |
| #19240 | Fence Discord Destination Bindings | 2 |
| #19242 | Verify Discord Application and Guild Identity | 3, 1 |
| #19246 | Bind Discord Installation State to Its Browser Session | 2, 1, 3 |
| #19249 | Complete Discord Guild Installation Through OpenID and OAuth | 3, 7 |
| #19251 | Manage Discord Guild Installations | 3, 2, 1 |
| #19252 | Manage Discord Channel Bindings | 3, 2, 1 |
| #19256 | Persist Discord Interaction Admissions | 2 |
| #19257 | Order Discord Interaction Effects and Recover Private Replies | 2 |
| #19258 | Accept Signed Discord Interactions | 4, 1, 3 |
| #19263 | Register Discord Guild Slash Commands | 3, 2 |
| #19325 | Store Destination-Scoped Discord Account Consent | 2 |
| #19331 | Execute Signed Discord Commands and Deliver Private Replies | 4, 5, 2 |
| #19337 | Accept Discord Account Linking in LibreChat | 6 |
| #19339 | Manage Personal Discord Connections in Account Settings | 6, 3 |
| #19341 | Answer Signed Discord Questions With Linked Agents | 5, 4, 2 |
| #19342 | Manage Discord Applications and Servers in Settings | 7, 1 |
| #19343 | Guide Discord Server Installation and Recovery | 7 |
| #19344 | List Live Discord Bindings for an Agent | 3, 1, 2 |
| #19399 | Inspect and Manage Discord Bindings in the Agent Builder | 7, 3 |
| #19403 | Signed Discord Deployment Overlay and Verification | 8 |
| #19655 | Record Discord Ingress, Worker and Delivery Decisions | 4, 5, 8 |
| #19656 | Seal Discord Secrets With HKDF-Derived Keys | 3, 2, 8 |
| #19657 | Batch Revision-Guarded Discord Erasure Deletes | 2 |
| #19660 | Provider Link Contracts and Paginated Link Storage | 1, 2 |
| #19661 | Serve Channel Account Links Grouped by Provider | 6 |
| #19662 | Limit Discord Management Requests and Cache Provider Metadata | 3 |
| #19663 | Group Channel Account Links by Provider in Settings | 6 |
| #19664 | Store Discord Identity Proofs and Fence Account Activation | 2 |
| #19665 | Identify a Discord Account Through an OAuth Code Exchange | 3 |
| #19666 | Prove the Discord Account Through OAuth Before Linking | 6, 4 |
| #19667 | Finish Discord Account Linking in the Browser | 6 |
| #19671 | Link Discord Accounts With a Mutual-Proof Code | 6, 4 |

#19224 is merged and is the base. Phase 3 closes the 36 PRs above as superseded by the link
that carries most of their code.

## Other branches checked

- No branch named like `feat-discord-integration-v2` exists on `berry-13/LibreChat` or upstream.
  #19342 ("Manage Discord Applications and Servers in Settings") is already part of phase 1 and
  is folded into link 7.
- `berry-13/discord-dev-integration` (upstream, PRs #18218 to #19204) is the pre-phase-1
  prototype that was never merged to `dev`. Its gateway sessions, threads, DMs, feedback and
  health pieces are v2 Stages 2 to 4 material and are not folded here.
- `wip/discord-link5`, `wip/discord-link18`, `wip/discord-link19` are handoff snapshots already
  carried by #19239, #19399 and #19403.
- The v1 stack was rebased on 2026-12-08 with three fixes the v2 stack predates (integer
  component ids on button clicks, two client test fixes); the replay keeps all three. The v1
  "Confirm account" button stays removed (v2 decision 11): a button click always reaches the
  component handler, and the integer-id test now asserts that.

## Unresolved, for the reviewers

1. Link 6 is the largest (about 2,400 lines of code, 4,600 of tests). Its backend and browser
   halves cannot be split without a temporary client shim, because the consent and
   personal-link unions change `ChannelIdentityClient`, which the existing client renders.
2. A live `/link` with the OAuth proof and with `modal_pin` has not run against Discord. It
   belongs in the watched acceptance on the unified build in phase 3.
3. Open v2 question 5 (link routes answer 503 without a server log line) is not addressed here.
