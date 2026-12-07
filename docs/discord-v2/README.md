# Discord integration v2: design index

These documents turn the owner's "LibreChat Discord Integration v2" plan into contracts that can be
implemented link by link. They describe intent and interfaces; the code in each pull request is the
source of truth once it lands.

| Document | Stage | Status |
| --- | --- | --- |
| [stage-1-links-and-security.md](stage-1-links-and-security.md) | Stage 0 remainder and Stage 1 | Implemented by the `discord-v2` stack |
| [stage-2-performance-and-pacer.md](stage-2-performance-and-pacer.md) | Stage 2 | Design only |
| [stage-3-streaming-model-builder.md](stage-3-streaming-model-builder.md) | Stage 3 | Design only |
| [stage-4-gateway-and-providers.md](stage-4-gateway-and-providers.md) | Stage 4 | Design only |

## Where v2 sits

v2 builds on the phase 1 stack (GitHub stack 19226, `#19224` to `#19403`). The `discord-v2` stack
is based on the phase 1 top branch `feat/discord-signed-deployment`. When phase 1 merges, the v2
stack is rebased onto `dev` once.

## Rules that override the plan

Where the plan and the repository disagree, the repository rules win and the pull request says so.

1. All new behaviour is TypeScript in `packages/api`, `packages/data-schemas` and
   `packages/data-provider`. `/api` gains wiring lines only.
2. Storage works on standalone MongoDB, replica sets and DocumentDB: no multi-document
   transactions, no update pipelines, no `$$NOW`. Correctness comes from unique keys, conditional
   single-document writes and revision tokens. Every storage spec runs on `MongoMemoryServer` and
   `MongoMemoryReplSet`, and `documentdb.spec.ts` guards the operator set.
3. OAuth access tokens are held in memory for one request and never persisted, logged or revoked.
4. No Assistants API work.
5. The frontend composes `@librechat/client` primitives, uses semantic theme tokens, localizes
   through `useLocalize()` with English keys only, and keeps new state in Jotai.
6. New levers are fields on `discordChannelConfigSchema` with a default that reproduces the
   behaviour before the change.

## Deviations from the plan, decided up front

| Plan item | What v2 does instead | Why |
| --- | --- | --- |
| Six renamed collections (`discord_apps`, `discord_links`, ...) in Stage 1 | Stage 1 keeps the phase 1 collections and adds fields. The unified model is a Stage 3 migration with a dual reader. | Renaming under an unmerged, 25-link stack would rewrite every phase 1 link. A migration is reviewable on its own. |
| Guild-wide links ("link once per server") in Stage 1 | Stage 1 keeps one link per channel and exposes it as `scopeType: 'channel'`. Guild and DM scopes arrive with `discord_links` in Stage 3. | The scope change alters who may run `/ask` where, which is a data-model change, not a UI change. |
| `lastUsedAt` and sliding renewal in the Manage dialog | Stage 1 shows the expiry only. `lastUsedAtMs` is optional in the API and filled in Stage 3. | Sliding renewal adds a write to every `/ask`; it belongs with the link model that owns it. |
| Timestamps named `expiresAt` | `expiresAtMs` (epoch milliseconds), matching the existing channel link types. | One convention per module. |
| Transient OAuth and link challenges in Redis with a Mongo fallback | Stage 1 stores the link proof in a Mongo TTL collection, like phase 1 install state. Redis-first ephemeral state is Stage 2. | Mongo-only deployments must work, so the Mongo path has to exist first. |
| New link OAuth redirect URL | The identify proof reuses the existing `/api/channels/discord/oauth/callback` redirect URL and discriminates by stored state. | Operators do not have to edit the Developer Portal again. |
| `PUT /apps` verifies the bot token before reserving the application ID | Already true in phase 1 (`service.configure` calls `verifyApplication` before `applications.configure`). v2 adds the red-team regression that proves no row is written for an unverified token. | No behaviour to add; the guarantee was untested. |
| "4 to 5 PRs" for Stage 1 | Twelve links, each under about 1,500 changed lines. | Review budget per link. |
| `k_route` rotation for inbox routing keys in Stage 1 | Stage 1 derives all four subkeys but only switches credentials, inbox payloads and component signatures to them. Routing keys move with the job plane in Stage 2. | Changing routing HMACs mid-flight would split quota lanes for in-flight interactions. |
