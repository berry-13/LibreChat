# LibreChat Discord integration, phase 1

A reference for how the Discord phase 1 integration works and how it is built, written from the code at the top of GitHub stack 19226: commit [`49a907136f`][top], the head of [#19403][pr19403]. Design intent comes from the stack plan and handoffs. Every behaviour described here was read from the code at that commit, except where a section says it describes a different commit.

> **Read this first.** The stack top does not contain the latest commits of three lower PRs. [#19252][pr19252] (head `729cd59b13`), [#19325][pr19325] (head `2c534620f8`) and [#19339][pr19339] (head `0499fe33c5`) were fixed after the upper links were restacked, and their final commits are not ancestors of `49a907136f`. The differences are listed in [Known gaps](#9-known-gaps-and-follow-ups). Everything else in this document describes `49a907136f`.

## Table of contents

1. [Overview](#1-overview)
2. [Architecture](#2-architecture)
3. [Data model](#3-data-model)
4. [Security](#4-security)
5. [Configuration and deployment](#5-configuration-and-deployment)
6. [Slash commands and replies](#6-slash-commands-and-replies)
7. [User interface and states](#7-user-interface-and-states)
8. [Testing and acceptance](#8-testing-and-acceptance)
9. [Known gaps and follow-ups](#9-known-gaps-and-follow-ups)
10. [Appendix: PR map and source index](#10-appendix-pr-map-and-source-index)

---

## 1. Overview

### What it does

Phase 1 lets a LibreChat deployment answer Discord slash commands with LibreChat agents, using Discord's signed HTTP interactions only. There is no Discord Gateway (websocket) connection, no message or mention ingestion, no DMs and no in-Discord tool approvals.

| Audience | What they get |
|---|---|
| Discord users in a bound channel | `/link` connects their Discord identity in that one channel to their LibreChat account, with a browser step and a private Discord confirmation. `/status` reports whether they are linked. `/ask prompt:<text> [public:true]` runs the channel's agent as the linked LibreChat user and returns the answer privately (default) or publicly. |
| LibreChat users | A browser consent page at `/channels/link#discord.<ticket>`. Each `/ask` creates a new LibreChat conversation owned by them, titled `Discord: <first words>`. Their Discord links appear in **Settings > Account > Your channel account links**, where they can disconnect them. |
| LibreChat administrators (installation managers) | **Settings > Account > Discord applications**: register a Discord application (ID, bot token, client secret), rotate credentials, register slash commands, install the bot into a Discord server through OAuth, list and disconnect servers. In the agent builder (**Channels > Discord**): bind a Discord text channel to an agent, list and remove bindings. |
| Operators | An `endpoints.agents.channels.discord` block in `librechat.yaml`, a dedicated `DISCORD_SERVICE_TOKEN`, a Compose overlay that runs the channel gateway in Discord signed mode, and an operator guide ([`docs/discord-setup.md`][s-docs]). |

Who counts as an "installation manager": an active user in the same tenant who holds both the `ACCESS_ADMIN` and `MANAGE_AGENTS` system capabilities ([`createSlackWorkspaceAdminGuard`][s-workspaceRuntime], reused by [`runtime.ts`][s-runtime]). Binding a channel additionally needs `SHARE` on the agent ([`runtime.ts`][s-runtime] `canShare`). A linked Discord user needs `VIEW` on the bound agent ([`execution.ts`][s-execution] `createDiscordAgentAccess`).

### Phase 1 scope versus later phases

Phase 1 is links 1 to 19 of the plan, published as 25 PRs ([§10](#10-appendix-pr-map-and-source-index)). The plan reserves links 20 to 35 for phase 2:

| Phase 1 (this stack) | Phase 2 (planned, not in this code) |
|---|---|
| Signed HTTP interactions through the channel gateway | Native Discord Gateway socket, session ownership, resume |
| `/link`, `/status`, `/ask` as application commands limited to guild context | Mentions, cancellation, thread routing |
| Ephemeral and deferred replies through the interaction webhook | Native REST delivery with rate budgets, explicit DM selection and private DM delivery |
| Tool approvals and input requests handed off to the LibreChat conversation | Private native reviews (approvals in Discord), feedback ledger and controls |
| Docker Compose overlay | Helm chart and gateway docs |

Two config keys exist only to reserve phase 2 opt-ins: `discord.gateway.enabled` and `discord.nativeReviews`. Phase 1 code never reads them ([`config.ts`][s-config]; a search of `packages/api`, `packages/data-schemas` and `packages/channel-gateway` finds no consumer). The binding inspector also computes whether the bot lacks `SEND_MESSAGES` or `READ_MESSAGE_HISTORY` (`missingNativePermissions` in [`client.ts`][s-client]), but phase 1 does not act on it; only `VIEW_CHANNEL` is enforced.

### Off by default, and how to turn it on

Discord is off unless both flags are true ([`runtime.ts`][s-runtime] `createDiscordManagementSettingsReader`):

```yaml
endpoints:
  agents:
    channels:
      enabled: true
      discord:
        enabled: true
```

The whole `endpoints.agents.channels.discord` path is listed in `DEPLOYMENT_ONLY_CONFIG_PATHS` as `operator`, so it can be set only in the deployment's `librechat.yaml`, not through runtime config overrides ([`config.ts`][s-config], [#19228][pr19228]). The frontend learns the state from the agents endpoint config, which exposes `channels.discord.enabled: true` only when both flags are on ([`endpoints.ts`][s-endpoints], [#19342][pr19342]).

Then the operator must: set `DISCORD_SERVICE_TOKEN` on the API and the gateway, run the gateway with `CHANNEL_PROVIDER=discord`, expose `/discord/<application-id>/interactions` publicly, and expose the OAuth callback. An administrator then registers the application, registers commands, installs the bot and binds a channel. See [§5](#5-configuration-and-deployment).

When Discord is disabled after use, the management read and cleanup endpoints stay available so stored data can be inspected and removed: `applications`, `guilds`, `agentBindings`, `binding`, `unbind`, `disconnect` and `cancel` keep working with a provider stub that refuses every Discord call ([`runtime.ts`][s-runtime] `disabledProvider`). All other management endpoints return 404, the OAuth callback redirects to `/oauth/error?error=discord_not_configured`, and the control endpoints used by the gateway return 404.

---

## 2. Architecture

### Components

```mermaid
flowchart LR
  D[Discord] -- "signed POST /discord/:app/interactions" --> G["channel gateway<br/>(CHANNEL_PROVIDER=discord)"]
  G -- "Bearer DISCORD_SERVICE_TOKEN<br/>POST /api/channels/discord/control/:app/interaction" --> C["control handlers<br/>(control.ts, ingress.ts)"]
  C -- "verify Ed25519, admit, encrypt" --> I[("discordinboxes")]
  G -- "POST /control/:app/ack/:event (after ACK flushed)" --> C
  G -- "POST /control/work (poll loop)" --> W["worker<br/>(worker.ts, execution.ts)"]
  W -- claim/prepare/finish --> I
  W -- "GET/PATCH/DELETE @original, POST followup" --> DW[Discord interaction webhook]
  W -- "dispatchAgentTrigger" --> A[Agent run / GenerationJobManager]
  B[Browser] -- "/api/channels/discord/* (JWT)" --> M["management<br/>(http.ts, service.ts)"]
  M -- "REST v10 (bot token / OAuth)" --> DR[Discord REST]
  M --> S[("discordapplications, discordguilds,<br/>discordbindings, discordinstalls")]
  B -- "/api/channels/links/*" --> L["identityHttp.ts<br/>(browser.ts, personal.ts)"]
  L --> K[("discordconsents")]
```

| Component | Where | Role | PR |
|---|---|---|---|
| Discord signed gateway | [`packages/channel-gateway/src/discord/app.ts`][s-gw-app], [`config.ts`][s-gw-config], [`http.ts`][s-gw-http], [`main.ts`][s-gw-main] | Public HTTP listener. Accepts `POST /discord/<snowflake>/interactions`, checks header shapes and content type, relays the exact body bytes (base64) with signature and timestamp to the API, returns the API's ACK, posts the ACK-flushed marker after the response finishes, and runs the worker poll loop. Exposes `/livez`, `/healthz`, `/readyz`, `/metrics`. | [#19258][pr19258], [#19331][pr19331] |
| Control handlers | [`control.ts`][s-control], [`ingress.ts`][s-ingress] | Authenticate the gateway, verify the Discord Ed25519 signature on the raw bytes, parse, admit (installation, binding, registration), persist an encrypted inbox occurrence, return a deferred ACK. | [#19258][pr19258], [#19331][pr19331], [#19341][pr19341] |
| Admission lookup | [`admission.ts`][s-m-admission] | Resolves the application, active guild, current binding and registered command manifest for an interaction. | [#19258][pr19258], [#19263][pr19263], [#19325][pr19325], [#19341][pr19341] |
| Inbox and effects | [`inbox.ts`][s-m-inbox], [`effects.ts`][s-m-effects], [`pause.ts`][s-m-pause] | Durable, deduplicated, quota-limited queue; ordered per actor and channel; leases; prepared replies; outbound global pause. | [#19256][pr19256], [#19257][pr19257], [#19331][pr19331] |
| Worker | [`worker.ts`][s-worker], [`execution.ts`][s-execution], [`webhook.ts`][s-webhook] | Claims one occurrence per poll, runs the command, stores the encrypted reply, then delivers it through the interaction webhook. | [#19331][pr19331], [#19341][pr19341] |
| Command logic | [`commands.ts`][s-commands], [`commandAuthority.ts`][s-commandAuthority], [`locales/en.json`][s-locale-api] | `/link`, `/status`, `confirm` and the unlinked `/ask` replies. | [#19331][pr19331], [#19341][pr19341] |
| Ask generation | [`ask.ts`][s-ask], [`generation.ts`][s-generation] | Option parsing, deterministic turn identity, agent trigger dispatch, answer shaping and hand-off. | [#19341][pr19341] |
| Management API | [`http.ts`][s-http], [`service.ts`][s-service], [`runtime.ts`][s-runtime], [`client.ts`][s-client], [`registration.ts`][s-registration], [`manifest.ts`][s-manifest] | Applications, commands, OAuth install, guilds, bindings. | [#19242][pr19242] to [#19263][pr19263], [#19344][pr19344], [#19399][pr19399] |
| Browser consent and personal links | [`browser.ts`][s-browser], [`personal.ts`][s-personal], [`identityHttp.ts`][s-identityHttp] | Discord tickets on the shared `/api/channels/links/*` routes. | [#19337][pr19337], [#19339][pr19339] |
| Express wiring | [`api/server/routes/discord.js`][s-route], [`DiscordControl.js`][s-DiscordControl], [`DiscordManagement.js`][s-DiscordManagement], [`channels.js`][s-route-channels], [`Channels.js`][s-Channels] | Dependency injection and route registration only. | [#19249][pr19249], [#19258][pr19258], [#19331][pr19331], [#19337][pr19337] |
| Storage | [`packages/data-schemas/src/models/discord/*`][s-models], [`methods/discord/*`][s-methods] | Mongoose models and fenced methods. | [#19230][pr19230] onward |
| Client | [`client/src/components/Channels/discord/*`][s-c-discord], [`DiscordInstall.tsx`][s-c-install], [`DiscordResult.tsx`][s-c-result], [`Link.tsx`][s-c-link], [`Links.tsx`][s-c-links], [`Channels.tsx`][s-c-channels] | Settings, install flow, consent page, personal links, builder binding. | [#19337][pr19337] to [#19399][pr19399] |

### API routes

All under `/api/channels/discord` ([`discord.js`][s-route]) unless noted.

| Method and path | Auth | Handler | Purpose |
|---|---|---|---|
| `POST /control/work` | gateway bearer token | `execution.ts` | Run one worker step; returns `{ worked }` |
| `GET /control/bootstrap` | gateway bearer token | `control.ts` | Returns the `ingress` policy to the gateway |
| `POST /control/:applicationId/interaction` | gateway bearer token | `control.ts` | Verify and admit one interaction |
| `POST /control/:applicationId/ack/:eventId` | gateway bearer token | `control.ts` | Mark that the deferred ACK was flushed |
| `GET /oauth/callback` | pre-auth tenant, OAuth navigation marker, `loginLimiter` | `http.ts` callback | Discord OAuth return |
| `GET /apps` | JWT | `applications` | List applications plus `setup.oauthCallbackUrl` |
| `PUT /apps` | JWT, same origin | `configure` | Add or rotate an application |
| `GET`/`POST /apps/:applicationId/commands` | JWT (+ same origin for POST) | `commands` | Check or register slash commands |
| `GET /guilds` | JWT | `guilds` | List installations |
| `DELETE /guilds/:installationId` | JWT, same origin | `disconnect` | Disconnect an installation |
| `POST /connect` | JWT, same origin, `setOAuthSession` | `connect` | Start an install OAuth flow |
| `DELETE /attempts/:flowId` | JWT, same origin | `cancel` | Cancel a pending flow |
| `GET /agents/:agentId/bindings` | JWT | `agentBindings` | Live bindings for an agent (paged) |
| `GET /agents/:agentId/binding` | JWT | `binding` | Status of one destination, optional `inspect=true` |
| `PUT`/`DELETE /agents/:agentId/binding` | JWT, same origin | `bind`/`unbind` | Assign or remove |
| `POST /api/channels/links/preview`, `POST /api/channels/links/accept`, `GET /api/channels/links`, `DELETE /api/channels/links/:linkId` | JWT (+ same origin for writes) | `identityHttp.ts` | Shared Slack and Discord link routes; tickets and link IDs prefixed `discord.` go to Discord |

### Install (OAuth guild installation)

Source: [`http.ts`][s-http] `connect`/`callback`, [`service.ts`][s-service] `start`/`finish`, [`flow.ts`][s-m-flow], [`client.ts`][s-client] `authorizationURL`/`exchangeGuild`, [`guild.ts`][s-m-guild]. PRs [#19239][pr19239], [#19246][pr19246], [#19249][pr19249], [#19343][pr19343].

```mermaid
sequenceDiagram
  autonumber
  participant U as Admin browser
  participant API as LibreChat API
  participant DB as MongoDB
  participant DC as Discord
  U->>API: POST /api/channels/discord/connect {applicationId, installationId?}
  API->>DB: read session (refresh-token hash or OpenID session)
  alt OpenID session missing or expired
    API-->>U: 409 {code: reauthenticate, lifetimeMs}
    U->>U: remember resume path in sessionStorage, go to /oauth/openid
    U->>API: (after sign-in) /channels/discord/install/resume?... repeats connect with {returning}
  end
  API->>API: authorize (ACCESS_ADMIN + MANAGE_AGENTS), random state (32 bytes), nonce
  API->>DB: discordinstalls.create {sha256(state), sha256(nonce), user, app revision, expiresAt}
  API-->>U: {url, flowId}, Set-Cookie discord_oauthflowId (HS256 JWT), CSRF cookie
  U->>DC: /oauth2/authorize (scopes bot applications.commands guilds, integration_type 0)
  DC-->>U: redirect to /api/channels/discord/oauth/callback?code&state&iss
  U->>API: GET callback
  API->>API: flow JWT by sha256(state), CSRF cookie, OAuth session, same user and tenant
  API->>DB: re-read the browser session by id
  API->>DB: discordinstalls.findOneAndDelete (single use)
  API->>DC: verify app (/applications/@me, /users/@me), POST /oauth2/token
  API->>DC: /oauth2/@me, /users/@me/guilds (owner or MANAGE_GUILD/ADMINISTRATOR), bot GET /guilds/:id
  API->>DB: discordguilds: reserve pending row, recheck app grant, publish active
  API-->>U: 302 /channels/discord/result?applicationId&installationId&result=connected
  U->>API: GET /guilds (result page verifies the server is listed and active)
```

Reconnecting a disconnected server passes `installationId`; the authorize URL then carries `guild_id` and `disable_guild_select=true`, and the token exchange must return that same guild (`expectedGuildId`), else `guild_changed`.

### Bind a channel to an agent

Source: [`Binding.tsx`][s-c-binding], [`service.ts`][s-service] `binding`/`changeBinding`, [`binding.ts`][s-m-binding], [`client.ts`][s-client] `inspectChannel`. PRs [#19240][pr19240], [#19252][pr19252], [#19344][pr19344], [#19399][pr19399].

```mermaid
sequenceDiagram
  autonumber
  participant U as Builder UI
  participant API as LibreChat API
  participant DB as MongoDB
  participant DC as Discord REST (bot token)
  U->>API: GET /agents/:agentId/binding?installationId&externalChannelId&inspect=true (debounced 250 ms)
  API->>API: authorized (admin caps) and SHARE on agent
  API->>DB: guild by installationId, slot revision, current grant
  API->>DC: /applications/@me, /users/@me, /channels/:id, /guilds/:id, /guilds/:id/members/:bot
  API->>API: compute bot permissions with role and channel overwrites, require type 0 and VIEW_CHANNEL
  API-->>U: {inspection:{applicationRevision, installationRevision, canAssign}, revision, occupied, assignedToThisAgent}
  U->>API: PUT /agents/:agentId/binding {installationId, externalChannelId, applicationRevision, installationRevision, expectedRevision?}
  API->>DC: inspect channel again
  API->>API: recheck authority, if occupied by another agent require SHARE on it (else 403 outgoing_share_required)
  API->>DB: stage pending grant with lease (database clock), recheck parents, publish current + revision
  API-->>U: {revision}
```

### `/link` with browser consent and Discord confirmation

Source: [`commands.ts`][s-commands], [`consent.ts`][s-m-consent], [`confirmation.ts`][s-m-confirmation], [`browser.ts`][s-browser], [`Link.tsx`][s-c-link]. PRs [#19325][pr19325], [#19331][pr19331], [#19337][pr19337].

```mermaid
sequenceDiagram
  autonumber
  participant DU as Discord user
  participant DC as Discord
  participant GW as Gateway
  participant API as API (control + worker)
  participant DB as MongoDB
  participant BR as Browser (LibreChat user)
  DU->>DC: /link
  DC->>GW: signed interaction
  GW->>API: relay bytes
  API->>DB: admission, inbox occurrence (encrypted)
  API-->>DC: type 5, flags 64 (deferred, ephemeral)
  GW->>API: ack marker
  API->>DB: worker claims, consent.issue (empty slot, then pending ticket with sha256(ticket))
  API->>DC: PATCH @original "Open LibreChat to choose your account..." + link button
  DU->>BR: open web/channels/link#discord.ticket
  BR->>API: POST /api/channels/links/preview {ticket: discord.t}
  API-->>BR: {provider: discord, state: pending, accountLabel, revision, expiresAtMs}
  BR->>API: POST /api/channels/links/accept {ticket, revision}
  API->>DB: pending to staged to accepted (label, confirmationHash), checks agent VIEW and live binding
  BR-->>DU: "Return to the same Discord channel, run /link and select Confirm account."
  DU->>DC: /link again
  API->>DC: PATCH @original "Confirm this LibreChat account: label" + Confirm account button
  DU->>DC: press Confirm account (component interaction, custom_id = HMAC reference)
  DC->>GW: signed component interaction
  API-->>DC: type 5, flags 64
  API->>DC: worker GET @original (proves the ACK landed)
  API->>DB: application confirmation receipt (CAS), consent accepted to active
  API->>DC: PATCH @original "Your LibreChat account is linked to this channel."
```

### `/status`

```mermaid
sequenceDiagram
  autonumber
  participant DU as Discord user
  participant API as API
  participant DB as MongoDB
  DU->>API: /status (via Discord and gateway, deferred ephemeral ACK)
  API->>DB: worker: command authority (app revision, guild, binding, manifest)
  alt no current binding or authority changed
    API-->>DU: "This channel isn't connected to an agent."
  else consent active and user has VIEW on agent
    API-->>DU: "Your LibreChat account is linked to this channel."
  else
    API-->>DU: "This channel is connected. Your LibreChat account isn't linked."
  end
```

### `/ask`, private and public

Source: [`ingress.ts`][s-ingress], [`worker.ts`][s-worker], [`generation.ts`][s-generation], [`ask.ts`][s-ask], [`webhook.ts`][s-webhook]. PR [#19341][pr19341].

```mermaid
sequenceDiagram
  autonumber
  participant DU as Discord user
  participant DC as Discord
  participant API as API control + worker
  participant DB as MongoDB
  participant AG as Agent run
  DU->>DC: /ask prompt:text [public:true]
  DC->>API: signed interaction (through gateway)
  API->>DB: admission (binding current, command registered), askAgentId
  opt public:true and time remains (60% of interactionTimeoutMs)
    API->>DB: ask owner check: consent active + VIEW on agent (raced against the deadline)
  end
  API->>DB: inbox occurrence {publicReply only if owner check passed}
  API-->>DC: type 5 with flags 0 (public) or 64 (private)
  Note over API: worker, later polls
  API->>DB: re-authorize owner (consent active, same revision, VIEW)
  API->>DC: GET @original (ACK landed?)
  API->>AG: dispatchAgentTrigger (fire, discord.ask, new conversation with derived UUID)
  API->>DB: prepare reply stage with generation receipt
  loop every workerPollMs until settled or cutoff
    API->>AG: job status / final message
  end
  alt text answer fits
    API->>DC: PATCH @original content (mentions disabled, @ escaped)
  else longer than 2000 characters
    API->>DC: PATCH @original truncated preview + answer.md attachment (if within attachment limit) or "Full answer in LibreChat" link
  else needs input, file or image, or cutoff
    API->>DC: PATCH @original with a link to /c/conversationId
  end
  API->>DB: finish (completed, payload and reply erased)
```

When a public answer's authority is lost before delivery (link revoked, agent access lost, binding changed), the worker deletes the public deferred message (`DELETE @original`) and, only after a confirmed `204`, sends an ephemeral follow-up "This answer could not be delivered because access changed." ([`webhook.ts`][s-webhook]). If generation already started and the owner lost `VIEW` on the agent, the generation is stopped ([`worker.ts`][s-worker]).

### Revoke

Source: [`Links.tsx`][s-c-links], [`identityHttp.ts`][s-identityHttp], [`personal.ts`][s-personal], [`consent.ts`][s-m-consent] `revoke`. PR [#19339][pr19339].

```mermaid
sequenceDiagram
  autonumber
  participant U as LibreChat user
  participant API as API
  participant DB as MongoDB
  participant DU as Discord user (same person)
  U->>API: GET /api/channels/links (Slack links + Discord personal links)
  API->>DB: discordconsents for user (accepted, active, revoked)
  API->>API: per row: live binding + VIEW, bot/actor channel inspection for names (bounded concurrency)
  U->>API: DELETE /api/channels/links/discord.linkId {revision}
  API->>DB: updateOne state accepted|active to revoked, new revision, clear label and confirmation fields
  API-->>U: {provider: discord, linkId, state: revoked}
  DU->>API: /ask later
  API-->>DU: "Run /link in this channel before asking the agent."
```

### Idempotency, fencing and ordering

The storage layer never uses multi-document transactions, so it works on standalone MongoDB, replica sets and DocumentDB. Correctness comes from unique keys, conditional single-document writes, revision tokens and database time ([`clock.ts`][s-m-clock] reads server time with `$currentDate` on a `discordClocks` document, which works on DocumentDB and FerretDB without `$$NOW`).

| Mechanism | Where | What it guarantees |
|---|---|---|
| Revision tokens | every record: application `revision`, guild `revision`, binding `revision` and grant `token`, consent `revision` | Every mutation takes a fresh UUID `operationId` and an `expectedRevision`; stale writers match nothing. Retrying with the same token is recognized as a replay. |
| Reserve then publish | [`application.ts`][s-m-application] `configure`, [`guild.ts`][s-m-guild] `connect` | A first application or guild row is created with `pendingUntil` (TTL index) and no secrets, the owner is rechecked, then credentials or the active state are published. Concurrent claims elect one owner (`claim_pending`, `claim_expired`). Erasure deleting the reservation prevents a delayed publisher from recreating a removed owner's secrets. |
| Generation | application `generation`, guild `generation` | A new owner of the same application ID after account erasure does not inherit older guild rows; reads require matching generations. |
| Credential epoch | application `credentialEpoch`, guild `credentialEpoch` | Rotation increments the epoch, deletes pending guild reservations of older epochs and raises the others with `$max`, so a callback admitted under old credentials cannot publish ([`application.ts`][s-m-application] `finishRotation`, [`guild.ts`][s-m-guild] `credentialEpoch: {$lte}`). |
| Binding lease | [`binding.ts`][s-m-binding] `assign` | A pending grant is staged with a `leaseId` and an expiry from database time, parents are re-read, and publication succeeds only while the lease is unexpired. Readers ignore unpublished grants and re-read the slot after checking parents, so a concurrent unbind invalidates a grant loaded earlier. |
| Inbox dedupe | [`inbox.ts`][s-m-inbox] | Unique `(applicationId, eventId)`. A duplicate delivery with the same fingerprint (HMAC over tenant, app, event, actor, guild, channel and the SHA-256 of the signed body) returns the original admission, including its public or private choice; a different fingerprint is `event_conflict` (409). On a lagging replica set a duplicate-key race retries bounded majority reads before returning `busy`. |
| Quotas as unique slots | [`inbox.ts`][s-m-inbox] | Per application, per actor and per channel capacity is reserved as a randomly chosen free slot number in the same document, enforced by partial unique indexes. Expired rows release slots. Exhaustion is `capacity` (429). |
| Ordered lanes | [`effects.ts`][s-m-effects] `claim` | Unfinished work for one actor in one channel runs in order (the aggregation picks each lane's head; a partial unique index allows one `processing` row per actor and channel). Prepared replies (`state: reply`) are independent lanes. |
| Leases | [`effects.ts`][s-m-effects] | A claim sets `leaseId` and `leaseUntil` (at most `inbox.leaseMs`, never beyond the 15 minute token life). `prepare`, `defer`, `discard` and `finish` match the lease, so an expired worker cannot publish or reorder an effect. |
| Prepare before deliver | [`worker.ts`][s-worker] | The worker computes the reply, stores it encrypted (`state: reply`), and only a later claim delivers it. A crash after preparing re-delivers the same reply; `PATCH @original` is idempotent. |
| ACK verification | [`inbox.ts`][s-m-inbox] `ackReadyAt`, `replyReadyAt`, `ackDeadline`; [`webhook.ts`][s-webhook] | Every occurrence waits up to 3 s for the gateway's ack marker. Effects that matter (account confirmation, `/ask` generation) first `GET @original` to prove Discord received the deferred ACK. An early 404 is retried once at the original 3 s deadline; otherwise the occurrence is discarded with no effect. |
| Consent ordering | [`consent.ts`][s-m-consent] `issue` | A ticket is issued only by a worker whose Discord event snowflake is not older than the one that last issued (`issuedBy`), within its lease and the ticket expiry, and tied to the current binding revision and registration generation. |
| Confirmation receipt | [`consent.ts`][s-m-consent] `confirm`, [`confirmation.ts`][s-m-confirmation] | Confirmation is elected by a CAS on the application document (`confirmation` receipt), which serializes it with registration changes and credential rotation. Any caller can finish an elected receipt. `confirmationEpoch` prevents a paused helper from activating a consent after its receipt expired. |
| Registration generation | [`application.ts`][s-m-application] `saveRegistration`/`finishRegistration` | When a registered manifest changes generation, pending, staged and accepted consents of the old generation are revoked before the new registration is published. |
| Deterministic `/ask` identity | [`ask.ts`][s-ask] `discordAskTurn`, [`generation.ts`][s-generation] | `clientRequestId` is an HMAC of the application and event IDs; the conversation ID is a UUIDv8 derived from it. A retried start converges on one conversation; a `replaced` or `settled` result hands off a link instead of answering twice. |

### Failure and recovery

| Failure | Behaviour |
|---|---|
| Gateway cannot reach the API | Gateway returns 503 to Discord; worker loop logs `discord_worker_unavailable` and sleeps `workerPollMs`. |
| Worker crashes mid-effect | The lease expires; another poll reclaims the row. Prepared replies are re-delivered. |
| Deferred ACK never reached Discord | `GET @original` returns 404; one retry at the ACK deadline; then discard. No consent change and no billable generation happen. |
| Discord 5xx or network error on delivery | Retry with backoff `min(30 s, 1 s * 2^attempts)` while the token lives. |
| Discord 429 | Retry at the later of `Retry-After`, `retry_after` and the backoff. A global or HTML 429 extends a shared pause in `discordwebhookpauses` that every worker honors. Logged as `Discord interaction rate limited` with route template and scope only. |
| Token about to expire | Deliveries within 1 s of the 15 minute expiry are discarded; the worker logs `Discord private interaction expired or unavailable`. A running `/ask` is handed off with a link at `expiresAt - requestTimeoutMs - 3 s`. |
| Unexpected error in a command | Defer with backoff, or discard near expiry. |
| Malformed stored payload | Discarded. |
| Inbox write conflict on a lagging replica | Bounded retries, then `busy` (503) so Discord retries. |

---

## 3. Data model

All Discord models apply LibreChat's tenant isolation plugin. Collection names below are Mongoose's pluralized defaults for the model names.

| Collection (model) | Key fields | Indexes | Notes | PR |
|---|---|---|---|---|
| `discordapplications` (`DiscordApplication`) | `_id` = Discord application ID; `tenantId`; `createdBy`; `generation`; `credentialEpoch`; `revision`; `pendingUntil`; `botUserId`; `publicKey`; `name`; `registration`, `registrationChange`, `confirmation` (all `select: false`); `encryptedBotToken`, `encryptedClientSecret` (`select: false`) | TTL on `pendingUntil`; `{tenantId, createdBy}`; `{tenantId, _id}` | Application ID is globally unique across tenants, including while pending. | [#19230][pr19230], [#19263][pr19263], [#19325][pr19325] |
| `discordguilds` (`DiscordGuild`) | `_id` = installation ID (UUID); `applicationId`; `generation`; `credentialEpoch`; `applicationOwner`; `createdBy`; `guildId`; `name`; `revision`; `state` `pending`, `active`, `disconnected`; `pendingUntil` | unique `{tenantId, applicationId, generation, guildId}`; TTL on `pendingUntil`; `{tenantId, createdBy}`; `{tenantId, applicationOwner}`; `{tenantId, _id}` | The installation record. Disconnect keeps the row with `state: disconnected`. | [#19239][pr19239] |
| `discordbindings` (`DiscordBinding`) | `applicationId`, `guildId`, `installationId`, `externalChannelId` (immutable); `installationOwner`, `applicationOwner`; `revision`; `current` and `pending` grants `{agentId, createdBy, installationRevision, token, channelName}`, pending adds `{expiresAt, leaseId}` | unique `{tenantId, installationId, externalChannelId}`; `{tenantId, 'current.agentId', _id}`; owner and creator indexes | One slot per channel per installation. Removal keeps the slot with a new revision and no `current`. `channelName` is cached at assignment ([#19344][pr19344]). | [#19240][pr19240], [#19252][pr19252], [#19344][pr19344] |
| `discordinstalls` (`DiscordInstall`) | `stateHash`, `sessionHash` (`select: false`); `userId`; `applicationId`; `applicationRevision`; `expiresAt`; optional `installationId`, `installationRevision`, `guildId`; timestamps | unique `stateHash`; TTL on `expiresAt`; `{tenantId, userId}` | Transient OAuth state. Deleted on consume or cancel; empty after a completed install. | [#19246][pr19246] |
| `discordconsents` (`DiscordConsent`) | destination (`applicationId`, `installationId`, `guildId`, `channelId`, `actorId`, owners); `bindingRevision`; `registrationGeneration`; `linkId`; `revision`; `state` `empty`, `pending`, `staged`, `accepted`, `active`, `revoked`; `userId`; `label`; `ticketHash`; `confirmationHash`; `issuedBy`; `acceptedFrom`; `confirmedBy`; `confirmationEpoch`; `expiresAt` | unique `{tenantId, installationId, channelId, actorId}`; unique `{tenantId, ticketHash}`; unique `{tenantId, linkId}`; `{tenantId, userId}`; owner indexes; `{tenantId, applicationId, registrationGeneration, state}`; TTL on `expiresAt` | One consent per Discord user per channel per installation. `expiresAt` is the ticket lifetime while pending and the link lifetime once active (`linkLifetimeMs`, default 30 days); the TTL removes expired rows. | [#19325][pr19325], [#19339][pr19339] |
| `discordinboxes` (`DiscordInbox`) | `applicationId`, `eventId`; `fingerprint` (`select: false`); `publicReply`; `encryptedPayload`, `encryptedReply` (`select: false`); `actorKey`, `channelKey` (HMACs); quota slots; `state` `queued`, `processing`, `reply`, `completed`, `expired`; `leaseId`, `leaseUntil`, `availableAt`, `ackReadyAt`, `replyReadyAt`, `ackDeadline`, `attempts`; `expiresAt`; `purgeAt` | unique `{applicationId, eventId}`; TTL on `purgeAt`; partial unique slot indexes; lane and scan indexes; partial unique one-`processing`-per-lane | Writes use `{w: majority, j: true}`. Completion and expiry unset the payload, reply, lease and slots. Rows purge after `inbox.retentionMs` (default 24 h). | [#19256][pr19256], [#19257][pr19257], [#19331][pr19331], [#19341][pr19341] |
| `discordwebhookpauses` (`DiscordWebhookPause`) | `_id: 'interaction-webhooks'`, `until` | TTL on `until` | Shared outbound pause after a global 429. | [#19331][pr19331] |
| `discordClocks` (raw collection) | `_id: 'clock'`, `now` | none | Database time source. | [#19252][pr19252] |
| `channelidentities` (existing) | adds optional `provider: 'discord'`, `applicationId`, `guildId` to the identity subdocument | unchanged | Provider-scoped identity contract from [#19224][pr19224] and [#19225][pr19225]. No phase 1 Discord path writes to it; Discord consent lives in `discordconsents`. | [#19225][pr19225] |

### Tenant isolation

Every method reads the tenant from the async tenant context and throws for the system tenant ([`authority.ts`][s-m-authority] `tenant()`). Interactions arrive without a tenant: the application is looked up under the system context by its globally unique ID, and the rest of the work runs inside `tenantStorage.run({ tenantId: app.tenantId })` ([`application.ts`][s-m-application] `createDiscordApplicationLookup`, [`ingress.ts`][s-ingress], [`worker.ts`][s-worker] `scoped`). A tenant ID is never taken from the webhook. Admission rejects when the current tenant differs from the application's. Management handlers return 403 when the request tenant differs from the JWT principal's tenant ([`http.ts`][s-http] `browser`).

Every owner check (`active()` in [`authority.ts`][s-m-authority]) requires the user to exist in the same tenant, not be in agent-trigger deletion, and not have a closed response scope. Applications, guilds and bindings whose owners are no longer active become invisible.

### Consent and audit records

There is no separate audit log collection in phase 1. The consent record itself carries the trail of one link: who issued the ticket (`issuedBy`, a Discord interaction ID), which browser revision it was accepted from (`acceptedFrom`), which interaction confirmed it (`confirmedBy`), the binding revision and registration generation it is bound to, and its state. Revocation keeps the row as `revoked` with a new revision and clears `label`, `confirmationHash`, `confirmedBy` and `acceptedFrom`. Guild and binding records keep `createdBy`. Management failures log `[DiscordManagement] Operation failed` with safe error metadata only.

### Account erasure

[`channelErasure.ts`][s-m-erasure] removes a user's Discord data when the account is erased: their applications; consents they hold or that depend on their applications and installations (revision-fenced, resumable deletes); guild rows they created or own, each after its dependent consents; their pending OAuth states; bindings on their applications or installations; and staged or current grants they created (keeping the slot revision so an old first assignment cannot restore it). Ordinary loss of agent access leaves a user's consent row in place so they can still see and revoke it.

### Stored versus never stored

| Stored | Never stored |
|---|---|
| Bot token and client secret, encrypted with `CREDS_KEY` (`encryptCredential`, `v3:` format), `select: false`, never returned to the browser | Discord OAuth access tokens: held in memory for the token exchange only ([`client.ts`][s-client] comment "OAuth user tokens and provider payloads never leave this private exchange") |
| Application public key and bot user ID (from Discord) | Discord OAuth refresh tokens: not parsed from the token response; the user grant is not revoked either |
| SHA-256 of the OAuth `state` and of the flow nonce | The raw `state`, nonce or browser session secret |
| SHA-256 of the consent ticket and of the confirmation button reference | The raw ticket (only in the URL fragment and the user's browser) |
| Interaction payload (including the interaction token and prompt) and the prepared reply, encrypted with `CREDS_KEY` in the inbox until completion or expiry | Plain interaction bodies; payload and reply are unset on completion, and rows purge after retention |
| HMAC routing keys for actor and channel quotas | Raw actor and channel IDs in quota keys |
| Guild name, cached channel name, account label (display name or `Verification code XXXXXXXX`) | Discord user profiles, message content outside `/ask` |

The `/ask` conversation and messages are ordinary LibreChat records owned by the linked user.

---

## 4. Security

### Interaction signature verification

* The gateway only checks that `x-signature-ed25519` is 128 hex characters, `x-signature-timestamp` is up to 13 digits, the content type is `application/json`, and the body is within `maxBodyBytes`; it relays the exact bytes ([`app.ts`][s-gw-app]).
* The API verifies, in order ([`control.ts`][s-control]): the gateway bearer token; Discord enabled; body shape; size (`413`); timestamp within `signatureToleranceSeconds` (default 300) of server time; the application exists, is published and its owner is active; Ed25519 signature over `timestamp + raw body` with the stored public key. Only then is JSON parsed. The envelope's `application_id` must equal the path's application ID. `PING` (type 1) returns `{type: 1}`.
* Anything else returns 401 (signature, timestamp, unknown app), 400 (malformed or unsupported interaction, including unknown commands and an `/ask` with bad options), 413, 409, 429 or 503. Live evidence: unsigned, zero, malformed signatures and a wrong application path all returned 401 ([`07-reject.txt`][ev-reject]).
* Only guild interactions are accepted: `guild_id`, `channel_id` and `member.user.id` are required. Commands must be `APPLICATION_COMMAND` type 1 with a known name and an ID; components must be a button with a 43-character URL-safe `custom_id` (the confirmation reference).

### Gateway to API authentication

`DISCORD_SERVICE_TOKEN` is a dedicated bearer token. The API rejects a request whose bearer also matches `CHANNEL_SERVICE_TOKEN` ([`control.ts`][s-control], [`execution.ts`][s-execution]). The gateway refuses to start if the token is missing, shorter than 32 characters, or equal to `CHANNEL_SERVICE_TOKEN` ([`config.ts`][s-gw-config] `DiscordTokenConfigError`). The gateway in Discord mode never receives Slack credentials (asserted by [`compose.mjs`][s-e2e-compose]).

### OAuth guild install and browser-session binding

* `connect` requires JWT, same origin, and a live browser session: for local and social logins the refresh token cookie is hashed and matched to a `sessions` row ([`session.ts`][s-m-session]); for OpenID the express session's `openidTokens` must be unexpired and the session ID is `openid:` plus a hash of session ID, issuer and subject ([`http.ts`][s-http] `readOpenID`).
* The flow cookie `discord_oauth<flowId>` is an HS256 JWT signed with `JWT_SECRET` (issuer `librechat:discord:oauth`, audience `discord-installation`) carrying user, tenant, session ID, nonce, flow ID, application and installation. It is `httpOnly`, `sameSite=lax`, scoped to `/api/channels/discord`, and lives no longer than the flow or the session. A per-flow CSRF cookie is scoped to the callback path.
* The callback requires: the flow JWT selected by `sha256(state)`, the CSRF cookie, the existing OAuth session check, matching tenant and (if authenticated) user, and the same browser session still live. The stored flow is consumed with `findOneAndDelete` keyed by state hash, nonce hash, user, tenant and unexpired time, so it is single use even when the grant later fails ([`flow.ts`][s-m-flow]).
* OpenID cookie-only sessions without a usable server session get `409 reauthenticate`; the client stores the exact resume path with user, tenant and deadline in `sessionStorage`, signs in again through `/oauth/openid`, and resumes only if the same user and tenant return ([`redirect.ts`][s-c-redirect], [`DiscordInstall.tsx`][s-c-install], [#19249][pr19249], [#19343][pr19343]).
* Token exchange ([`client.ts`][s-client] `exchangeGuild`): `iss` must be `https://discord.com`; the application is re-verified with the bot token against the stored bot ID and public key; the grant must include `guilds`; `/oauth2/@me` must name the same application; the installer must own the guild or hold `MANAGE_GUILD` or `ADMINISTRATOR` there; the bot must see the guild.

### Application and guild identity checks

Configuring an application ([`service.ts`][s-service] `configure`, [`client.ts`][s-client] `verifyApplication`) calls `/applications/@me` and `/users/@me` with the bot token. The application ID must match, the bot user must match the application's bot, a rotation must keep the same bot user, and **`bot_require_code_grant` must be true** (otherwise `unsupported_installation`). The public key used for signature checks is Discord's `verify_key`, never user input. The application name comes from Discord unless the admin enters one.

Channel inspection re-verifies the application and checks that the channel belongs to the guild (`guild_changed`) and is a text channel (type 0, else `unsupported_channel`).

### Permissions

| Check | Rule | Source |
|---|---|---|
| Manage applications, commands, installs, guilds | Active, same-tenant user with `ACCESS_ADMIN` and `MANAGE_AGENTS`; rechecked before and after each Discord network call | [`service.ts`][s-service] `authorized` |
| Bind or unbind | The above plus `SHARE` on the agent; replacing another agent's binding needs `SHARE` on that agent too, else `403 outgoing_share_required` | [`service.ts`][s-service] `changeBinding` |
| Bot can serve a channel | Bot's effective permissions, from `@everyone`, member roles, `ADMINISTRATOR`, guild owner, and channel overwrites in Discord's order, must include `VIEW_CHANNEL` (1024) | [`client.ts`][s-client] `computeChannelPermissions` |
| Installer | Guild owner, or `MANAGE_GUILD` (32) or `ADMINISTRATOR` (8) | [`client.ts`][s-client] |
| Linked user | `VIEW` on the bound agent at accept, `/status`, confirm, `/ask` admission and again at delivery | [`execution.ts`][s-execution] `createDiscordAgentAccess` |
| Personal link names | Shown only if the binding is live, the user still has `VIEW`, and the Discord member who ran `/link` can view the channel (inspection as `memberId = actorId`) | [`personal.ts`][s-personal] |

The OAuth URL requests `permissions=<botPermissions>`, default `'0'`, so by default the bot gets no permissions at install time and an admin must grant View Channel through roles or channel overrides.

### Rate limits and resource bounds

| Bound | Default | Source |
|---|---|---|
| OAuth callback | existing `loginLimiter` | [`discord.js`][s-route] |
| Concurrent gateway requests | `ingress.ingressConcurrency` 32, excess gets 503 `capacity_exhausted` | [`http.ts`][s-gw-http] |
| Request body | `ingress.maxBodyBytes` 64 KiB | gateway and [`control.ts`][s-control] |
| API answer deadline | `ingress.interactionTimeoutMs` 2200 ms | gateway |
| Pending occurrences | per application 1000, per actor 20, per channel 100 (`inbox.*`); exhaustion returns 429 | [`inbox.ts`][s-m-inbox] |
| Outbound Discord REST | `requestTimeoutMs` 10 s, `maxResponseBytes` 4 MiB, redirects refused | [`client.ts`][s-client] |
| Personal link lookups | `personalLookupConcurrency` 2 per Settings request | [`personal.ts`][s-personal] |
| Management pages | `managementPageSize` 50 | [`service.ts`][s-service] |

There is no Discord-specific limiter on the JWT management routes beyond LibreChat's global middleware.

### Secrets handling

* `CREDS_KEY` (64 hex characters) is required at runtime for the inbox routing HMAC, the consent key (`HMAC(CREDS_KEY, 'librechat-discord-consent-v1')`) and credential encryption ([`commands.ts`][s-commands] `discordConsentKey`). A missing or malformed key makes admission or execution throw (503).
* Log redaction adds `discord_service_token` to the sensitive keys and patterns ([`parsers.ts`][s-parsers], [#19258][pr19258]).
* RUM telemetry strips request and response bodies for `/api/channels/discord/(apps|connect|oauth/callback|control/<id>/interaction)` ([`privacy.ts`][s-c-rum], [#19249][pr19249], [#19258][pr19258]).
* The Settings form uses password inputs with `autoComplete="new-password"`; the mutation input is cleared from memory after use and credentials are kept out of React Query records (tested in [`Settings.spec.tsx`][t-c-settings]).

### Output safety

Replies send `allowed_mentions: {parse: [], users: [], roles: []}`. `/ask` answers replace `@` with `@` plus a zero-width space. The account label shown in the Discord confirmation escapes Markdown characters and `@` and `<` ([`commands.ts`][s-commands] `discordConsentLabel`); the browser label rejects control characters, URLs, emails, long digit runs and 24-hex IDs, and falls back to `Verification code XXXXXXXX` ([`discordAccountLabel`][s-commands]). `/ask` answers never expose files: file paths, `sandbox:`, `attachment:`, `data:` and `/api/files` URLs and signed storage URLs are removed, and an answer that had any is marked as containing a file ([`generation.ts`][s-generation] `output`).

### Threat notes

* **Replay**: Discord interaction IDs are deduplicated; a body with a different hash under the same ID is a conflict. Timestamps are bounded. Events are dated from their snowflake, and an event older than 15 minutes is rejected.
* **Forged interaction**: requires the application's Ed25519 private key; the public key is pinned from Discord's verification at configure time.
* **Stolen gateway token**: allows submitting bytes for verification, not forging signed interactions; it does allow driving `/control/work` and the ack marker, which only advance existing work.
* **Ticket theft**: the browser ticket is single use, expires (`ticketLifetimeMs`, 10 min), lives only in a URL fragment, and accepting it requires the LibreChat user to have `VIEW` on the agent. Activation needs a second step in Discord by the same Discord account in the same channel, through a button whose reference is an HMAC only the server can compute. The Discord side sees only the account label.
* **Cross-channel reuse**: consent is keyed to installation, channel and Discord user, and bound to the binding revision and registration generation. Rebinding the channel or re-registering commands invalidates pending consents.
* **Application takeover**: commands are registered on the application, not a guild. Registration assumes LibreChat is the only writer; a same-name command created by someone else is reported as a conflict, never overwritten. A deleted owned command is recreated only by an explicit Register, using a short-lived recreation intent.
* **Data minimization**: Discord IDs, tenant and agent IDs are never sent to the browser in the consent preview (`DiscordConsentPreview` carries only state, revision, expiry and label).

---

## 5. Configuration and deployment

### `librechat.yaml` keys

All under `endpoints.agents.channels`. Schema: [`discordChannelConfigSchema`][s-config] ([#19228][pr19228], extended by later PRs). Unknown keys are rejected (`strict`).

| Key | Default | Range | Used by |
|---|---|---|---|
| `enabled` | `false` | | Master switch for agent channels (existing) |
| `discord.enabled` | `false` | | Discord switch; both must be true |
| `discord.ingress.workerPollMs` | 1000 | 100 to 60000 | Gateway idle sleep between worker polls; `/ask` answer poll interval |
| `discord.ingress.maxBodyBytes` | 65536 | 1024 to 262144 | Gateway and API body limit |
| `discord.ingress.signatureToleranceSeconds` | 300 | 1 to 300 | Timestamp skew |
| `discord.ingress.interactionTimeoutMs` | 2200 | 100 to 2900 | Gateway deadline; 60% of it bounds the public `/ask` pre-check |
| `discord.ingress.ingressConcurrency` | 32 | 1 to 128 | Gateway concurrent requests |
| `discord.inbox.leaseMs` | 30000 | 5000 to 120000 | Worker lease |
| `discord.inbox.scanLimit` | 20 | 1 to 100 | Lane heads considered per claim |
| `discord.inbox.maxPendingPerApplication` | 1000 | 1 to 100000 | Quota |
| `discord.inbox.maxPendingPerActor` | 20 | 1 to 1000 | Quota |
| `discord.inbox.maxPendingPerChannel` | 100 | 1 to 100000 | Quota |
| `discord.inbox.retentionMs` | 86400000 | 15 min to 7 days | Inbox purge |
| `discord.requestTimeoutMs` | 10000 | 1000 to 30000 | Discord REST and webhook timeout; `/ask` cutoff margin |
| `discord.maxResponseBytes` | 4194304 | 1 KiB to 16 MiB | Discord REST response cap |
| `discord.managementPageSize` | 50 | 1 to 100 | Management pagination |
| `discord.personalLookupConcurrency` | 2 | 1 to 16 | Personal link name lookups |
| `discord.flowLifetimeMs` | 600000 | 1 min to 1 h | OAuth install flow |
| `discord.botPermissions` | `'0'` | unsigned 64-bit decimal string | `permissions` in the install URL |
| `discord.applicationClaimTtlMs` | 60000 | 1 s to 1 h | Reservation and binding lease |
| `discord.commandRecreationTtlMs` | 60000 | 1 s to 5 min | Recreation intent for a deleted owned command |
| `discord.gateway.enabled` | `false` | | Reserved for phase 2; unused |
| `discord.nativeReviews` | `false` | | Reserved for phase 2; unused |
| `ticketLifetimeMs` (shared with Slack) | 600000 | 1 min to 1 h | Discord browser ticket lifetime |
| `linkLifetimeMs` (shared with Slack) | 30 days | 1 min to 90 days | Active Discord link lifetime |

### Environment variables

| Variable | Service | Default | Purpose |
|---|---|---|---|
| `DISCORD_SERVICE_TOKEN` | API and gateway | none | Dedicated gateway credential, at least 32 characters, distinct from `CHANNEL_SERVICE_TOKEN` ([`.env.example`][s-envexample]) |
| `CREDS_KEY`, `CREDS_IV` | API | none | Encryption of credentials, inbox payloads and replies; `CREDS_KEY` also seeds consent and routing keys |
| `JWT_SECRET` | API | none | Signs the install flow cookie |
| `DOMAIN_SERVER` | API | `http://localhost:3080` fallback | OAuth redirect URL base and cookie paths |
| `DOMAIN_CLIENT` | API | falls back to `DOMAIN_SERVER` | Result page, consent link (`/channels/link`) and `/ask` conversation links; must be `https`, or `http` on localhost, without credentials, query or fragment |
| `CHANNEL_PROVIDER` | gateway | (Slack) | `discord` selects the signed Discord mode |
| `LIBRECHAT_INTERNAL_URL` | gateway | `http://localhost:3080` | API base for control calls |
| `PORT`, `LISTEN_HOST` | gateway | 8080, `0.0.0.0` | Listener |
| `API_CALL_TIMEOUT_MS` | gateway | 10000 | Bootstrap, work and ack calls |
| `DISCORD_GATEWAY_PORT` | Compose | 3082 | Host loopback port |
| `LIBRECHAT_IMAGE_TAG` | Compose | `latest` | Image tag for API and gateway |

### Operator policy and Discord Developer Portal

From [`docs/discord-setup.md`][s-docs] ([#19343][pr19343], [#19403][pr19403]) and the code:

1. Use an application dedicated to LibreChat. LibreChat must be the only writer of its commands.
2. Add the OAuth redirect URL shown in Settings (`<DOMAIN_SERVER>/api/channels/discord/oauth/callback`) to the application's redirects.
3. Enable **Requires OAuth2 Code Grant** on the bot. The code refuses an application without it (`bot_require_code_grant`); the setup doc does not mention this.
4. Set the Interactions Endpoint URL to `https://<public host>/discord/<application-id>/interactions`.
5. Grant the bot View Channel in each channel to bind.

### Deployment (Compose overlay)

[`docker-compose.discord.yml`][s-compose] adds `DISCORD_SERVICE_TOKEN` and a `/readyz` healthcheck to `api`, and a `discord-gateway` service in profile `discord`: image `librechat-channel-gateway`, `read_only`, `cap_drop: ALL`, `no-new-privileges`, `init`, published only on `127.0.0.1:${DISCORD_GATEWAY_PORT:-3082}:8080`, `CHANNEL_PROVIDER=discord`, `LIBRECHAT_INTERNAL_URL=http://api:${PORT}`, waiting for `api` to be healthy. [`docker-compose.discord-build.yml`][s-compose-build] builds both images from the checkout.

```sh
docker compose -f docker-compose.yml -f docker-compose.discord.yml --profile discord up -d
```

Proxy rules (from the setup doc): route HTTPS `POST /discord/<application-id>/interactions` to the gateway port, preserving the raw body and signature headers; route `/api/channels/discord/oauth/callback` to the API; keep `/api/channels/discord/control/*`, health checks and metrics internal.

**Signed deployment and Funnel.** "Signed" here means signed interactions only, with native ingestion and private approvals off; it is not image signing. The live test host exposed the gateway through Tailscale Funnel at `https://fleet-10600k.tail0a73a8.ts.net:8443/discord/<app>/interactions` ([`10-discord-channels.txt`][ev-channels]). Nothing in the code is specific to Funnel; any TLS proxy that forwards the body unchanged works.

The channel gateway CI workflow now builds `data-schemas` and `api` for the gateway typecheck and runs [`e2e/discord/compose.mjs`][s-e2e-compose] against the built image ([`channel-gateway.yml`][s-ci], [#19403][pr19403]).

### Health and metrics

| Endpoint | Service | Meaning |
|---|---|---|
| `GET /livez` | gateway | Process is up (`200 {status: ok}`) |
| `GET /healthz`, `GET /readyz` | gateway | `200 {status: ready}` after bootstrap succeeded and the listener is up, else 503 |
| `GET /metrics` | gateway | Prometheus registry with `channel_gateway_` default metrics and `channel_gateway_http_requests_total{status}` |
| `GET /readyz` | API | Existing readiness probe, used by the Compose healthcheck |

Gateway log events for Discord: `channel_gateway_started`, `discord_delivery_not_accepted`, `discord_worker_unavailable`, `discord_ack_marker_unavailable`, `channel_gateway_startup_failed` and the token error message. The gateway does not log accepted interactions. API log events: `Discord interaction rate limited` (`route`, `scope`), `Discord private interaction expired or unavailable`, `[DiscordManagement] Operation failed`.

---

## 6. Slash commands and replies

### Registration

[`manifest.ts`][s-manifest], [`registration.ts`][s-registration], [`Commands.tsx`][s-c-commands]. PR [#19263][pr19263]. Manifest version 2.

| Command | Description | Options | Context |
|---|---|---|---|
| `/link` | Connect your LibreChat account to this channel | none | `contexts: [0]` (guild), `integration_types: [0]` (guild install) |
| `/status` | Check your connection to this channel | none | same |
| `/ask` | Ask the connected LibreChat agent a question | `prompt` (string, required, "What would you like to ask?"), `public` (boolean, "Show the answer in this channel") | same |

Commands are written with `POST`/`PATCH /applications/<id>/commands`, so they are application-wide (global) commands limited to guild context, not per-guild commands, even though the PR title says "Guild Slash Commands". No `default_member_permissions` is set, so every member who can see the channel can run them.

Reconciliation compares each command's normalized definition fingerprint. For each name it adopts an exact match, updates an owned command whose definition drifted, creates a missing one, or reports a conflict. Status values and the Settings text:

| `state` / `action` | Settings text |
|---|---|
| `registered` | "Commands are registered." |
| `missing` | "A command is missing. Register commands to restore it." |
| `pending` | "Commands have not been registered." |
| `conflict`, `delete_replacement_and_register` | "Delete the replacement /`<name>` command in the Discord Developer Portal, then register commands again." |
| `conflict`, `remove_or_rename_or_use_dedicated_application` | "Remove or rename /`<name>` in the Discord Developer Portal, or use a dedicated application. Then register commands again." |

Admission accepts a command only if the application's stored registration is `registered`, at the current application revision, at manifest version 2, and owns that exact command ID ([`admission.ts`][s-m-admission]). An unregistered or foreign command is a 409.

**The stray `/librechat` command.** The live test application also shows a global `/librechat` command group. This code never creates it and ignores it during reconciliation (it only looks at `link`, `status` and `ask`). The experimental integration branch `berry-13/discord-dev-integration` (tip `828880b09`, the "behavioral reference" named in the plan) registered exactly such a command: a global `CHAT_INPUT` command named `librechat` with subcommands `ask`, `link`, `status`, `cancel` and `select`, `contexts: [0, 1]` (its `registration.ts`). It is most likely left over from running that branch against the same test application; the code alone cannot prove which deployment registered it. Invoking it against this code returns 400 from the API (the command name is not in the accepted enum), so Discord shows its own interaction failure. It should be deleted in the Developer Portal.

### How replies are delivered

Every accepted interaction is answered within the gateway deadline with a deferred response (`type: 5`). `flags: 64` (ephemeral) is used for everything except an `/ask` whose `public:true` request passed the pre-ACK ownership check, which gets `flags: 0`. The text is then written by the worker with `PATCH /webhooks/<app>/<token>/messages/@original`. All texts below come from [`locales/en.json`][s-locale-api] or [`ask.ts`][s-ask].

### `/link`

| Situation | Reply (ephemeral) |
|---|---|
| Channel has no current binding, or authority changed since admission | "This channel isn't connected to a LibreChat agent yet. Ask a server admin to connect it in LibreChat Settings." |
| Consent active and user has `VIEW` | "Your LibreChat account is linked to this channel." |
| Browser step done (accepted) and user has `VIEW` | "Confirm this LibreChat account: `<label>`" with a primary button **Confirm account** |
| Otherwise, a ticket is issued | "Open LibreChat to choose your account, then run /link here to confirm it." with a link button **Open LibreChat** to `<DOMAIN_CLIENT>/channels/link#discord.<ticket>` |
| `DOMAIN_CLIENT`/`DOMAIN_SERVER` not a valid public origin | "Ask a LibreChat administrator to configure the public LibreChat address, then run /link again." |
| Ticket could not be issued (older event, expired lease, owner inactive) | "This confirmation has expired. Run /link again." |

### Confirm account button

| Situation | Reply (ephemeral) |
|---|---|
| Confirmed | "Your LibreChat account is linked to this channel." |
| Reference missing, consent not accepted or active, user lost `VIEW`, receipt expired, authority changed, or the deferred ACK never landed | "This confirmation has expired. Run /link again." (or no reply when the ACK never landed) |

### `/status`

| Situation | Reply (ephemeral) |
|---|---|
| No current binding or authority changed | "This channel isn't connected to an agent." |
| Linked and allowed | "Your LibreChat account is linked to this channel." |
| Anything else | "This channel is connected. Your LibreChat account isn't linked." |

### `/ask prompt:<text> [public:<bool>]`

Prompt is trimmed; empty, duplicated or unknown options, or more than 6000 characters, return 400 at ingress. `public` defaults to false.

| Situation | Reply |
|---|---|
| Channel not bound | "This channel isn't connected to an agent." |
| Bound, user not linked (or link revoked, or no `VIEW`) | "Run /link in this channel before asking the agent." |
| Public URL not configured | "Ask a LibreChat administrator to configure the public LibreChat address, then run /ask again." |
| Agent run rejected definitively (non-retryable trigger error) | "The agent could not start this answer." |
| Run ended in error or was aborted | "The agent stopped before completing the answer." |
| Finished without text, or the final message was user-submitted | "The agent finished without a text answer." |
| Text answer up to 2000 characters | The answer, `@` escaped, mentions disabled |
| Text answer over 2000 characters, within the attachment limit | First characters plus `…`, and the full escaped answer attached as `answer.md` |
| Over 2000 characters and over the attachment limit (Discord's `attachment_size_limit`, default 1 MiB) | Truncated preview plus "Full answer in LibreChat: `<link>`" |
| Answer contains a file or image | Text (if any) plus "The answer includes a file or image: `<link>`" |
| Tool approval, `requires_action` or pending MCP OAuth | "Needs your input in LibreChat: `<link>`" |
| Still running at the cutoff, or a replayed start was `replaced` or `settled` | "Continuing in LibreChat: `<link>`" (the run keeps going privately in LibreChat) |
| Access lost before delivery, private | "This answer could not be delivered because access changed." |
| Access lost before delivery, public | Public message deleted; ephemeral follow-up "This answer could not be delivered because access changed." |

`<link>` is `<DOMAIN_CLIENT>/c/<conversationId>` in angle brackets (no embed). The visibility decision is made once at ACK time and replayed for duplicates. If the public pre-check fails or is too slow, the whole request is answered privately.

Each `/ask` starts a new conversation owned by the linked user, with no previous messages, and with personal memory turned off for the request, its resumes and its completions ([`applyDiscordAskMemoryPolicy`][s-ask], wired in [`agents/index.js`][s-agents-route] and [`resume.js`][s-resume]). The conversation title is `Discord: ` plus the first 8 words of the prompt (64 characters), even when `TITLE_CONVO` is off ([`generate.ts`][s-titles]).

### Errors, rate limits and timeouts (no LibreChat text)

| Condition | HTTP to Discord | What the user sees |
|---|---|---|
| Discord disabled | 404 | Discord's own failure notice |
| Bad signature, timestamp, unknown application | 401 | Discord rejects the endpoint during setup; otherwise a failure notice |
| Unknown command (for example `/librechat`), DM, bad `/ask` options, prompt over 6000 | 400 | failure notice |
| Server not installed, command not registered at this manifest, event older than 15 minutes, conflicting duplicate | 409 | failure notice |
| Inbox quota full | 429 | failure notice |
| API slow or failing, gateway at capacity, storage busy | 503 | failure notice |
| Interaction token expires before delivery | none | the deferred "thinking" state ends without a reply |
| Discord rate-limits delivery | none | delayed reply |

The exact wording of Discord's failure notice is Discord's and does not come from this code.

---

## 7. User interface and states

Screenshots are linked by commit SHA from the evidence branches `evidence/discord-phase1` at [`723124e2f3`][ev-p1] (mock backend, Playwright) and `evidence/discord-live` at [`cde64cefd4`][ev-live] (live host). The phase 1 screenshots were captured on individual PR heads; the live ones on a pre-rebase build of the stack top, `4877f35db`. No screenshot exists for several states; those are marked "none".

All screens are desktop layouts that wrap with `flex-wrap`; dialogs are `w-11/12 max-w-md`. There is no mobile-specific layout or mobile test for any Discord screen (the builder e2e pins a 1280x860 viewport). Mobile is therefore "not specifically designed or verified" in every table below.

### 7.1 Settings > Account > Discord applications

[`Settings.tsx`][s-c-settings], [`Application.tsx`][s-c-application], [`Commands.tsx`][s-c-commands], [`queries.ts`][s-c-queries], registry entry `discordApplications` in [`registry.tsx`][s-c-registry] and visibility in [`context.tsx`][s-c-context]. PRs [#19342][pr19342], [#19343][pr19343].

Visible when the user can list applications (the query did not return 403 or 404) and either Discord is enabled or stored applications exist. Section **Discord applications**.

| State | What renders |
|---|---|
| Off by default (disabled, no stored apps) | Nothing; the registry entry is hidden |
| Permission denied (403/404 from `GET /apps`) | Nothing |
| Loading | "Loading..." (`role=status`) |
| Error | "Could not load Discord applications." with **Retry** |
| Empty, enabled | Heading, "Use a Discord application dedicated to LibreChat.", **OAuth redirect URL** read-only field with help "Add this redirect URL in the Discord Developer Portal under OAuth2 before installing the application in a server." and a copy button ("Copy OAuth redirect URL"), the line "Add this OAuth redirect URL in the Discord Developer Portal: `<url>`", **Add Discord application**, and the server list (below) |
| Success, enabled | One card per application: name or ID, "Application ID: `<id>`", **Update credentials**, **Slash commands** (toggles the commands panel, `aria-expanded`), **Install Discord** link to `/channels/discord/install?applicationId=` |
| Disabled with stored applications (cleanup) | Cards show only name and Application ID; no callback, Add, Update, Slash commands or Install. Server list and **Disconnect server** remain; **Reconnect** links are hidden |
| Stale (409 from save or disconnect) | Form or dialog closes, lists refresh, alert "The change could not be saved. Review the current application and server settings before trying again." |
| Paginated | **Load more** for applications |

Application form (add or update):

| State | What renders |
|---|---|
| New | Title "Add Discord application", fields Application ID (numeric), Name, Bot token, Client secret (both required), **Save**, **Cancel**; focus on Application ID |
| Update | Title "Update credentials", help "Leave a credential blank to keep its current value.", Application ID read-only, focus on Name |
| Saving | Save and Cancel disabled |
| Error | "Could not save this application. Check the credentials and refresh if another administrator changed it." |
| Success | Form closes, focus returns to the button that opened it, lists refresh |

Slash commands panel: the five status texts in [§6](#registration); "Loading..." while checking; "Could not check the slash commands. Check your access and try again." on error; **Register commands** disabled while checking or registering. A 409 on Register refreshes the application list so the next attempt uses the new revision.

Connected Discord servers:

| State | What renders |
|---|---|
| Loading | "Loading..." |
| Error | "Could not load connected servers." with **Retry** |
| Empty | "No Discord servers are connected." |
| Active server | Name and **Disconnect server** |
| Disconnected server | Name, "Disconnected", and **Reconnect `<name>`** (only while Discord is enabled) |
| Revoked by owner erasure or app rotation | Server disappears from the list (filtered by owner activity and generation) |
| Paginated | **Load more** |

Disconnect dialog: title **Disconnect server**, "Disconnect `<name>` from LibreChat? Its channel bindings will stop working.", **Cancel** and **Disconnect server** (both disabled while running), error "Could not disconnect this server. Refresh the list and try again." A 409 closes the dialog and shows the stale alert.

Screenshots: before [`discord-application-settings/before.png`][ev-appset-before], after [`discord-application-settings/after.png`][ev-appset-after]; live Settings with no servers (install not done through LibreChat) [`01-settings-account.png`][ev-live-settings]; live connected server "test" [`01-connected-servers.png`][ev-live-connected] and [`09-settings-account-connected.png`][ev-live-connected2].

### 7.2 Install flow: `/channels/discord/install` and `/install/resume`

[`DiscordInstall.tsx`][s-c-install], [`redirect.ts`][s-c-redirect], [`AuthContext.tsx`][s-c-auth]. PRs [#19249][pr19249], [#19343][pr19343].

| State | What renders |
|---|---|
| Auth loading | "Loading..." |
| Signed out | Redirect to login, returning to the same install URL |
| Invalid `applicationId` or `installationId` | "The installation could not start. Check your access and try again." |
| Ready | Title **Install Discord**, "Use a Discord application dedicated to LibreChat.", **Continue** |
| Starting | **Continue** disabled; on success the browser goes to `discord.com/oauth2/authorize` (the client refuses any other origin or path) |
| Error (403, 404, 503, not configured, permission denied) | "The installation could not start. Check your access and try again." and **Continue** to retry |
| OpenID reauthentication needed | "Sign in again to continue this Discord installation." and **Login**; stores the resume target and goes to `/oauth/openid` |
| Resume route after sign-in | "Loading..." while it automatically repeats the connect; identity changed, missing or expired resume record goes to `/c/new` |
| Session storage unavailable | "The installation could not start. Check your access and try again." |

Screenshots: [`discord-install-reauthentication/before.png`][ev-reauth-before], [`after.png`][ev-reauth-after].

### 7.3 Install result: `/channels/discord/result`

[`DiscordResult.tsx`][s-c-result]. PRs [#19343][pr19343]. The heading receives focus on load.

| State | What renders |
|---|---|
| Auth loading | "Loading..." |
| Signed out | **Login** link that returns to the result page with its parameters (only recognized error codes are carried) |
| Connected, verifying | "Loading..." while listing servers |
| Connected, verified | "Discord server connected: `<name>`. You can manage this server in Settings under Account." |
| Connected, server not found or not active after a full listing | "This server is no longer connected or you no longer have access to it." |
| Connected, more pages | **Load more** until found |
| Listing error | "Could not load connected servers." with **Retry** |
| `discord_forbidden` | "You need permission to manage Discord installations. Contact a LibreChat administrator." |
| `discord_invalid_state` | "This authorization is no longer valid. Start a new installation from Settings." |
| `discord_application_changed`, `discord_not_configured` | "The Discord application configuration changed. Review it in Settings before trying again." |
| Any other failure (user cancelled, missing permissions, guild changed, provider error) | "The Discord installation did not finish. You can start a new authorization or return to LibreChat." |
| Always (signed in) | **Open connected accounts in Settings** (opens Settings > Account > connections), **Retry** (failed results with a valid destination), **Return to LibreChat** |

Reloading the page re-verifies against the server list. Screenshots: [`discord-first-run/before-cancel.png`][ev-fr-bc], [`after-cancel.png`][ev-fr-ac], [`before-complete.png`][ev-fr-bcomp], [`after-complete.png`][ev-fr-acomp].

### 7.4 Agent builder: Channels > Discord

[`Channels.tsx`][s-c-channels], [`ChannelsDialog.tsx`][s-c-channelsdialog], [`Binding.tsx`][s-c-binding], [`destination.ts`][s-c-destination], [`AgentPanel.tsx`][s-c-agentpanel]. PRs [#19344][pr19344] (directory API), [#19399][pr19399] (UI).

The **Discord** entry ("Connect the agent to a text channel in an installed Discord server.") appears in the channel library only when Discord is enabled, the agent is saved, and the user can list Discord applications. The binding dialog's title is "Discord channel link or ID".

| State | What renders |
|---|---|
| Off by default, unsaved agent, or no management access | No Discord entry in the library |
| Loading | "Loading..." in the status line |
| Bindings empty | "Channels assigned to this agent" and "No Discord channels are assigned to this agent." |
| Bindings listed | One link per binding, "`<server>` / #`<channel>`" (channel ID if the name was not cached); clicking fills the server and channel and shows **Remove assignment** |
| Bindings error | "Could not load this agent's channel assignments." with **Retry** |
| Bindings paginated | **Load more** |
| Server list error | "Could not load connected servers." with **Retry** |
| No active servers | Warning "Connect a Discord server in Settings before assigning this agent." with **Take me there**, which closes both dialogs and opens Settings > Account > connections, then restores focus to the builder trigger |
| Server picker | Searchable combobox "Discord server", items "`<name>` (`<applicationId>`)", disabled when there are no active servers or a write is running |
| Channel input | "Discord channel link or ID" with help "In Discord, right-click the text channel and choose Copy Channel Link."; disabled until a server is picked |
| Invalid input (not a snowflake, or a link to another server) | "Enter a channel ID or a channel link from the selected server." |
| Inspecting (250 ms debounce) | "Loading..."; action disabled |
| Inspect failed | "Could not inspect this channel. Check your access and try again." with **Retry** |
| Bound here | "This agent is assigned to this channel." and **Remove assignment** |
| Occupied by another agent | "This channel is occupied. To replace the assignment you must be able to share both agents. Otherwise, ask the current agent's owner to remove it." First press turns the button into **Confirm** |
| Free and viewable | "The bot can view this channel. You can assign this agent." and **Assign** |
| Bot cannot view, unsupported channel type, guild mismatch, Discord disabled or server disconnected | "Select a supported text channel and give the bot View Channel permission, including in channel overrides." with the action disabled |
| Write failed (stale revision, forbidden, outgoing share required) | "Could not save this assignment. Review the refreshed channel status before trying again." and the status refreshes |

Screenshots: live inspection [`02-bind-inspected.png`][ev-bind-inspected] and result [`02-bind-assigned.png`][ev-bind-assigned]; no screenshot of the empty, occupied or error states.

### 7.5 Discord consent page: `/channels/link#discord.<ticket>`

[`Link.tsx`][s-c-link], [`ChannelLinkRoute.tsx`][s-c-linkroute], [`browser.ts`][s-browser]. PR [#19337][pr19337]. Shares the Slack link page; Discord changes the copy and hides Slack-only details.

| State | What renders |
|---|---|
| Signed out | Existing route behavior: the ticket is kept in session storage (bounded by `ticketLifetimeMs`) and the user is sent to login |
| Checking | Existing "Checking this connection…" spinner |
| Pending | Steps (step 2 "Confirm in Discord"), title "Connect your account to Discord", "Discord will show the account label below privately so you can confirm it.", card **LibreChat account** with the label, **Link account** |
| Accepting | **Link account** disabled with a spinner |
| Accepted | Info "Return to the same Discord channel, run /link and select Confirm account." |
| Unusable (invalid, expired, used, revoked, unavailable, forbidden) | Title "This link can't be used", alert "This link has expired or was already used. Run /status in Discord to check your connection, or /link to start again.", **Go to LibreChat** |
| Network error on preview or accept | "Couldn't update the account link. Try again." and a retry button |
| Always | Footer "This links your account only in the Discord channel where you ran /link." |

No agent name, Discord IDs or Slack "Open Slack" button are shown for Discord. Screenshots: [`discord-browser-consent/before.png`][ev-bc-before], [`after-preview.png`][ev-bc-preview], [`after-accepted.png`][ev-bc-accepted].

### 7.6 Personal account links and disconnect

[`Links.tsx`][s-c-links], [`personal.ts`][s-personal]. PR [#19339][pr19339]. Settings > Account > **Your channel account links** (shared with Slack; Discord rows have a Discord icon and the name "Discord").

| State | What renders |
|---|---|
| Empty | Section hidden |
| Loading | "Checking this connection…" |
| Error | Error card "Couldn't update the account link. Try again." with **Retry** |
| Active | Destination "`<server>` / #`<channel>`", status "Active" (green dot) |
| Accepted, not yet confirmed in Discord | Destination and "Awaiting confirmation" |
| Unavailable (binding changed, agent access lost, Discord disabled, credentials unreadable, server disconnected, or the Discord user can no longer view the channel) | "Destination details unavailable" and "Unavailable"; still revocable |
| Expired | "Destination details unavailable", "Expired" |
| Revoked | "Destination details unavailable", "Revoked", no disconnect button |
| Disconnect | Icon button labelled "Disconnect `<channel>`" (or "Disconnect Discord"); dialog "Disconnect this account?", "You will need to link your account again to use this Discord connection.", **Disconnect** |
| Disconnect conflict | "The link or channel changed. Reload before continuing." |

Status text is screen-reader only; the dot color carries it visually. Screenshots: [`discord-personal-consent/before.png`][ev-pc-before], [`after-personal.png`][ev-pc-after]. Live: no personal link row existed on the test host ([`09-settings-account-connected.png`][ev-live-connected2]).

### 7.7 First-run guide

There is no separate wizard component. The first run is the sequence of the screens above, introduced in [#19343][pr19343]: the empty Settings section shows the OAuth redirect URL and portal instruction, **Add Discord application**, Slash commands, **Install Discord**, then the result page with Retry after a cancelled authorization and verification after reload, and the builder's **Take me there** recovery. The e2e scenario `discord-first-run.spec.ts` covers "configures an empty registry, retries a cancelled install and verifies the server after reload". The operator-facing guide is [`docs/discord-setup.md`][s-docs].

### 7.8 Admin and operator views

Administrators use the Settings section and the builder; there is no separate admin dashboard or per-guild configuration page. Operators have no UI: they use `librechat.yaml`, the Compose overlay, the gateway health and metrics endpoints, and logs ([§5](#health-and-metrics)).

### 7.9 Shared component change

`@librechat/client` `Button` gains an `alert-action` variant (underlined, current text color, no box) used for Retry and Take me there inside alerts ([`Button.tsx`][s-c-button], [#19399][pr19399]).

---

## 8. Testing and acceptance

### Unit and integration tests

Storage specs run each suite on both MongoMemoryServer (standalone) and MongoMemoryReplSet (replica set); the files marked "both" below declare both topologies. Counts are `it`/`test` call sites, not expanded cases.

| Area | Spec | Covers | Topologies |
|---|---|---|---|
| Config | [`discordConfig.spec.ts`][t-config] (6) | Absent Discord preserves the channels shape, whole policy is operator-only, concurrency override | n/a |
| Provider contracts | [`channelProvider.spec.ts`][t-dp-provider] (8), [`channelProvider.spec.ts`][t-ds-provider] (2), [`slackRoute.spec.ts`][t-slackroute] (29), [`slackDispatch.spec.ts`][t-slackdispatch] (22), [`channelAuthority.spec.ts`][t-chauth] (14) | Slack routes ignore Discord records; equal external IDs across providers stay independent | both (storage) |
| Applications | [`application.spec.ts`][t-application] (11) | Concurrent claims, resume with same token, rotation fences, erasure | both |
| Guilds | [`guild.spec.ts`][t-guild] (6) | Stale callback or cleanup cannot change a newer revision | both |
| Bindings | [`binding.spec.ts`][t-binding] (10) | Unpublished records ignored, stale grants after unbind, lease expiry, channel name persistence | both |
| OAuth flow state | [`flow.spec.ts`][t-flow] (2) | Single use, session binding | both |
| Directory | [`directory.spec.ts`][t-directory] (1) | Listing filters inactive owners and generations | both |
| Inbox | [`inbox.spec.ts`][t-inbox] (6) | Duplicate delivery and interrupted enqueue converge; quotas; lagging replica duplicate | both |
| Effects | [`effects.spec.ts`][t-effects] (7) | Expired workers cannot publish or reorder | both |
| Admission | [`admission.spec.ts`][t-admission] (1) | Manifest and binding resolution | both |
| Consent | [`consent.spec.ts`][t-consent] (7) | Issue, accept, confirm fences, registration change, erasure | both |
| DocumentDB | [`documentdb.spec.ts`][t-docdb] (24) | No `$$NOW` and other unsupported operators | n/a |
| REST client | [`client.spec.ts`][t-client] (37) | Application verification, permission math with overwrites, OAuth exchange, limits | n/a |
| Manifest and registration | [`manifest.spec.ts`][t-manifest] (5) | Fingerprints, plans, conflicts | n/a |
| Management HTTP | [`http.spec.ts`][t-http] (16), [`service.spec.ts`][t-service] (3) | Routes, cookies, callback, bindings with real storage | both |
| Ingress | [`ingress.spec.ts`][t-ingress] (7) | Dedicated token before ping, public ask within deadline with 250 ms reads, visibility replay | both |
| Webhook | [`webhook.spec.ts`][t-webhook] (8) | Delete-then-notice, attachments, mentions, 429 scopes, global pause | both |
| Worker | [`worker.spec.ts`][t-worker] (12) | ACK verification, early 404 retry, fallback without marker, discard, generation receipts | both |
| Ask | [`ask.spec.ts`][t-ask] (11), [`generation.spec.ts`][t-generation] (7), [`commands.spec.ts`][t-commands] (3), [`discordAsk.memory.spec.js`][t-memory] (2) | Option parsing, answer shaping, hand-off, memory opt-out | n/a |
| Gateway | [`app.spec.ts`][t-gw] (2) | Exact-byte relay, Discord-only auth, filtered upstream responses | n/a |
| Identity routes | [`identityHttp.spec.ts`][t-identity] (9) | Discord ticket routing, private label only, revision-fenced revoke | both |
| Client | [`Settings.spec.tsx`][t-c-settings] (6), [`Binding.spec.tsx`][t-c-binding] (4), [`destination.spec.ts`][t-c-destination] (2), [`DiscordInstall.spec.tsx`][t-c-install] (2), [`Link.spec.tsx`][t-c-link], [`Channels.spec.tsx`][t-c-channels] (3 Discord cases), [`context.spec.tsx`][t-c-context], [`privacy.spec.ts`][t-c-rum] | UI states listed in §7 | n/a |

### End-to-end (Playwright, mock backend)

| Spec | Scenario |
|---|---|
| [`discord-settings.spec.ts`][t-e2e-settings] | Configures the first app, registers commands, rotates credentials and disconnects a server |
| [`discord-first-run.spec.ts`][t-e2e-firstrun] | Empty registry, cancelled install retried, server verified after reload |
| [`discord-install-resume.spec.ts`][t-e2e-resume] | OpenID install recovery modes |
| [`discord-consent.spec.ts`][t-e2e-consent] | Consent shows only the private label and requires a separate Discord confirmation |
| [`discord-personal-consent.spec.ts`][t-e2e-personal] | Accepts a ticket and revokes it from Account settings |
| [`discord-builder-binding.spec.ts`][t-e2e-builder] | Keyboard recovery into Settings and managing an existing binding after reload |
| [`e2e/rum/privacy.spec.ts`][t-e2e-rum] | Credential bodies removed from telemetry for the Discord routes |
| [`e2e/discord/compose.mjs`][s-e2e-compose] with [`control.mjs`][s-e2e-control] | Renders release and source Compose configs and handles a signed PING through the real control handlers and MongoDB |

### Live acceptance

Recorded in `evidence/discord-live` [`ACCEPTANCE.md`][ev-acceptance] at `cde64ce`, verified 2026-12-05 on fleet-10600k against build `4877f35db`. That build predates the current top `49a907136f` and differs in 11 Discord files (+224/-12), including the binding `channelName` fix and an inbox duplicate fix.

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Install through LibreChat's OAuth flow | PASS | `discordguilds` active row "test" ([`01-db.txt`][ev-db], [`01-connected-servers.png`][ev-live-connected]) |
| 2 | Bind a channel to an agent | PASS | `#librechat` bound ([`02-bind.txt`][ev-bind]) |
| 3 | `/link` with browser consent and confirm, then `/status` | Not confirmed | No consent, conversation or delivery records and no log lines |
| 4 | `/ask` private | Not confirmed | |
| 5 | `/ask` public with one settled edit and `answer.md` | Not confirmed | |
| 6 | Revoke, then refused `/ask` | Not confirmed | |
| 7 | Signature rejection | PASS | 401 for unsigned, zero, malformed and wrong-app requests ([`07-reject.txt`][ev-reject]) |

The owner reported checks 3 to 6 as working, but the first run left no trace in the database or logs. A watched rerun (a worker tailing logs and querying `discordconsents`, `discordinboxes`, `conversations` after each step, plus Discord-side screenshots of ephemeral replies) is pending. Note that the acceptance file names collections such as `discordreceipts` and `discorddmcodes` that do not exist in this code; the relevant ones here are `discordconsents` and `discordinboxes`.

---

## 9. Known gaps and follow-ups

### Fixes not contained in the stack top

| PR | Missing commit | Effect at `49a907136f` |
|---|---|---|
| [#19252][pr19252] | `729cd59b13` "Allow disconnected Discord binding cleanup and check publication-time lease expiry" | Removing a binding uses `bindings.read`, which requires an active installation, so a manager cannot remove a binding after its server is disconnected. The head adds `bindings.recorded`. The lease publication time is read in parallel with the parent checks instead of after them. |
| [#19325][pr19325] | `2c534620f8` "Fence paused Discord confirmation helpers when consent ticket expires" | `finishDiscordConfirmation` advances `confirmationEpoch` only when the lease or receipt expired, not when activation matched zero rows because the consent itself expired. |
| [#19339][pr19339] | `0499fe33c5` and earlier ("Inject credential decryption into Discord personal links service", configurable concurrency test fixes) | [`personal.ts`][s-personal] imports `decryptCredential` directly instead of taking it as a dependency. |

These must be restacked into the upper links before merge or before the next live test.

### Unverified or missing behaviour

* Live `/link`, `/status`, `/ask` (both modes) and revoke are unconfirmed ([§8](#live-acceptance)).
* The gateway logs nothing for an accepted interaction or a non-exception refusal, which is why the first live run could not be traced.
* The setup doc omits that **Requires OAuth2 Code Grant** must be enabled.
* `botPermissions` defaults to `'0'`; bots get no permissions at install.
* Phase 2 keys `gateway.enabled` and `nativeReviews`, and the computed `missingNativePermissions`, are reserved and unused.
* There is no searchable channel picker; binding takes a pasted link or ID (the handoff defers a picker to phase 2).
* There is no mobile-specific design or test for any Discord screen.
* The stray global `/librechat` command on the test application should be removed manually.
* The Discord REST base is fixed to `https://discord.com/api/v10`.
* Registration assumes a single writer and a dedicated application.

### berry-13 follow-up issues

Filed by `reviewctl` on [berry-13/LibreChat](https://github.com/berry-13/LibreChat/issues):

| Issue | State | Upstream PR | Subject |
|---|---|---|---|
| [#520](https://github.com/berry-13/LibreChat/issues/520) | open | [#19249][pr19249] | Verify first Discord application setup from Settings |
| [#521](https://github.com/berry-13/LibreChat/issues/521) | open | [#19252][pr19252] | Verify builder management of Discord bindings |
| [#522](https://github.com/berry-13/LibreChat/issues/522) | open | [#19251][pr19251] | Verify guild listing and disconnect through Discord Settings |
| [#523](https://github.com/berry-13/LibreChat/issues/523) | open | [#19263][pr19263] | Discord phase 1 Settings registration and recovery |
| [#533](https://github.com/berry-13/LibreChat/issues/533) | open | [#19339][pr19339] | Bound Discord personal link listing with pagination |
| [#534](https://github.com/berry-13/LibreChat/issues/534) | open | [#19251][pr19251] | Batch revision-guarded Discord guild deletions during account erasure |
| [#515](https://github.com/berry-13/LibreChat/issues/515), [#516](https://github.com/berry-13/LibreChat/issues/516), [#517](https://github.com/berry-13/LibreChat/issues/517), [#526](https://github.com/berry-13/LibreChat/issues/526), [#528](https://github.com/berry-13/LibreChat/issues/528), [#529](https://github.com/berry-13/LibreChat/issues/529), [#530](https://github.com/berry-13/LibreChat/issues/530), [#531](https://github.com/berry-13/LibreChat/issues/531), [#535](https://github.com/berry-13/LibreChat/issues/535) | closed | #19224, #19230, #19242, #19325, #19246, #19344, #19256 | Test-timing, CI flake and server-readiness follow-ups raised while these PRs ran CI, not Discord behaviour |

#520 to #523 were opened when lower PRs deferred UI verification to later links; those links ([#19342][pr19342], [#19343][pr19343], [#19399][pr19399]) now contain the UI and e2e coverage, so the issues can likely be closed after checking. #533 and #534 are real open work.

### What could not be determined from the code

* Whether `/librechat` on the live application was registered by the experimental branch; the code only shows that branch defines it.
* The exact Discord-side message for failed interactions (Discord's text, not LibreChat's).
* Why the owner's first `/link`, `/ask` and revoke run left no trace.

---

## 10. Appendix: PR map and source index

Stack 19226, bottom to top. All PRs are open against `dev` as a chain.

| # | PR | Branch | Introduces |
|---|---|---|---|
| 1 | [#19224][pr19224] 🔌 Isolate Slack Channel Provider Contracts | `refactor/discord-provider-contracts` | Provider-tagged channel contracts; Slack paths skip other providers |
| 2 | [#19225][pr19225] 🪪 Scope Channel Identities and Consent by Provider | `refactor/discord-channel-identity` | `channelSnowflakeSchema`, provider-scoped identities |
| 3 | [#19228][pr19228] 🎛️ Add Operator Policy for Discord Channels | `feat/discord-channel-policy` | `discordChannelConfigSchema`, operator-only path |
| 4 | [#19230][pr19230] 🗄️ Reserve Discord Applications With Fenced Publication | `feat/discord-application-registry` | `discordapplications`, reservation, erasure |
| 5 | [#19239][pr19239] 🏰 Fence Discord Guild Installation and Revocation | `feat/discord-guild-installations` | `discordguilds`, generations, credential epochs |
| 6 | [#19240][pr19240] 🔗 Fence Discord Destination Bindings | `feat/discord-binding-authority` | `discordbindings` |
| 7 | [#19242][pr19242] 🪪 Verify Discord Application and Guild Identity | `feat/discord-provider-verification` | REST client, permission math |
| 8 | [#19246][pr19246] 🎟️ Bind Discord Installation State to Its Browser Session | `feat/discord-install-state` | `discordinstalls`, session storage |
| 9 | [#19249][pr19249] 🔑 Complete Discord Guild Installation Through OpenID and OAuth | `feat/discord-install-oauth` | OAuth routes, install page, RUM rule |
| 10 | [#19251][pr19251] 🗂️ Manage Discord Guild Installations | `feat/discord-installation-management` | Application and guild listing, disconnect |
| 11 | [#19252][pr19252] 🔗 Manage Discord Channel Bindings | `feat/discord-binding-management` | Binding API, database clock |
| 12 | [#19256][pr19256] 📥 Persist Discord Interaction Admissions | `feat/discord-interaction-inbox` | `discordinboxes`, quotas |
| 13 | [#19257][pr19257] ⏳ Order Discord Interaction Effects and Recover Private Replies | `feat/discord-interaction-effects` | Effects lanes and leases |
| 14 | [#19258][pr19258] ✉️ Accept Signed Discord Interactions | `feat/discord-signed-ingress` | Gateway Discord mode, control routes, signature verification |
| 15 | [#19263][pr19263] ⚔️ Register Discord Guild Slash Commands | `feat/discord-command-registration` | Manifest and reconciliation |
| 16 | [#19325][pr19325] 🎟️ Store Destination-Scoped Discord Account Consent | `feat/discord-consent-storage` | `discordconsents`, confirmation receipts |
| 17 | [#19331][pr19331] 💬 Execute Signed Discord Commands and Deliver Private Replies | `feat/discord-command-execution` | Worker, webhook client, `/link`, `/status` |
| 18 | [#19337][pr19337] 🔗 Accept Discord Account Linking in LibreChat | `feat/discord-browser-consent` | Browser consent page |
| 19 | [#19339][pr19339] 👤 Manage Personal Discord Connections in Account Settings | `feat/discord-personal-consent` | Personal links and revoke |
| 20 | [#19341][pr19341] 💬 Answer Signed Discord Questions With Linked Agents | `feat/discord-ask` | `/ask`, public visibility, memory and title policy |
| 21 | [#19342][pr19342] 🎛️ Manage Discord Applications and Servers in Settings | `feat/discord-application-settings` | Settings section |
| 22 | [#19343][pr19343] 🧭 Guide Discord Server Installation and Recovery | `feat/discord-first-run` | Result page, OAuth redirect guidance, setup doc |
| 23 | [#19344][pr19344] 🗂️ List Live Discord Bindings for an Agent | `feat/discord-agent-binding-directory` | Binding directory API, cached channel names |
| 24 | [#19399][pr19399] 🎯 Inspect and Manage Discord Bindings in the Agent Builder | `feat/discord-builder-binding` | Builder UI |
| 25 | [#19403][pr19403] 🐳 Add Signed Discord Deployment Overlay and Verification | `feat/discord-signed-deployment` | Compose overlays, Compose verification, CI |

Design notes used for intent: `~/discord-stack-notes/plan-v2.md`, `handoff-2026-12-02.md`, `report-2026-12-05.md` on fleet-10600k, and the plan branch [`design/discord-stack-plan`](https://github.com/berry-13/LibreChat/tree/design/discord-stack-plan).

<!-- PR links -->
[pr19224]: https://github.com/LibreChat-AI/LibreChat/pull/19224
[pr19225]: https://github.com/LibreChat-AI/LibreChat/pull/19225
[pr19228]: https://github.com/LibreChat-AI/LibreChat/pull/19228
[pr19230]: https://github.com/LibreChat-AI/LibreChat/pull/19230
[pr19239]: https://github.com/LibreChat-AI/LibreChat/pull/19239
[pr19240]: https://github.com/LibreChat-AI/LibreChat/pull/19240
[pr19242]: https://github.com/LibreChat-AI/LibreChat/pull/19242
[pr19246]: https://github.com/LibreChat-AI/LibreChat/pull/19246
[pr19249]: https://github.com/LibreChat-AI/LibreChat/pull/19249
[pr19251]: https://github.com/LibreChat-AI/LibreChat/pull/19251
[pr19252]: https://github.com/LibreChat-AI/LibreChat/pull/19252
[pr19256]: https://github.com/LibreChat-AI/LibreChat/pull/19256
[pr19257]: https://github.com/LibreChat-AI/LibreChat/pull/19257
[pr19258]: https://github.com/LibreChat-AI/LibreChat/pull/19258
[pr19263]: https://github.com/LibreChat-AI/LibreChat/pull/19263
[pr19325]: https://github.com/LibreChat-AI/LibreChat/pull/19325
[pr19331]: https://github.com/LibreChat-AI/LibreChat/pull/19331
[pr19337]: https://github.com/LibreChat-AI/LibreChat/pull/19337
[pr19339]: https://github.com/LibreChat-AI/LibreChat/pull/19339
[pr19341]: https://github.com/LibreChat-AI/LibreChat/pull/19341
[pr19342]: https://github.com/LibreChat-AI/LibreChat/pull/19342
[pr19343]: https://github.com/LibreChat-AI/LibreChat/pull/19343
[pr19344]: https://github.com/LibreChat-AI/LibreChat/pull/19344
[pr19399]: https://github.com/LibreChat-AI/LibreChat/pull/19399
[pr19403]: https://github.com/LibreChat-AI/LibreChat/pull/19403

<!-- Source at the stack top -->
[top]: https://github.com/LibreChat-AI/LibreChat/commit/49a907136f5a22b1e13391178d73c719938a4ee8
[s-config]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-provider/src/config.ts
[s-endpoints]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/endpoints/config/endpoints.ts
[s-envexample]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/.env.example
[s-docs]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/docs/discord-setup.md
[s-compose]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/docker-compose.discord.yml
[s-compose-build]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/docker-compose.discord-build.yml
[s-ci]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/.github/workflows/channel-gateway.yml
[s-e2e-compose]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/e2e/discord/compose.mjs
[s-e2e-control]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/e2e/discord/control.mjs
[s-gw-app]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/channel-gateway/src/discord/app.ts
[s-gw-config]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/channel-gateway/src/config.ts
[s-gw-http]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/channel-gateway/src/http.ts
[s-gw-main]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/channel-gateway/src/main.ts
[s-control]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/control.ts
[s-ingress]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/ingress.ts
[s-worker]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/worker.ts
[s-execution]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/execution.ts
[s-webhook]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/webhook.ts
[s-commands]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/commands.ts
[s-commandAuthority]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/commandAuthority.ts
[s-locale-api]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/locales/en.json
[s-ask]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/ask.ts
[s-generation]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/generation.ts
[s-http]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/http.ts
[s-service]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/service.ts
[s-runtime]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/runtime.ts
[s-client]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/client.ts
[s-registration]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/registration.ts
[s-manifest]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/manifest.ts
[s-browser]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/browser.ts
[s-personal]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/personal.ts
[s-identityHttp]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/identityHttp.ts
[s-workspaceRuntime]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/workspaceRuntime.ts
[s-titles]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/titles/generate.ts
[s-parsers]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/config/parsers.ts
[s-route]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/api/server/routes/discord.js
[s-route-channels]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/api/server/routes/channels.js
[s-DiscordControl]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/api/server/services/DiscordControl.js
[s-DiscordManagement]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/api/server/services/DiscordManagement.js
[s-Channels]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/api/server/services/Channels.js
[s-agents-route]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/api/server/routes/agents/index.js
[s-resume]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/api/server/controllers/agents/resume.js
[s-models]: https://github.com/LibreChat-AI/LibreChat/tree/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/models/discord
[s-methods]: https://github.com/LibreChat-AI/LibreChat/tree/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord
[s-m-admission]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/admission.ts
[s-m-application]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/application.ts
[s-m-authority]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/authority.ts
[s-m-binding]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/binding.ts
[s-m-clock]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/clock.ts
[s-m-confirmation]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/confirmation.ts
[s-m-consent]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/consent.ts
[s-m-effects]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/effects.ts
[s-m-flow]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/flow.ts
[s-m-guild]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/guild.ts
[s-m-inbox]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/inbox.ts
[s-m-pause]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/pause.ts
[s-m-session]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/session.ts
[s-m-erasure]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/channelErasure.ts
[s-c-discord]: https://github.com/LibreChat-AI/LibreChat/tree/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/Channels/discord
[s-c-settings]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/Channels/discord/Settings.tsx
[s-c-application]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/Channels/discord/Application.tsx
[s-c-commands]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/Channels/discord/Commands.tsx
[s-c-queries]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/Channels/discord/queries.ts
[s-c-binding]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/Channels/discord/Binding.tsx
[s-c-destination]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/Channels/discord/destination.ts
[s-c-install]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/routes/DiscordInstall.tsx
[s-c-result]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/routes/DiscordResult.tsx
[s-c-redirect]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/utils/redirect.ts
[s-c-auth]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/hooks/AuthContext.tsx
[s-c-link]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/Channels/Link.tsx
[s-c-linkroute]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/routes/ChannelLinkRoute.tsx
[s-c-links]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/Channels/Links.tsx
[s-c-channels]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/SidePanel/Agents/Channels.tsx
[s-c-channelsdialog]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/SidePanel/Agents/ChannelsDialog.tsx
[s-c-agentpanel]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/SidePanel/Agents/AgentPanel.tsx
[s-c-registry]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/Nav/Settings/registry.tsx
[s-c-context]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/Nav/Settings/context.tsx
[s-c-rum]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/lib/rum/privacy.ts
[s-c-button]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/client/src/components/Button.tsx

<!-- Tests at the stack top -->
[t-config]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-provider/specs/discordConfig.spec.ts
[t-dp-provider]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-provider/src/channelProvider.spec.ts
[t-ds-provider]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/channelProvider.spec.ts
[t-slackroute]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/slackRoute.spec.ts
[t-slackdispatch]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/slackDispatch.spec.ts
[t-chauth]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/channelAuthority.spec.ts
[t-application]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/application.spec.ts
[t-guild]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/guild.spec.ts
[t-binding]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/binding.spec.ts
[t-flow]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/flow.spec.ts
[t-directory]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/directory.spec.ts
[t-inbox]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/inbox.spec.ts
[t-effects]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/effects.spec.ts
[t-admission]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/admission.spec.ts
[t-consent]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/discord/consent.spec.ts
[t-docdb]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/data-schemas/src/methods/documentdb.spec.ts
[t-client]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/client.spec.ts
[t-manifest]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/manifest.spec.ts
[t-http]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/http.spec.ts
[t-service]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/service.spec.ts
[t-ingress]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/ingress.spec.ts
[t-webhook]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/webhook.spec.ts
[t-worker]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/worker.spec.ts
[t-ask]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/ask.spec.ts
[t-generation]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/generation.spec.ts
[t-commands]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/discord/commands.spec.ts
[t-memory]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/api/server/controllers/agents/__tests__/discordAsk.memory.spec.js
[t-gw]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/channel-gateway/src/discord/app.spec.ts
[t-identity]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/packages/api/src/channels/identityHttp.spec.ts
[t-c-settings]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/Channels/discord/Settings.spec.tsx
[t-c-binding]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/Channels/discord/Binding.spec.tsx
[t-c-destination]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/Channels/discord/destination.spec.ts
[t-c-install]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/routes/__tests__/DiscordInstall.spec.tsx
[t-c-link]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/Channels/Link.spec.tsx
[t-c-channels]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/SidePanel/Agents/__tests__/Channels.spec.tsx
[t-c-context]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/components/Nav/Settings/__tests__/context.spec.tsx
[t-c-rum]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/client/src/lib/rum/privacy.spec.ts
[t-e2e-settings]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/e2e/specs/mock/scenarios/discord-settings.spec.ts
[t-e2e-firstrun]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/e2e/specs/mock/scenarios/discord-first-run.spec.ts
[t-e2e-resume]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/e2e/specs/mock/scenarios/discord-install-resume.spec.ts
[t-e2e-consent]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/e2e/specs/mock/scenarios/discord-consent.spec.ts
[t-e2e-personal]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/e2e/specs/mock/scenarios/discord-personal-consent.spec.ts
[t-e2e-builder]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/e2e/specs/mock/scenarios/discord-builder-binding.spec.ts
[t-e2e-rum]: https://github.com/LibreChat-AI/LibreChat/blob/49a907136f5a22b1e13391178d73c719938a4ee8/e2e/rum/privacy.spec.ts

<!-- Evidence -->
[ev-p1]: https://github.com/berry-13/LibreChat/tree/723124e2f31a514308e0c4e6ef05fddff3cfb869
[ev-live]: https://github.com/berry-13/LibreChat/tree/cde64cefd496802a71758d2a70c68e37113b160c
[ev-acceptance]: https://github.com/berry-13/LibreChat/blob/cde64cefd496802a71758d2a70c68e37113b160c/ACCEPTANCE.md
[ev-reject]: https://github.com/berry-13/LibreChat/blob/cde64cefd496802a71758d2a70c68e37113b160c/ev/07-reject.txt
[ev-channels]: https://github.com/berry-13/LibreChat/blob/cde64cefd496802a71758d2a70c68e37113b160c/ev/10-discord-channels.txt
[ev-db]: https://github.com/berry-13/LibreChat/blob/cde64cefd496802a71758d2a70c68e37113b160c/ev/01-db.txt
[ev-bind]: https://github.com/berry-13/LibreChat/blob/cde64cefd496802a71758d2a70c68e37113b160c/ev/02-bind.txt
[ev-live-settings]: https://github.com/berry-13/LibreChat/blob/cde64cefd496802a71758d2a70c68e37113b160c/ev/01-settings-account.png
[ev-live-connected]: https://github.com/berry-13/LibreChat/blob/cde64cefd496802a71758d2a70c68e37113b160c/ev/01-connected-servers.png
[ev-live-connected2]: https://github.com/berry-13/LibreChat/blob/cde64cefd496802a71758d2a70c68e37113b160c/ev/09-settings-account-connected.png
[ev-bind-inspected]: https://github.com/berry-13/LibreChat/blob/cde64cefd496802a71758d2a70c68e37113b160c/ev/02-bind-inspected.png
[ev-bind-assigned]: https://github.com/berry-13/LibreChat/blob/cde64cefd496802a71758d2a70c68e37113b160c/ev/02-bind-assigned.png
[ev-appset-before]: https://github.com/berry-13/LibreChat/blob/723124e2f31a514308e0c4e6ef05fddff3cfb869/discord-application-settings/before.png
[ev-appset-after]: https://github.com/berry-13/LibreChat/blob/723124e2f31a514308e0c4e6ef05fddff3cfb869/discord-application-settings/after.png
[ev-reauth-before]: https://github.com/berry-13/LibreChat/blob/723124e2f31a514308e0c4e6ef05fddff3cfb869/discord-install-reauthentication/before.png
[ev-reauth-after]: https://github.com/berry-13/LibreChat/blob/723124e2f31a514308e0c4e6ef05fddff3cfb869/discord-install-reauthentication/after.png
[ev-fr-bc]: https://github.com/berry-13/LibreChat/blob/723124e2f31a514308e0c4e6ef05fddff3cfb869/discord-first-run/before-cancel.png
[ev-fr-ac]: https://github.com/berry-13/LibreChat/blob/723124e2f31a514308e0c4e6ef05fddff3cfb869/discord-first-run/after-cancel.png
[ev-fr-bcomp]: https://github.com/berry-13/LibreChat/blob/723124e2f31a514308e0c4e6ef05fddff3cfb869/discord-first-run/before-complete.png
[ev-fr-acomp]: https://github.com/berry-13/LibreChat/blob/723124e2f31a514308e0c4e6ef05fddff3cfb869/discord-first-run/after-complete.png
[ev-bc-before]: https://github.com/berry-13/LibreChat/blob/723124e2f31a514308e0c4e6ef05fddff3cfb869/discord-browser-consent/before.png
[ev-bc-preview]: https://github.com/berry-13/LibreChat/blob/723124e2f31a514308e0c4e6ef05fddff3cfb869/discord-browser-consent/after-preview.png
[ev-bc-accepted]: https://github.com/berry-13/LibreChat/blob/723124e2f31a514308e0c4e6ef05fddff3cfb869/discord-browser-consent/after-accepted.png
[ev-pc-before]: https://github.com/berry-13/LibreChat/blob/723124e2f31a514308e0c4e6ef05fddff3cfb869/discord-personal-consent/before.png
[ev-pc-after]: https://github.com/berry-13/LibreChat/blob/723124e2f31a514308e0c4e6ef05fddff3cfb869/discord-personal-consent/after-personal.png
