# Stage 2: edge verification, fast path, job plane and pacer

Design only. Four pull requests on top of the Stage 1 stack. Exit criteria from the plan: fast-path
`/status` and `/link` p95 under 150 ms, no `E11000` quota storms under load, no invalid-request
leak on a revoked token.

## What Stage 1 leaves in place

* Every interaction is relayed to the API, verified there, written to `discordinboxes` and answered
  with a deferred `type: 5`. The gateway then polls `POST /control/work` in a loop.
* Server time is read by writing `$currentDate` to a `discordClocks` document.
* Quotas reserve a random free slot number under partial unique indexes and retry on `E11000`.
* Outbound calls go through `webhook.ts` (interaction webhooks) and `client.ts` (REST) with a
  global pause document for global 429s and no per-bucket tracking.
* Stage 1 already added: decision logs and metrics, the key hierarchy (with unused `k_route`), the
  synchronous `type: 4` and `type: 9` response shapes in the gateway, and the metadata cache.

## PR 1: signed public-key manifest and edge verification

**Goal:** forged, stale or oversized traffic never reaches the API, and `PING` is answered at the
edge.

API: `GET /api/channels/discord/control/pubkeys` (gateway bearer token) returns

```ts
interface DiscordKeyManifest {
  version: 1;
  issuedAtMs: number;
  expiresAtMs: number;            // issuedAtMs + ingress.manifestTtlMs (default 60 s)
  applications: Array<{
    applicationId: string;
    verifyKey: string;            // 64 hex, Discord's verify_key
    enabled: boolean;             // published, owner active, Discord enabled
    maxBodyBytes: number;
  }>;
  signature: string;              // HMAC-SHA256(k_route-derived manifest key, canonical JSON)
}
```

* The manifest carries public keys only. The signature lets the gateway reject a manifest that did
  not come from the API it shares `DISCORD_SERVICE_TOKEN` with, even through a misrouted proxy. The
  manifest key is `HKDF(DISCORD_SERVICE_TOKEN, 'librechat:discord:manifest:v1')` so the gateway
  needs no new secret and still holds no `CREDS_KEY`.
* The listing is a cross-tenant read under the system context, like the phase 1 application
  lookup; it is paged internally and capped (`ingress.manifestMaxApplications`, default 1000).
* Gateway: refresh every `manifestRefreshMs` (default 30 s) with jitter; keep serving the last
  good manifest until `expiresAtMs`; after expiry answer 503 (fail closed). Verify Ed25519 over
  `timestamp + raw body`, check skew and size, answer `PING` locally.
* The API keeps verifying the signature. The edge check sheds load; it is not the trust boundary.
  The relay gains `X-Discord-Edge-Verified: 1` only as a metric hint.
* Rotation and removal: `enabled: false` or absence makes the edge answer 401 within one refresh
  interval; the API check covers the window.

Tests: tampered body, stale timestamp, unknown application, expired manifest, bad manifest
signature, key rotation between two refreshes. Config: `ingress.manifestTtlMs`,
`ingress.manifestRefreshMs`, `ingress.manifestMaxApplications`.

## PR 2: fast path and durable path

**Goal:** lightweight interactions complete in one request with `type: 4`.

```ts
type DiscordRoute =
  | { path: 'fast'; reply: DiscordSyncReply }            // type 4 or type 9
  | { path: 'durable'; admission: DiscordAdmission };    // type 5 plus job

interface DiscordInteractionRouter {
  route(event: VerifiedInteraction, deadline: number): Promise<DiscordRoute>;
}
```

| Interaction | Path | Notes |
| --- | --- | --- |
| `/status` | fast | Reads authority, consent, agent access. No write. |
| `/link` | fast | Issues the ticket. `consent.issue` is already idempotent per interaction id (`issuedBy`), so a Discord retry of the same interaction converges. |
| `/ask` from an unlinked or unbound actor | fast | Refusal text, no job. |
| Expired or foreign component | fast | Ephemeral notice. |
| **2. Enter Code** | fast | `type: 9` modal (Stage 1). |
| `/ask` from a linked actor, modal submit, tool approvals, thread and share buttons | durable | Job plus `type: 5`. |

* Budget: the router gets `interactionTimeoutMs * 0.6` (about 1,300 ms by default, 1,500 ms hard
  cap). If a fast handler has not settled by the deadline it is abandoned and the request falls
  back to the durable path, so the user never sees Discord's failure notice. Handlers must be
  cancellation-safe: the only write on the fast path is the idempotent ticket issue.
* `consent.issue` currently takes a worker fence (`eventId`, `leaseUntil`). The fast path passes
  `{ eventId, leaseUntil: deadline }`; the ordering rule (a newer interaction wins) is unchanged.
* The fast path writes no inbox row, so dedupe relies on handler idempotence. `/status` and
  refusals are pure reads.
* Decision logs gain `path: 'fast'`. SLO alerts: fast p95 over 500 ms, durable ACK p95 over 1.5 s.

Tests: each row of the table, deadline fallback, a duplicate `/link` delivery returning the same
ticket, authority lost between verification and reply.

## PR 3: job plane, clock and quotas

**Goal:** workers wake in milliseconds, no write for reading time, O(1) quotas.

### Transport

```ts
interface DiscordJobTransport {
  notify(job: { applicationId: string; eventId: string; tenantId?: string }): Promise<void>;
  subscribe(handler: () => void, signal: AbortSignal): Promise<void>;  // wake-up hint only
}
```

* Mongo stays the source of truth for jobs. The transport carries wake-up hints, never payloads, so
  a lost notification delays a job and cannot lose or duplicate it.
* Implementations, picked at start: Redis Streams (`XADD` with `MAXLEN ~`, consumer group per
  deployment) when `USE_REDIS` is set; a change stream on the jobs collection on replica sets; an
  adaptive sweeper everywhere (100 ms after work, doubling to 2,000 ms idle). The sweeper always
  runs, at the idle rate, as the safety net behind the other two.
* The worker moves from "the gateway polls `/control/work`" to an in-process loop in the API
  (`CHANNEL_WORKER_MODE=inline`, the default) or a standalone process (`standalone`) built from the
  same module. The gateway's poll loop is removed; `/control/work` stays one release for old
  gateways and returns `{ worked: false }`.
* The ACK-flushed marker becomes the job's start signal. `GET @original` is called only when the
  marker has not arrived after `ackFallbackMs` (1,500 ms), and always before a state-changing modal
  confirmation.

### Lanes

One active job per `(tenantId, laneKey)`, `laneKey = HMAC(k_route, applicationId | channelId |
actorId)` (thread id joins in Stage 3). The partial unique index on `{ laneKey, state:
'processing' }` already exists in phase 1 form; Stage 2 switches the key to `k_route` with a dual
verification window: rows carry `laneKeyVersion`, claims match either version until the retention
window has passed.

### Clock

```ts
createDiscordClock(db, { refreshMs = 30_000 }): { now(): Date }
```

`now()` is `Date.now() + offsetMs`, where `offsetMs = hello.localTime - Date.now()` measured around
the round trip (midpoint) and refreshed in the background. `hello` is read-only and available on
MongoDB, Atlas, DocumentDB and FerretDB. A measurement whose round trip exceeds `maxSkewProbeMs`
(250 ms) is discarded. Fences that today compare against `readServerTime()` keep their conditional
write filters; only the source of "now" changes. The `discordClocks` collection is dropped by a
one-line idempotent cleanup at startup.

### Quotas

```ts
interface DiscordQuota {
  take(scope: 'app' | 'actor' | 'channel', key: string, limit: number): Promise<boolean>;
  release(scope, key): Promise<void>;
}
```

Redis: `INCR` plus `EXPIRE` in a Lua script per minute bucket. Mongo: `$inc` on a document keyed
`{ scope, key, minute }` with a TTL index, admitted when the returned count is within the limit.
This changes "pending occurrences" quotas into "admissions per minute" quotas; the config keys keep
their names with new semantics documented, and a separate bounded `maxActivePerActor` stays as a
count query on the lane index.

Collection: `discordinboxes` becomes the job collection (`state`: `queued`, `streaming`,
`delivering`, `done`, `dead`) by adding states, not by renaming; the rename to `discord_jobs`
happens with the Stage 3 migration.

Tests: both topologies for every storage spec; worker suites on Redis Streams and Mongo-only;
notification loss; duplicate notifications; clock probe rejection; a load test (1,000 admissions
across 50 actors) asserting zero `E11000`.

## PR 4: distributed pacer and circuit breaker

```ts
interface DiscordPacer {
  run<T>(call: {
    applicationId: string;
    tokenHash: string;                 // sha256 of the bot token, or 'webhook:' + interaction id
    route: string;                     // template, for example 'PATCH /webhooks/:app/:token/messages/@original'
    major: string;                     // channel, guild or webhook id
    deadline: number;
    send: () => Promise<Response>;
  }): Promise<{ response: Response; waitedMs: number } | { refused: 'deadline' | 'circuit_open' | 'paused' }>;
}
```

* Bucket map: `(tokenHash, route, major)` to the `X-RateLimit-Bucket` Discord returns, then
  `{ remaining, resetAt }` per bucket. Redis hash with TTL, or a Mongo document per bucket with a
  TTL index (conditional `$inc` for `remaining`). Limits are learned, never hard-coded.
* Pre-flight: `remaining === 0` waits until `resetAt` if that fits in the deadline, otherwise
  refuses with `deadline` and the caller defers the job.
* 429: `retry_after` rounded up; `X-RateLimit-Scope` decides the blast radius. `global` pauses the
  token, `user` and `shared` pause the bucket only. An HTML 429 (Cloudflare) is treated as global.
* Circuit breaker per application: three consecutive 401 responses open it, set
  `healthStatus: 'token_invalid'` on the application, stop every outbound call for that
  application, and half-open with exponential delay (1 minute doubling to 1 hour) by allowing one
  `GET /users/@me`. 403 and 429 count toward `discord_pacer_invalid_requests_total` and a soft
  budget (`pacer.invalidPerTenMinutes`, default 1,000, a tenth of Discord's ban threshold) that
  opens the circuit for the rest of the window.
* Every outbound call in `client.ts` and `webhook.ts` goes through the pacer; a lint-style test
  asserts no other module calls `fetch` against `discord.com`.
* Settings shows an admin banner for `token_invalid` with the existing "Update credentials" action.
* Metrics: `discord_pacer_ratelimit_waits_total{scope}`, `discord_pacer_circuit_open{applicationId}`,
  `discord_delivery.outcome.bucketWaitMs`.

Tests: bucket learning, pre-flight wait, scoped 429s, breaker open, half-open and close, two
processes sharing one bucket (Redis and Mongo), a revoked-token run that sends at most three
requests.

## Migration and mixed versions

* Old gateways keep working against a new API for one release: relay and `/control/work` stay.
* New gateways against an old API: `pubkeys` returns 404, and the gateway falls back to relay-only
  mode with a startup warning.
* Jobs admitted before the upgrade finish under the old states; the worker reads both.
