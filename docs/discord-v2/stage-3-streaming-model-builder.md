# Stage 3: streaming answers, the unified link model, threads and builder UX

Design only. Four pull requests on top of Stage 2. Exit criteria from the plan: idempotent
migration verified on staging, streaming edits inside webhook rate budgets, user and admin flows
verified end to end.

## PR 1: unified link model and migration

**Goal:** `discordconsents` (one row per channel) becomes `discord_links` with guild, channel and
DM scopes and sliding renewal.

```ts
interface DiscordLink {
  _id: string;                       // linkId (UUID), kept from the consent row
  tenantId: string | null;
  applicationId: string;
  scopeType: 'guild' | 'channel' | 'dm';
  installationId?: string;           // absent for dm
  channelId?: string;                // set for channel scope
  actorId: string;
  actorHandle?: string;
  userId: string;
  revision: string;
  state: 'active' | 'revoked';
  lastUsedAt?: Date;
  expiresAt: Date;                   // sliding: min(now + linkLifetimeMs, hardExpiresAt)
  hardExpiresAt: Date;               // createdAt + linkHardLifetimeMs (default 180 days)
}
```

Indexes: unique `{ tenantId, applicationId, scopeType, installationId, channelId, actorId }`;
`{ tenantId, userId, state, _id }` for the paginated provider list; TTL on `expiresAt`.

* Pending tickets (`empty`, `pending`, `staged`, `accepted`) are not links. They move to the
  ephemeral state store (`discord_ephemeral_states`, TTL, Redis first when configured), keyed by
  ticket hash. Only a proven identity creates a `discord_links` row.
* Scope resolution for an interaction: channel-locked link if the binding says
  `lockLinking: true`, else the guild link. `/link` creates the scope given by
  `discord_installs.defaultLinkScope` (`guild` by default for new installs, `channel` for
  installs that existed before the migration, so nobody's reach widens silently).
* Authorization is unchanged in kind: a guild link authorizes `/ask` only in channels bound to an
  agent the user can `VIEW`; the per-channel agent check stays at admission and delivery.
* Sliding renewal: on a successful `/ask`, `updateOne({ _id, state: 'active', lastUsedAt: { $not:
  { $gt: now - renewalIntervalMs } } }, { $set: { lastUsedAt, expiresAt } })`. At most one write
  per link per interval (default 1 hour).

Migration (idempotent, resumable, no downtime):

1. Dual reader: link lookups read `discord_links` first, then `discordconsents` (active rows only).
2. A batched copier (keyset by `_id`, `links.migrationBatchSize`) upserts one channel-scoped link
   per active consent with `$setOnInsert`, keyed by the unique index, and stamps the source row
   `migratedTo`. Revocations during the copy win: the copier writes only when the source revision
   still matches, and a revoke writes both rows.
3. When a full pass finds nothing to copy, a config flag (`links.model: 'unified'`) turns the
   legacy reader off. The old collection is dropped one release later.

The Stage 1 provider API is unchanged; `scopeType` starts returning `guild` and `dm`, and
`lastUsedAtMs` is filled. Erasure adds `discord_links` and `discord_threads` to the batched
cascade.

Collection renames of the other phase 1 collections (`discord_apps`, `discord_installs`,
`discord_bindings`, `discord_jobs`) use the same copier and dual-reader pattern in this PR only if
the owner still wants the names; functionally the phase 1 collections already carry the fields.
Recommendation: add the new fields (`features`, `linkingMode`, `healthStatus`, `lastPingAt`,
`grantedPermissions`, `defaultLinkScope`, `policy`) in place and skip the renames.

## PR 2: streaming delivery and message shaping

```ts
interface DiscordStreamSink {
  update(text: string): void;        // called by the generation subscriber, never awaits Discord
  settle(final: DiscordSettledAnswer): Promise<void>;
  stop(reason: 'user' | 'cutoff' | 'access'): Promise<void>;
}
```

* The worker subscribes to `GenerationJobManager` for the job's stream and keeps the latest text.
  A timer edits `@original` every `stream.intervalMs` (1,250 ms), or every 2,500 ms when the
  pacer reports fewer than two remaining slots in the webhook bucket. Edits are coalesced: only the
  latest text is sent, and an edit is skipped when the text did not change.
* The streaming body is the sanitized text (same DLP as the final answer, applied to the partial
  text with an open-fence guard so a half-written code block renders), cut to 1,900 characters,
  plus the cursor `▍` and a **Stop** button (`lc1:stop:...`, bound to the actor).
* Job state `streaming` holds the lease; lease renewal piggybacks on the edit timer. A crashed
  worker's lease expires and another worker resumes from the generation's resume state.
* Settled delivery:
  * up to 1,900 characters: final `PATCH` with the action bar (**Continue in Thread**, **Share to
    Channel** on private replies, **Open in LibreChat**, thumbs up and down);
  * 1,901 to 5,500: preview plus a sanitized `answer.md`, or follow-up messages when the binding
    sets `longAnswerMode: 'messages'`;
  * larger, or containing files: summary preview and **Open in LibreChat**.
* Cutoff: at `interactionExpiresAt - 20 s` the message settles with **Continue in LibreChat** and
  the generation continues privately.
* **Share to Channel**: a durable job that re-checks authority and the binding's `allowPublic`,
  then posts the already-sanitized answer as a new public follow-up. It never edits the private
  message into a public one.
* Feedback buttons write to the existing feedback ledger through the channel feedback service, one
  decision per actor and run.
* Per-binding policy `{ allowPublic, allowThreads, dlpMode, longAnswerMode }` is read at admission
  and again at delivery. `allowPublic: false` forces private replies and adds a footer line.

Tests: edit coalescing with a fake clock, bucket-aware slowdown, stop by the wrong actor, cutoff
hand-off, resume after a crashed worker, share after access loss, sanitizer on partial text.

## PR 3: threads

```ts
interface DiscordThread {
  _id: string;                 // threadId
  tenantId: string | null;
  installationId: string;
  parentChannelId: string;
  bindingId: string;
  actorId: string;
  userId: string;
  conversationId: string;
  agentId: string;
  visibility: 'public' | 'private';
  lastActivityAt: Date;
}
```

Unique `{ tenantId, threadId, actorId }`; `{ tenantId, conversationId }`.

* **Continue in Thread** creates a Discord thread from the answer (bot needs `CREATE_PUBLIC_THREADS`
  or `CREATE_PRIVATE_THREADS` and `SEND_MESSAGES_IN_THREADS`; the binding inspector already
  computes missing permissions) and inserts the thread row bound to the answer's conversation. The
  conversation is tagged `Discord`.
* Per-person lanes: the row is keyed by thread and actor. A second participant who runs `/ask` in
  the thread gets their own row and conversation. Nobody can continue, stop or approve another
  participant's run: every component MAC includes the actor, and lane keys include the thread.
* HTTP-only mode: `/ask` inside a thread resolves the thread row for the actor and continues that
  conversation (parent message id from the conversation's latest leaf). Gateway mode (Stage 4)
  feeds thread messages into the same lane.
* Parent visibility is re-checked on every turn; a thread whose parent binding changed is
  detached with an ephemeral notice.

## PR 4: guided setup and channel picker

* Setup wizard (`Settings > Account > Discord`): four steps as one component with a stepper:
  application credentials; portal checklist with copyable OAuth redirect and interactions endpoint
  URLs and a pre-flight that names a disabled **Requires OAuth2 Code Grant**; endpoint
  verification badge driven by `lastPingAt` (set when the API or edge answers a `PING`); install.
  `botPermissions` default becomes `'1024'` with an optional checkbox for thread and embed
  permissions. The existing Settings cards remain the non-wizard view.
* Channel picker (`Agent Builder > Channels > Discord`): `GET
  /api/channels/discord/guilds/:installationId/channels` returns the cached directory (metadata
  cache from Stage 1, pacer from Stage 2), grouped by category, with `ready`, `missing_view` and
  `bound` (with the agent name when the caller may share it). The raw link or ID input stays as the
  fallback. Per-channel toggles write the binding `policy`.
* Mobile and accessibility: every screen at 390 by 844, status pills with icon and text.

## Dependencies between the four

PR 1 first (links), PR 2 next (streaming needs the job states from Stage 2 only), PR 3 on PR 2
(thread button lives on the action bar), PR 4 independent of 2 and 3 and can be developed in
parallel on top of PR 1.
