# Discord stack: triage of the phase 2 reviews

Inputs: Claude Fable 5.2 (`F1` to `F21`, /home/fleet/.cache/discord-review/report.md) and
Gemini Neon xhigh (`N1` to `N13`, neon-report.md), both read against the five phase 1 branches
(base `6f87ba2f45`). Each finding was checked against the code; duplicates are merged into one
row. Verdicts: **VALID**, **PARTLY VALID** (the defect exists but narrower than stated, or the
recommended fix is not the right one), **WRONG** (the code or the provider already does what
the finding asks).

Counts: 34 reviewer findings (21 Fable, 13 Neon), several bundling two or three defects, give
45 rows after splitting and merging duplicates: 36 VALID, 6 PARTLY VALID, 3 WRONG.

## The `iss` question

Both reviews assumed Discord may not send `iss` on the authorization redirect. It does, and says
so:

- The OAuth2 page ("Issuer Identification") states that every authorization response Discord
  redirects to `redirect_uri` includes `iss=https://discord.com` (RFC 9207). The authorization
  code example is `?code=...&state=...&iss=https%3A%2F%2Fdiscord.com`.
- `https://discord.com/.well-known/openid-configuration` and
  `https://discord.com/.well-known/oauth-authorization-server` both return
  `"issuer": "https://discord.com"` and `"authorization_response_iss_parameter_supported": true`
  (fetched 2026-12-09).
- RFC 9207 section 2.4: clients MUST reject authorization responses without `iss` from an
  authorization server that supports it.

So the strict check stays, in the identify exchange and in guild install on dev. Accepting a
missing `iss` would weaken mix-up protection against a server that advertises it. Row 1 is
WRONG and no code changes.

## New stack (PRs)

| # | Link | Carries |
|---|---|---|
| 1 | #19883 Register Discord through the Channels descriptor | Lia's #19258 point |
| 2 | #19884 Decision telemetry and batched erasure | #19655, #19657 |
| 3 | #19885 Derived keys, management limits, metadata cache | #19656, #19662 |
| 4 | #19886 Provider link storage and API | #19660, #19661 |
| 5 | #19887 Provider links in Settings | #19663 |
| 6 | #19888 Identity proof storage and the identify exchange | #19664, #19665 |
| 7 | #19889 OAuth proof and the browser flow | #19666, #19667 |
| 8 | #19890 Mutual-proof code (`modal_pin`) | #19671 |

## Findings

| # | Source | Finding | Verdict | Evidence | Handling |
|---|---|---|---|---|---|
| 1 | F1, N(L4) | OAuth proof and guild install require `iss` | WRONG | Discord documents and advertises `iss` (above) | No change |
| 2 | F10, N3 | `askOwner` renamed to `sender` inside the persisted inbox payload and saved reply | VALID | `worker.ts` parses only `sender`; non-strict `z.object` drops `askOwner` from a phase 1 row, so the admission-time pin and the stop of a running generation are lost | L1: the stored key stays `askOwner` in both directions; only the code name is `sender` |
| 3 | F2 | A key the pod cannot read discards the queued interaction | VALID | `worker.ts` shares one catch for `keys.open` and malformed payloads and calls `discard()` | L3: `unknown_key` and `key_unavailable` defer with backoff until expiry; only tampered or malformed rows are discarded |
| 4 | F3, N2 | `v3:` legacy read is unauthenticated; with `CREDS_KEY_PREVIOUS` set every `v3:` value is read with it | PARTLY VALID | Wrong-key AES-CTR yields garbage silently. The downgrade needs database write access, which already controls bindings and consents | L3: a `v3:` value is tried with the current, then the previous key, and accepted only if it decodes to a valid value for its purpose; otherwise `tampered`. Residual downgrade documented |
| 5 | N2 | Malformed `CREDS_KEY_PREVIOUS` is treated as absent | VALID | `keys.ts` `master()` returns null | L3: a set but malformed previous key makes reads fail with `key_unavailable` |
| 6 | N2 | `discordInboxScope` omits the tenant | PARTLY VALID | Application ids are unique per deployment; binding the tenant costs nothing before `v4:` ships | L3: the inbox scope binds the tenant |
| 7 | F4, N2 | Inbox fingerprints use the raw `CREDS_KEY`; rotation turns a redelivery into a 409 | VALID | `ingress.ts` passes `Buffer.from(CREDS_KEY)` to the inbox storage | L3: the inbox compares a duplicate against fingerprints under the current and the previous key. The unused `route` MAC purpose is removed |
| 8 | F4, N2 | `/ask` turn id derives from the raw key; a retry across rotation starts a second conversation | VALID | `discordAskTurn` HMACs with `CREDS_KEY` | L3: the turn id is a domain-separated SHA-256 of application and interaction id (the chat controller scopes it to the owner), stable across rotation |
| 9 | F4 | Pending `/link` tickets die on rotation | WRONG | The stored `ticketHash` is a plain SHA-256 of the token; the key only derives the token, so an issued ticket survives rotation | No change |
| 10 | F4 | Rotation runbook breaks every non-Discord credential | VALID | Only Discord data has a previous-key reader | L3: the runbook opens with that warning |
| 11 | N1 | Runbook re-save bumps `revision` and `credentialEpoch`, so admission and consent reject every command until commands are re-registered | VALID | `application.configure` always writes a new revision | L3: a save that keeps the credentials and the verified application re-seals the envelopes in place (compare-and-set on the stored ciphertext), leaving revision and epoch untouched |
| 12 | N4 | Redis outage turns the Discord limiters into 500s, including Slack `GET /links` | VALID | `limits.ts` has no `passOnStoreError` | L3: limiters pass on a store error, as they already do on an unreadable config |
| 13 | F6, N4 | Link routes without limits: preview, accept, summary, revoke, revoke-all | VALID | `channels-identity.js` mounts no limiter on them | L4: summary behind reads, revoke and revoke-all behind writes. L7: accept behind writes, preview behind reads |
| 14 | N4 | Replayed accept inserts a new `DiscordProof` per call | VALID | `proofs.start` always inserts | L6: starting a proof replaces the user's open proof for that ticket |
| 15 | F6, N7 | `revokeAll` runs up to 10,000 serial Slack transactions | VALID | `identity.ts` revokes row by row | L4: Slack rows are revoked one transaction per channel instead of one per link; the snapshot cap is the new `channels.links.snapshotLimit` (default 10,000) |
| 16 | F5, F15 | Failing Discord lookups are not cached and identical lookups are not deduplicated | VALID | `client.ts` `lookup` caches only parsed successes | L3: refusals (401/403/404) are cached briefly, a 429 pauses lookups for that token until `retry-after`, and concurrent identical lookups share one request |
| 17 | F14, N7 | `personal.ts` reads binding, access, guild, application and settings per row, twice | VALID | `project()` plus `grant()` | L4: one binding read and one access check per row, guild and access memoized per page, settings read once |
| 18 | N7 | Reread turns a row shifted onto the page into `unavailable`; access checked before server state | VALID | `resolve()` maps every reread row | L4: only rows of the first read are projected; a disconnected server is reported before access |
| 19 | N8 | `?limit=50` bypasses `channels.links.pageSize` | VALID | `handlers.ts` takes the query limit as is | L4: the query limit is clamped to the configured page size |
| 20 | N8 | Manage dialog shows the generic error for a 429 page read | VALID | `Manage.tsx` renders `com_ui_channel_link_error` | L5: the page error uses `failureLabel` |
| 21 | N9, DESIGN open 3 | `browserRoute` turns every exception into a silent 503 | VALID (pre-existing on dev, file touched by L4) | `identityHttp.ts` catch without logging | L4: the route logs `getSafeErrorMetadata` before answering 503 |
| 22 | N9 | Worker records `deferred` before the defer write lands; `bucketWaitMs` is always 0 | PARTLY VALID | The decision is reported even when the write throws; `bucketWaitMs` has no source | L2: decisions are set after the storage call; the unused `bucketWaitMs` field is dropped |
| 23 | N9 | Gateway header and content-type refusals are not counted | VALID | `app.ts` returns before `relayed()` | L2: those refusals are recorded like the others |
| 24 | F11 | `discord_pacer_invalid_requests_total` labelled by application | PARTLY VALID | Applications are admin-registered, so bounded; Discord's invalid-request ban is per IP, so the label adds no signal | L2: the label is dropped |
| 25 | F12 | Discord read limiter now throttles the legacy `GET /links` | PARTLY VALID | The legacy list does fan out to Discord for every user; the limit is per user and generous | Kept, with row 12's store fallback |
| 26 | F13 | One provider's failure turns the whole summary into 503 | VALID | `Promise.all` in `handlers.ts` | L4: providers are summarized independently; a failing one is logged and left out |
| 27 | F14, N11 | Summary scans up to 10,000 rows; `tally` undercounts attention above the cap | PARTLY VALID | Scan is bounded but heavy; above `linkSnapshotCap` the count is a lower bound | Summary is limited (row 13); rows past the cap are counted as needing attention, never as healthy |
| 28 | F16 | `{tenantId, userId}` indexes replaced; old index stays | VALID | models | Noted in the L4 PR |
| 29 | F17 | The code button answers before admission | VALID (note) | Stateless, MAC-bound reply | Stated in the L8 PR; phase 1 buttons answer "expired" |
| 30 | F18 | API on L8 with an older gateway fails on types 4 and 9 | VALID | `app.ts` `ack.parse` | L8: deploy order (gateway first) in the setup guide |
| 31 | F19 | `modal_pin` relayed-code phishing | VALID (residual) | Social, not a code path | L8: documented next to the mode switch |
| 32 | F20 | L2 docs alert on `path="fast"`, which exists only with the code button | VALID | `docs/discord-setup.md` | The fast-path alert moves to L8 |
| 33 | F21, N12 | Untyped CJS registration; no check that a registration's name matches its links provider | VALID | `DiscordControl.js` literal | L1: a typed `createDiscordRegistration` in `packages/api`. L4: handlers refuse a mismatched registration |
| 34 | F8, N12 | L4 ships an inert `linking` config and an unused `link` hook | VALID | `config.ts`, `runtime.ts` | Both move to L7, where they are used |
| 35 | N12 | `page` limiter added in L2 before L3 uses it | VALID | `limits.ts` | Moves to L4 |
| 36 | N6 | PIN attempt off by one on the final try | VALID | `attempt()` returns `counted` for attempt `max`, the reply says try again, the next try revokes | L6: `attempt()` reports the final attempt; L8: a wrong final code revokes the ticket and says so |
| 37 | F7, N5 | Cancelled or failed OAuth proof strands the consent in `accepted` | VALID | Idempotent accept matches only `acceptedFrom`; the page renders no action for `accepted` | L6: the accepting user may restart from the current accepted revision. L7: the page offers "Continue with Discord" for an accepted ticket, and the result page offers a retry |
| 38 | N5 | Shared `/oauth/callback` sends cookie-less link callbacks to the guild-install result page, and to `/oauth/error` while Discord is disabled | VALID | `http.ts` falls through when `linkHttp.callback` finds no cookie | L7: link states carry a marker; a marked callback always lands on the link result page |
| 39 | N10 | The code button opens the modal while the mode is `oauth` | VALID | `ingress.ts` opens it from the signed id alone | L8: the button answers "expired" unless the mode is `modal_pin` |
| 40 | N10 | Re-authentication remembers the ticket owner only for OpenID | VALID | `ChannelLinkRoute.tsx` | L7: the owner is remembered for every provider, so a different account never inherits the ticket |
| 41 | N11 | `finishRegistration` leaves the new consent fields set | VALID | `application.ts` unsets two fields | L6: it unsets the shared `cleared` set |
| 42 | N11 | `SlackWorkspace` has no `{tenantId, teamId}` index | VALID | models | L4: index added |
| 43 | N11 | `tally` uses `null` while other sweeps match `[null, '']` | WRONG | Consent rows are written with `tenant() ?? null` in the same module | No change |
| 44 | N13 | Client-side filter says "No results" while more pages exist | VALID | `Manage.tsx` | L5: the empty filter result says only loaded links were searched |
| 45 | F9, N13 | Links 2, 3 and 5 exceed the size threshold | VALID | 51/43/53 files | Split into eight links (table above) |

## Findings raised while the PRs were open

Local cross-family reviews (`reviewctl review`) and Codex rounds on the PRs found the following; each was checked against the code and handled in the link that owns the code.

| PR | Finding | Verdict | Handling |
|---|---|---|---|
| #19884 | A lost lease still reported a discarded, prepared, deferred or finished decision | VALID | Every fenced write goes through one helper; a write that matched nothing reports no decision |
| #19885 | New management guards changed behavior by default (AGENTS.md) | VALID | Reads, writes and metadata cache default to 0; the guide shows how to opt in |
| #19885 | Fingerprints written with the raw key before the upgrade (current or previous) | VALID | Raw current and previous keys are read-only legacy routing candidates |
| #19885 | A legacy queued `/ask` would get a new turn id | VALID | Jobs whose payload predates `v4:` keep the raw-key turn derivation |
| #19885 | Routing-key changes split queue limits and lanes for pending rows | VALID | Rotation and upgrade both stop the gateway and drain the queue first |
| #19885 | Pre-`v3:` credentials cannot use the previous key | WRONG | Discord only ever wrote `v3:` (default since #16996) |
| #19886 | Authority not re-checked after the Discord lookup | VALID, then reported again on the fixed head | Fresh per-page re-check after the lookups; the repeat report was disproved |
| #19886 | Backend capability without a frontend entry point | ACCEPTED | The entry point is #19887, stacked directly on it |
| #19886 | Bulk snapshot cap not configurable | VALID | `channels.links.snapshotLimit` |
| #19887 | Revocation re-enabled with a stale revision after a failed reread; dialog could not close; focus moved away from a newly opened confirmation; Disconnect all used a stale count | VALID | Write controls lock on a failed read or summary, Close stays available, focus stays on the confirmation the user opened |
| #19888 | Concurrent proof starts could leave two open states; a retried final PIN attempt was not final | VALID | Atomic upsert on a unique tenant, user and ticket key; a repeat of the final attempt reports `last` |
| #19889 | Resume tests mocked the link page; Back from Discord left the page unable to retry | VALID | Real page with only the identity API mocked; `pageshow` restore clears the redirect state |
