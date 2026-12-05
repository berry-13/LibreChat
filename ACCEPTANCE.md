# Discord live phase 1 acceptance (fleet-10600k)

Stack top #19403 at 4877f35db. Verified 2026-12-05 about 18:55 UTC, read-only on the app.

## Verdict: NOT ACCEPTED. Checks 3-6 cannot be confirmed from the LibreChat side.

The owner reported "All 5 as expected" for /link, /status, /ask private, /ask public and
revoke + refusal. The LibreChat database and service logs contain **no trace of any Discord
interaction session**. This is not "everything was purged by the revoke": conversations,
messages, delivery records and consents are all empty, and revoke does not delete conversations.

## Table

Mapping assumed: 1 install, 2 bind, 3 /link + /status, 4 /ask private, 5 /ask public,
6 revoke + refusal, 7 signature rejection.

| # | Check | Result | Evidence |
|---|-------|--------|----------|
| 1 | Install | PASS | 505b71f (discordguilds active, "test") |
| 2 | Bind channel to agent | PASS | 79a1155 (discordbindings: #librechat 1571664523839021156 to agent_26hoMLaWY8kuZJZ0uNrhD) |
| 3 | /link with confirm, /status | UNVERIFIED | `discordconsents` 0, `channelidentities` 0, `discorddmcodes` 0, `discordinstalls` 0, `discordreservations` 0. A link/consent record for the owner was never present at verification time, and revoke would leave a revoked record, not nothing. |
| 4 | /ask private, "Discord: ..." conversation | UNVERIFIED | `conversations` 0, `messages` 0 in the live DB (`LibreChat`, the DB the backend uses); 0 titled `Discord*`. UI sidebar shows "No chats yet" (08-sidebar-no-discord-conversations.png). |
| 5 | /ask public, one settled edit + answer.md | UNVERIFIED | `channelruns` 0, `channelreplies` 0, `discordreceipts` 0, `discordmessagereceipts` 0, `files` 1 (pre-existing, not an attachment of a Discord reply). #librechat (the bound channel) has no message newer than 2026-11-16 (10-discord-channels.txt); a public reply with answer.md would be a channel message. |
| 6 | Revoke, refused /ask leaves nothing | UNVERIFIED | No consent to revoke, no revoked record, no purge trace. Settings > Account shows only "Connected Discord servers: test" and no "Your channel account links" row (09-settings-account-connected.png). The "no stray effects" half is trivially true because nothing exists at all. |
| 7 | Signature rejection | PASS | ba407ef07. Re-probed now: unsigned POST to the Funnel `/discord/1571664063241658378/interactions` returns 401. |

## Logs

backend (`/tmp/discord-live/backend.log`, last write 2026-12-05 17:09:39), gateway
(`gateway.log`, last write 17:10:48; no timestamps in entries):

- No Discord request, /link, /ask, consent or delivery line at all in the backend log on Dec 5.
  The only Dec 5 entries are admin logins (14:09-14:23) and the ones below.
- 2026-12-05 14:20:35 warn `requireJwtAuth` auth failed, GET and POST /api/agents. Cause: the
  evidence run's own 14:20:33 login was auto-banned for 120 min ("[BAN] Banning user ...
  /api/agents" at 14:20:33), from earlier check scripts. Self-inflicted, not a product defect.
- 2026-12-05 14:21:22 warn `getAvailableTools` tool cache empty, re-initialized.
- 2026-12-05 17:09:39 warn `Lost leadership, clearing refresh timer` (x2).
- Earlier, outside the session: 2026-12-04 07:46:12 and 14:43:56 Redis subscriber heartbeat
  timeouts (errors) with ioredis reconnects; 2026-12-03 `MaxListenersExceededWarning`
  (41 error listeners), `METRICS_SECRET` not set, RAG API unreachable (expected here).
- gateway.log: 21 `discord_worker_unavailable` warns (no timestamps), 2 `channel_gateway_started`.
  This is `packages/channel-gateway/src/discord/app.ts:129,132`: the gateway polls the backend
  worker endpoint and gets a non-404 failure (or throws) while the backend is down or restarting.
  It is the only Discord-related signal in the gateway log; no interaction is logged.
- Nothing logged between 17:10 and now.

## Possible explanations (not established)

- The owner's commands ran against a different deployment or application than the one on this host.
  The application's interactions URL does point here (10-discord-channels.txt), so this is
  unlikely but not excluded.
- Interactions were rejected or dropped before any persistence, with no log line. If so, that is a
  logging gap: the gateway logs nothing for an accepted or failed interaction.
- The owner's "as expected" refers to Discord-side replies that were never produced by this stack.

## Needed to close

Owner (or a worker driving Discord) reruns /link, /status, /ask (private), /ask (public) and revoke
while a worker tails `backend.log` and queries `discordconsents`, `conversations`, `channelruns`,
`channelreplies` and `discordreceipts` after each step. Ask for a screenshot of the Discord side
(including ephemeral replies, which the bot API cannot read).
