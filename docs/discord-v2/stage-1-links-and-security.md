# Stage 0 remainder and Stage 1: provider links and the security core

Stack `discord-v2`, based on `feat/discord-signed-deployment`. Twelve links, bottom to top.

| # | PR | Branch | Kind | Content |
| --- | --- | --- | --- | --- |
| 1 | #19655 | `feat/discord-decision-telemetry` | backend | Structured ingress, worker and delivery decision logs; Prometheus series; gateway `traceparent` |
| 2 | #19656 | `feat/discord-key-hierarchy` | backend | HKDF-SHA256 subkeys, `v4:` envelopes with AAD, `v3:` dual reader, previous-key reader |
| 3 | #19657 | `fix/discord-erasure-batches` | backend | Batched, revision-guarded guild erasure (berry-13/LibreChat#534) |
| 4 | #19660 | `feat/channel-link-storage` | backend | Provider link contracts, paginated and bounded link storage (berry-13/LibreChat#533) |
| 5 | #19661 | `feat/channel-provider-links-api` | backend | `/api/channels/links/summary`, paginated `/:provider`, fenced single and bulk revoke |
| 6 | #19662 | `feat/discord-management-guard` | backend | Per-user management rate limits, provider metadata cache, app-ID squatting regression |
| 7 | #19663 | `feat/channel-provider-links-ui` | frontend | Provider summary rows and the Manage dialog for Slack and Discord |
| 8 | #19664 | `feat/discord-link-proof-storage` | backend | Linking config, actor handle, proof state storage, proof election, PIN attempt fence |
| 9 | #19665 | `feat/discord-identity-exchange` | backend | Identify-only PKCE authorize URL and code exchange in the provider client |
| 10 | #19666 | `feat/discord-link-oauth-proof` | backend | OAuth identity proof on accept and callback; the Discord confirm button is removed |
| 11 | #19667 | `feat/discord-link-oauth-ui` | frontend | Consent page for the OAuth proof and the link result page |
| 12 | #19671 | `feat/discord-link-modal-pin` | full stack | Mutual-proof modal fallback: signed components, synchronous modal, PIN verification, code display |

GitHub stack: https://github.com/LibreChat-AI/LibreChat/stack/19669

Differences from the first draft of this document, as built: the modal submit reuses the `confirm`
command name instead of a new `pin` command; PIN attempts are a set of counted interaction ids
(`pinEvents`), so retries never consume an attempt; the authorize URL sets no `prompt`, so a first
time user can consent; link counts in Settings are labelled connections; bulk revoke reads its
complete snapshot (up to 10,000 rows) before the first write.

## 1. Decision telemetry (link 1)

Three log events, each a fixed set of typed fields. No actor, guild or channel identifiers, no
prompt, token, label or free text.

| Event | Fields |
| --- | --- |
| `discord.ingress.decision` | `correlationId` (interaction id), `applicationId`, `path` (`ping`, `fast`, `durable`, `refused`), `command`, `outcome` (`accepted`, `duplicate`, `refused`), `reason`, `httpStatus`, `latencyMs`, `traceId` |
| `discord.worker.decision` | `correlationId`, `applicationId`, `command`, `stage`, `outcome` (`prepared`, `delivered`, `deferred`, `discarded`, `handoff`), `reason`, `attempts`, `lagMs` |
| `discord.delivery.outcome` | `correlationId`, `applicationId`, `command`, `route`, `attempts`, `bucketWaitMs`, `httpStatus`, `outcome` (`ok`, `retry`, `discard`), `reason` |

Metrics: `discord_ingress_requests_total{path, command, outcome, http_status}`,
`discord_ingress_latency_seconds{path}`, `discord_worker_queue_lag_seconds`,
`discord_worker_active_leases`, `discord_delivery_outcomes_total{route, outcome, http_status}`,
`discord_pacer_ratelimit_waits_total{scope}`,
`discord_pacer_invalid_requests_total{applicationId, status}`. `discord_pacer_circuit_open` arrives
with the pacer in Stage 2.

The gateway creates a W3C `traceparent` per relayed interaction and sends it on the relay and the
ACK marker; the API logs only the trace id.

## 2. Key hierarchy (link 2)

`packages/api/src/channels/discord/keys.ts`. The caller supplies the keys; the module reads no
environment.

```ts
type Purpose = 'cred' | 'inbox' | 'route' | 'component';

createDiscordKeyring(deps: {
  current: () => string | undefined;      // CREDS_KEY, 64 hex
  previous?: () => string | undefined;    // CREDS_KEY_PREVIOUS, 64 hex, optional
  legacy: (value: string) => Promise<string>; // decryptCredential, reads v3: and older
}): {
  seal(purpose: 'cred' | 'inbox', plaintext: string, aad: string): string;
  open(purpose: 'cred' | 'inbox', value: string, aad: string): Promise<string>;
  mac(purpose: 'route' | 'component', data: string): Buffer;
  verify(purpose: 'route' | 'component', data: string, mac: Buffer): boolean;
};
```

* Subkey: `HKDF-SHA256(ikm = key bytes, salt = 32 zero bytes, info, 32)` with `info`
  `librechat:discord:<purpose>:v1`.
* Key id: first 8 bytes of `HKDF(info = 'librechat:discord:kid:v1')`, base64url. It names the
  master key, not the subkey.
* Envelope: `v4:<kid>:<iv>:<tag>:<ciphertext>`, base64url parts, AES-256-GCM, 12-byte random IV.
* GCM additional data: `v4|<purpose>|<kid>|<aad>`, so a ciphertext cannot be moved between
  purposes, keys or records.
* AAD: credentials use `tenantId|applicationId|generation`; inbox payloads and replies use
  `applicationId|eventId`.
* `open` on a `v4:` value picks the key by `kid` among current and previous; an unknown `kid` or a
  failed tag throws a coded error. Any other value goes to `legacy` (phase 1 `v3:` rows). New
  writes are always `v4:`. A `v3:` credential is rewritten as `v4:` the next time it is saved.
* `verify` accepts a MAC made with the current or the previous key (constant-time compare).

Rotation: set `CREDS_KEY_PREVIOUS` to the old key and `CREDS_KEY` to the new one. Reads keep
working; writes use the new key. Remove the previous key after credentials were re-saved and the
inbox retention window passed.

Stage 1 wiring: bot token and client secret (service, personal links, registration), inbox payload
and reply (ingress, worker), component signatures (link 9). Routing keys (`actorKey`, `channelKey`)
stay on the phase 1 derivation until the job plane in Stage 2.

## 3. Management guard (link 3)

Config (`endpoints.agents.channels.discord`):

```yaml
management:
  readsPerMinute: 15      # inspect and personal link reads, per user; 0 disables
  writesPerMinute: 30     # management mutations, per administrator; 0 disables
  metadataCacheMs: 45000  # provider read cache, 0 to 60000; 0 disables
```

* Limiters are built with the existing `createLimiter` factory and keyed by tenant and user id, not
  by IP. Reads: `GET /agents/:id/binding?inspect=true`, `GET /api/channels/links/:provider`.
  Writes: every `PUT`, `POST` and `DELETE` under `/api/channels/discord` that requires JWT.
  A limited request answers 429 with `{ error: { code: 'rate_limited' } }`.
* The metadata cache wraps the provider client's read-only lookups (application, bot user, guild,
  channel, member, roles), keyed by application id, credential epoch and route. Entries hold
  Discord metadata only, never tokens. A mutation that depends on the answer (assign, replace,
  install finish, configure) always bypasses the cache.
* Regression: `PUT /apps` with a token that Discord rejects, or a token for another application,
  writes no `discordapplications` row, on both topologies.

## 4. Batched guild erasure (link 4)

`eraseChannelPersistenceForUser` reads owned guild rows in batches of `erasureBatchSize`, purges the
dependent consents of the whole batch, then deletes the batch with one `deleteMany` whose filter is
an `$or` of exact `(_id, generation, revision)` triples. A row whose revision moved since the read
is not deleted by that batch and is picked up again by the next read, so the stale-snapshot fence
is unchanged. Consent purges use the same batch shape. Binding slot revisions are preserved exactly
as today.

## 5. Provider links API (link 5)

Mounted next to the existing routes in `api/server/routes/channels-identity.js`. The legacy
`GET /api/channels/links` and `DELETE /api/channels/links/:linkId` stay for clients that have not
reloaded.

```ts
type ChannelLinkProvider = 'slack' | 'discord';
type ChannelLinkState = 'active' | 'pending' | 'unavailable' | 'expired' | 'revoked';
type ChannelLinkReason =
  | 'awaiting_confirmation' | 'binding_changed' | 'access_revoked'
  | 'server_disconnected' | 'provider_disabled' | 'unknown';

interface ChannelProviderSummary {
  provider: ChannelLinkProvider;
  activeCount: number;
  attentionCount: number;
  totalCount: number;
  status: 'active' | 'attention' | 'inactive';
}
interface ChannelProviderLink {
  linkId: string;
  revision: string;
  scopeType: 'guild' | 'channel' | 'dm' | 'agent';
  workspaceName?: string;
  channelName?: string;
  agentId?: string;       // Slack: the linked agent, so the client can show its name
  actorHandle?: string;
  state: ChannelLinkState;
  reason?: ChannelLinkReason;
  lastUsedAtMs?: number;
  expiresAtMs: number;
}
```

| Endpoint | Request | Success | Failures |
| --- | --- | --- | --- |
| `GET /api/channels/links/summary` | | `{ providers: ChannelProviderSummary[] }`, only providers with at least one row | 503 |
| `GET /api/channels/links/:provider?cursor=&limit=` | `limit` 1 to 50, default `links.pageSize` (20) | `{ provider, items, nextCursor }` | 400 bad cursor, 404 unknown provider, 429, 503 |
| `DELETE /api/channels/links/:provider/:linkId` | `{ revision }` | `{ provider, linkId, state: 'revoked', revision }` | 409 `changed`, 404, 503 |
| `DELETE /api/channels/links/:provider` | `{ expectedActiveCount }` | `{ provider, revokedCount }` | 409 `changed` with `{ activeCount }`, 404, 503 |

New endpoints return a plain value on success and an HTTP status with `{ error: { code } }` on an
expected failure. They do not use the `{ ok: false }` 200 envelope of the legacy routes.

Semantics:

* Summary is database-only and bounded by `links.summaryScanLimit` (200) rows per provider. Discord
  attention counts active rows whose binding slot revision moved or whose installation is no longer
  active. Agent access and Discord-side visibility are evaluated only in the page listing.
* The Discord page is a keyset page over `discordconsents` by `_id` under
  `{ tenantId, userId, _id }`. Destination names are resolved only for the rows of the page.
* Single revoke is the existing revision CAS and now returns the new revision.
* Bulk revoke snapshots the revocable ids (bounded), compares their count with
  `expectedActiveCount`, then revokes that id set with conditional writes. Rows created after the
  snapshot are not touched.
* Slack rows come from `channelidentities` through the existing identity service; `scopeType` is
  `agent`.

## 6. Provider links UI (link 6)

`Settings > Account > Connected channels`.

* Level 1: one row per provider from the summary: icon, name, count line ("3 servers linked" or
  "1 server needs attention"), a status pill with icon and text, and **Manage**. The section is
  hidden when the summary is empty.
* Level 2: `OGDialog` (`max-w-lg`; full width at 390 px). Header with icon, title and filter (shown
  above five rows). Rows: primary label, scope badge, expiry line, status pill with a
  `TooltipAnchor` reason for `unavailable`, and **Disconnect** with an inline confirmation state in
  the row (no stacked dialog). Footer: **Disconnect all** with an explicit inline confirmation when
  more than one link is active, and **Close**. **Load more** follows `nextCursor`.
* Mutations invalidate the provider page and the summary. A 409 refreshes both and shows the
  "changed" message. Focus returns to the Manage button on close.

## 7. Identity proof (links 7 to 10)

Config:

```yaml
linking:
  mode: oauth          # or modal_pin
  proofLifetimeMs: 300000
  pinAttempts: 5
```

### Consent states

```
empty -> pending -> staged -> accepted -> active
                                  \-> revoked (identity mismatch, PIN attempts exhausted, user revoke)
```

The phase 1 states are unchanged. What changes is who may move `accepted` to `active`:

| Mode | Proof that moves `accepted` to `active` |
| --- | --- |
| `oauth` | The browser that accepted completes Discord OAuth (`scope=identify`, PKCE S256) and Discord reports the same user id as the consent row's `actorId`. |
| `modal_pin` | The Discord account that ran `/link` submits, in a Discord modal, the PIN that only the accepting browser was shown. |

The phase 1 "Confirm account" button is removed in both modes: it let an attacker who got a victim
to accept the attacker's ticket finish the link from the attacker's Discord account.

Activation keeps the phase 1 election: a confirmation receipt on the application document (CAS),
finished by `finishDiscordConfirmation`, so it stays serialized with registration changes and
credential rotation. The storage method is generalized so the elector is either a worker lease
(modal submit) or a browser proof window (OAuth callback).

### OAuth proof

1. `/link` replies with one link button **Link with LibreChat** to `/channels/link#discord.<ticket>`.
   A second `/link` while the row is `accepted` issues a fresh ticket.
2. `POST /links/preview` returns the phase 1 preview plus `workspaceName`, `channelName`,
   `scopeType`, `actorHandle` and `authMode`. Names come from stored rows (guild name, cached
   channel name), only when the signed-in user may view the bound agent.
3. `POST /links/accept` moves the row to `accepted`, stores a proof row
   (`sha256(state)`, `sha256(nonce)`, user, tenant, browser session, application, ticket hash,
   consent revision, TTL), sets the signed flow cookie (carrying the PKCE verifier and nonce) and
   the CSRF cookie, and answers
   `{ provider: 'discord', nextStep: 'oauth_redirect', redirectUrl, revision }`.
4. `GET /api/channels/discord/oauth/callback` finds the link flow by `sha256(state)`, checks the
   cookie, CSRF, tenant, user and browser session exactly like the install callback, consumes the
   proof row (single use), exchanges the code in memory with the PKCE verifier, calls
   `GET /users/@me`, and drops the token.
5. `oauthUser.id === consent.actorId` and the agent is still viewable: elect and activate. A
   different Discord user: the consent row is revoked and the browser lands on
   `/channels/link/result?provider=discord&error=identity_mismatch`.

A user without a bindable browser session (cookie-only OpenID) gets `409 reauthenticate`; the page
keeps the ticket through sign-in with the existing mechanism and the row stays `pending`.

### Modal PIN

1. `/link` replies with **1. Open LibreChat** (link) and **2. Enter Code** (button, `custom_id`
   `lc1:pin:<expiry>:<mac>`).
2. Preview shows the initiating Discord handle, server and scope. Accept answers
   `{ nextStep: 'modal_pin', pin, revision }`. The PIN is six characters from a 32-symbol alphabet,
   derived as `HMAC(k_component, 'pin' | ticketHash | acceptedFrom | userId)`; it is never stored.
3. Pressing **2. Enter Code** is answered synchronously with a modal (`type: 9`). The MAC covers
   kind, application, guild, channel, actor and expiry, so another member cannot open it and it
   needs no database read.
4. The modal submit is admitted like a command (`type: 5`, ephemeral), requires the ACK check, and
   is executed by the worker: count the attempt (conditional `$inc`, once per event), compare in
   constant time, elect and activate. After `pinAttempts` failures the row is revoked.

### Component signatures

`custom_id = lc1:<kind>:<expiry base36 seconds>:<base64url HMAC-SHA256(k_component, data)>` where
`data = kind | applicationId | guildId | channelId | actorId | expiry`. Verified with the current or
previous key. The gateway's allowed upstream responses grow from `type 1 | 5` to
`type 1 | 4 (ephemeral text) | 5 | 9 (one text input)`, each with a strict shape.

### Red-team tests

* OAuth callback with another Discord user id: no activation, row revoked.
* Callback replay, callback without the cookie, with another LibreChat user, with another tenant.
* Modal submit or button press by another Discord member; expired `custom_id`; wrong PIN up to the
  limit; PIN from a previous ticket.
* The removed confirm button no longer activates anything.
* `v4:` ciphertext moved to another application or event fails to open; previous-key read works;
  `v3:` rows still open.
