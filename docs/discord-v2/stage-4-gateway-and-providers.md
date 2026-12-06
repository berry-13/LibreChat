# Stage 4: native gateway, in-Discord approvals and the next provider

Design only. Four to five pull requests on top of Stage 3. Exit criteria from the plan: gateway
reconnect and resume chaos tests pass, per-person thread lanes hold with concurrent users, a
Telegram adapter plugs into Settings without UI rewrites.

## PR 1: shard ownership and checkpoints

The Discord Gateway needs the bot token, which the plan keeps out of the edge. Resolution: the
socket runs in the worker plane (`discord-worker`, the process that already holds credentials),
and `channel-gateway` stays HTTP only. If the owner wants sockets physically in the gateway
container, that container stops being zero-secret; this design does not do that.

```ts
interface DiscordShardLease {
  _id: string;                 // applicationId + ':' + shardId
  tenantId: string | null;
  owner: string;               // process instance id
  leaseUntil: Date;
  sessionId?: string;
  resumeUrl?: string;
  sequence?: number;
  epoch: number;               // incremented on every takeover
}
```

* One owner per shard, elected by a conditional write on `leaseUntil` and renewed with the
  heartbeat. Every checkpoint write matches `{ owner, epoch }`, so a stale session cannot overwrite
  a takeover. Works on standalone MongoDB.
* Opt in per application: `features.gateway` on the application plus the operator switch
  `discord.gateway.enabled` (reserved since phase 1).
* Identify rate limits (`max_concurrency`, `session_start_limit` from `GET /gateway/bot`) go
  through the pacer.

## PR 2: socket, resume and normalization

* Minimal intents: `GUILDS`, `GUILD_MESSAGES`, `DIRECT_MESSAGES`, and the privileged
  `MESSAGE_CONTENT` only when the operator enables mentions or thread follow-ups. Without it the
  bot still receives content for messages that mention it and for DMs.
* Lifecycle: identify, heartbeat with jitter, resume on reconnect with the stored `sessionId`,
  `resumeUrl` and `sequence`; `INVALID_SESSION` with `d: false` re-identifies after the documented
  delay; zombie detection on missed heartbeat ACKs.
* Every dispatch is normalized into the same internal envelope the HTTP path produces
  (`VerifiedInteraction`-shaped: application, event id, guild, channel, optional thread, actor,
  kind, payload) and admitted through the same router, quotas and lanes. Message events use the
  message id as the event id, so a replay after resume deduplicates on the job key.
* Health: `discord_gateway_sessions{state}`, heartbeat latency, resume and re-identify counters,
  redacted close codes. A shard without a live owner for two heartbeat intervals is reported in
  Settings.

Chaos tests against a local fake gateway: drop the socket mid-dispatch, kill the owner, deliver a
stale checkpoint after takeover, exhaust the identify budget, replay ten dispatches after resume.

## PR 3: mentions, thread follow-ups and DMs

* `@mention` in a bound channel: same authority as `/ask` (binding, link, agent `VIEW`), with the
  bot's `SEND_MESSAGES` and `READ_MESSAGE_HISTORY` checked live (the phase 1 inspector already
  computes them). Replies go through the pacer with `message_reference`.
* Messages in a thread that has a `discord_threads` row for the author continue that author's
  conversation. Other authors are ignored until they run `/ask` or mention the bot.
* DMs: `scopeType: 'dm'` links only, created by an explicit selection flow (which agent a DM talks
  to), revocable from the Manage dialog. Revocation between admission and delivery suppresses the
  reply.
* Cancellation: a **Stop** button on streaming messages and a `/stop` command, both bound to the
  actor's lane.

## PR 4: native tool approvals

* A write tool pauses the run with `requires_action`. In HTTP mode today this hands off to
  LibreChat. With `nativeReviews: true` the worker posts an ephemeral message with **Approve** and
  **Deny** whose `custom_id` is `lc1:review:<expiry>:<mac>` over application, guild, channel,
  thread, actor, run id and decision. Only the initiating user's click verifies.
* The decision is submitted through the existing interactive review service
  (`submitInteractiveReview`), with a receipt so a replayed click returns the recorded outcome.
* Complex inputs (forms, MCP OAuth) keep the hand-off to `/c/<conversationId>`.

## PR 5: Telegram on the Stage 1 contracts

The provider-grouped Settings and the `/api/channels/links/*` contract were built provider-neutral
in Stage 1. Adding a provider means:

```ts
interface ChannelLinkProviderAdapter {
  provider: ChannelLinkProvider;                        // add 'telegram' to the union
  summary(principal): Promise<ChannelProviderSummary | null>;
  page(principal, cursor: string | undefined, limit: number): Promise<ChannelProviderLinksPage>;
  revoke(principal, linkId: string, revision: string): Promise<Result<ChannelLinkRevoked>>;
  revokeAll(principal, expectedActiveCount: number): Promise<Result<ChannelLinksRevoked>>;
  preview?(principal, ticket: string): Promise<Result<ChannelConsentView>>;
  accept?(principal, ticket: string, revision: string, http: AcceptContext): Promise<Result<ChannelLinkAcceptance>>;
}
```

* Stage 1 registers Slack and Discord through this adapter list in `identityHttp.ts`; tickets are
  routed by prefix (`discord.`, `telegram.`, none for Slack).
* Telegram specifics: bot token verified with `getMe`; webhook secret token header instead of a
  signature; linking by deep link (`t.me/<bot>?start=<ticket>`) plus the browser consent, with the
  Telegram Login Widget signature as the identity proof (the equivalent of the OAuth proof).
* The client needs one icon, one name key and the count noun; the summary rows and the Manage
  dialog render any provider the API returns.

## Open questions for the owner

1. Sockets in the worker plane (zero-secret edge preserved) or in the gateway container (matches
   the plan's diagram, edge then holds the bot token)?
2. Is the privileged `MESSAGE_CONTENT` intent acceptable for thread follow-ups, or should threads
   stay mention-and-command only?
3. Should Telegram ship in the same stack as the gateway, or as its own stack once Stage 3 is
   merged?
