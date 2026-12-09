# Marketplace v2: one listing model for agents, MCP servers, skills and prompts

Status: design v2, phase 1. Nothing here is built. Base: `origin/dev` at `6f87ba2f45`.
v2 applies the two reviews triaged in [`TRIAGE.md`](./TRIAGE.md); entry numbers in brackets, such as
[T1], point there.

## 0. Goal, principles and non-goals

One marketplace where a user can publish, discover and install agents, MCP servers, skills and
prompts through one `Listing` type. A new kind joins by adding a payload schema, a projector, an
installer and a card renderer, not a new collection or page.

Principles that v1 lacked and the reviews forced:

1. **What runs is what was approved.** No install points at an author's live resource. An install
   is built from an approved, immutable `ListingVersion` [T1].
2. **The marketplace never writes ACL rows on a resource a user owns** [T4]. It writes ACL rows only
   on resources it owns: the `Listing` itself and the materialized MCP server of §4.
3. **No author credential reaches an installer**, through payloads, actions or agent-scoped MCP
   access [T2, T3].
4. **Every new query and index works on DocumentDB 5.0** and leads with `tenantId` [T9, T10].

Non-goals for v2.0: paid listings, ratings and reviews, cross-tenant or cross-deployment registry,
executing anything at publish time, a standalone `action` kind [T27], live "reference" installs of
user-authored resources, version pinning, trending or decayed scores, listing favorites, report
auto-hide, an external search backend, and mirroring the v1 agent marketplace.

## 1. What exists today (read on `origin/dev`)

| Area | Where | What matters for v2 |
|---|---|---|
| Agent marketplace list | `api/server/controllers/agents/v1.js` `getListAgentsHandler` (l.1209), `packages/api/src/agents/marketplace.ts` | The v1 "marketplace" is every agent the caller can access (own, direct shares, groups, roles, public), filtered by `category`, `promoted`, substring `search` on name/description (l.1244-1248), `mine`. It stays as is (§8). |
| Ordering and cursors | `packages/data-schemas/src/methods/agent.ts` (l.154-560) | Versioned cursors per sort, 409 `cursor_ordering_mismatch`, popular catch-up window (l.245-262) for a key that only grows. v2 reuses this shape. |
| Agent runtime | `packages/api/src/agents/load.ts:221` | Chat always loads the live agent document; `agent.versions` is edit history read only by `revertAgentVersion`. There is no versioned runtime resolver. |
| MARKETPLACE permission | `packages/data-provider/src/permissions.ts` (`MARKETPLACE.USE`), `interface.marketplace` in `config.ts` | Gates the page. v2 adds `PUBLISH`. |
| ACL | `packages/data-schemas/src/methods/aclEntry.ts` (`grantPermission` upserts and `$set`s `permBits`, l.495-540; `findAccessibleResources` unbounded `distinct`, l.620-642), TTL on `expiredAt` (`schema/aclEntry.ts:87`), `packages/api/src/middleware/share.ts` (one `PermissionTypes` per `ResourceType`, l.45-59) | Principals carry the user's own role only (`methods/userGroup.ts:844-846`). PUBLIC is already tenant-scoped. |
| Admin capabilities, audit | `packages/data-schemas/src/admin/capabilities.ts`, `AUDIT_CATEGORIES`/`AUDIT_ACTIONS` closed lists (`types/admin.ts:1247`, `:1276`), emitter `packages/api/src/admin/audit.ts` (`failClosed`) | Where `manage:marketplace` and the marketplace audit actions go. |
| MCP servers | `schema/mcpServer.ts` (`serverName` unique per tenant, l.41-48), `methods/mcpServer.ts` (suffixing l.185-193), `packages/api/src/mcp/registry/db/ServerConfigsDB.ts` (`hasAccessViaAgent` l.173-200 returns decrypted config `consumeOnly`), `MCPServersRegistry.ts` (read-through caches), `UserConnectionManager.ts` (in-process connections), `MCPServerUserInputSchema` (`data-provider/src/mcp.ts:630-660`) | Names are a tenant-wide namespace; agent tools are keyed by server name. |
| SSRF guards | `packages/api/src/auth/domain.ts` (`resolveHostnameSSRF` fails open on lookup error, l.88-96), `mcp/connection.ts` (WebSocket TOCTOU, l.1770-1776), `oauth/validation.ts` | Connect-time pinning exists for http transports, not for WebSocket. |
| Actions | `schema/action.ts`, secrets on the action (`ActionService.js:477-525`), loaded with `decrypt: true` by agent (`ToolService.js:1790`, `:2302`) | Whoever runs an agent uses its author's action credentials. |
| Agent create path | `v1.js` `filterAuthorizedTools` (l.454, applied at l.1018) | Strips MCP tools the creator cannot access and recomputes `mcpServerNames`. Agent copies go through it. |
| Skills | `schema/skill.ts` (`alwaysApply` l.217, `allowedTools`, `source` enum l.188-190, `{name, author, tenantId}` unique l.239), `schema/skillFile.ts` (`storageKey`, `isExecutable`), `agents/skills.ts:423-434` (owned skills default active) | A copied skill is active and, with `alwaysApply`, injected into every turn. |
| Prompts | `schema/promptGroup.ts` (`productionId`), `schema/prompt.ts` | Group plus versioned prompts. |
| Tenancy | `config/tenantContext.ts` (`tenantStorage`, `runAsSystem` = unscoped system tenant), `models/plugins/tenantIsolation.ts` (no `bulkWrite` hook, l.167-235) | Writes outside middleware stamp `tenantId` by hand. |
| Search | `models/plugins/searchTokens.ts`, `utils/search.ts` (`{tenantId, tokens}` indexes, l.170-175) | Index-backed prefix search on any Mongo-compatible store; no `$text` anywhere in the repo. |
| Config layering | `config.ts:140-167` `BASE_ONLY_CONFIG_SECTIONS`, `BASE_PRINCIPAL_CONFIG_SECTIONS`, `BASE_ONLY_CONFIG_PATHS` | Without registration, role/group/user documents can override a section. |
| DocumentDB | `packages/data-schemas/src/methods/documentdb.spec.ts` static guard | New queries must pass it. |

## 2. Data model and versioning

Four new collections in `packages/data-schemas`, all with the tenant isolation plugin. Each lands in
the link that first writes it (§13).

```ts
Listing {
  _id, tenantId,
  kind: 'agent' | 'mcpServer' | 'skill' | 'prompt',   // registry, extensible
  slug,                                  // unique per tenant
  ownerId,                               // author; name read per page, never stored
  source: { type: ResourceType, id: ObjectId } | null, // resource versions are cut from; null once deleted
  state: 'draft' | 'pending' | 'published' | 'rejected' | 'unlisted' | 'removed',
  visibility: 'private' | 'shared' | 'tenant',          // derived from LISTING ACL rows (§6)
  latestVersionId, latestVersion,        // last approved
  card: { name, summary, iconFileId?, category, tags[] }, // copy of latest approved card
  nameTokens, tagTokens,                 // applySearchTokens, select: false
  stats: { installs, reports },
  promoted: boolean, promotedRank?: number,
  materializedId?: ObjectId,             // mcpServer only: the marketplace-owned server (§4)
  createdAt, updatedAt, publishedAt, removedAt?, removedReason?
}
ListingVersion {                         // immutable once it leaves 'pending'
  _id, tenantId, listingId, version,     // integer, monotonic per listing
  kind, payload,                         // kind's zod schema, allowlisted fields only (§5)
  files?: { path, size, sha256, storageKey }[],  // skill files, snapshotted (§4)
  payloadHash,                           // sha256 of canonical JSON plus file hashes
  requires: { listingId, minVersion }[], // never a bare name
  capabilities: Capability[],            // derived, see below
  approvedTools?: string[],              // mcpServer: tool names seen at review
  changelog,
  review: { state, reviewerId, at, notes, selfApproved: boolean },
  scan: { blocked: false, warnings: { path, rule }[], acknowledgedAt?, scannerVersion },
  createdAt
}
Install {
  _id, tenantId, userId, listingId, versionId,
  targetType: ResourceType, targetId: ObjectId,  // pre-allocated before the target exists
  state: 'pending' | 'active' | 'needs_auth' | 'failed' | 'orphaned' | 'disabled',
  error?: { code },                      // stable code when failed
  idempotencyKey, attempts, createdAt, updatedAt
}
ListingReport { _id, tenantId, listingId, versionId?, reporterId, reason, note, state, createdAt }
```

`Capability` is a closed union: `network:<host>`, `oauth:<host>`, `tools:<name>`,
`allowedTools:<name>`, `alwaysApply`, `modelInvocation`, `executableFiles`, `actions:<domain>`,
`needsCredentials`, `serverInstructions` (never emitted in v2.0 because the field is not
publishable, kept so the union is stable).

Removed from v1: `Install.mode` and `pin` (copy-only), `stats.score`, `scoreAt`, `activeInstalls`,
`favorites`, `ownerName`, the `action` kind, `card.iconUrl` [T1, T14, T22, T27, T6].

Versioning: publishing cuts a new `ListingVersion` from the source resource through the kind's
projector. Versions are never edited. `Listing.latestVersionId` and `card` move only on approval,
so nobody installs an unreviewed version.

Indexes (every one leads with `tenantId`) [T10]:

- `Listing {tenantId, slug}` unique.
- `Listing {tenantId, state, visibility, publishedAt: -1, _id: -1}` and
  `{tenantId, state, visibility, 'stats.installs': -1, _id: -1}`: all-kind browse.
- `Listing {tenantId, state, visibility, kind, publishedAt: -1, _id: -1}` and
  `{tenantId, state, visibility, kind, 'stats.installs': -1, _id: -1}`: per-kind browse.
  Category is a filter applied on these walks; a category index is added only if measurement
  says so.
- `Listing {tenantId, state, promoted, promotedRank}` partial on `promoted: true`.
- `Listing {tenantId, ownerId, updatedAt: -1}`: my listings.
- `Listing {tenantId, 'source.type', 'source.id'}` unique, partial on `source` existing.
- Token indexes from `applySearchTokens` (`{tenantId, nameTokens}`, `{tenantId, tagTokens}` and
  their reverses).
- `ListingVersion {tenantId, listingId, version}` unique; `{tenantId, 'review.state', createdAt}`
  for the queue.
- `Install {tenantId, userId, listingId}` unique; `{tenantId, listingId, state}` for takedown and
  update fan-out; `{tenantId, state, updatedAt}` for the repair sweep.
- `ListingReport {tenantId, listingId, reporterId}` unique; `{tenantId, state, createdAt}`.

## 3. Publish, review and takedown

```
 author edits resource -> "Publish" -> projector (allowlist) -> validation + scan + filters
   -> ListingVersion(review.state = pending), capabilities derived
   -> autoApprove(kind) and no capability widened vs the approved version?
        yes -> approved          no -> moderation queue
   -> approve: latestVersionId and card move; MCP materialized server updated (§4)
      reject:  notes required, version kept for audit
```

- Publishing needs `SHARE` on the source resource and the role permission `MARKETPLACE.PUBLISH`
  (default false for USER, true for ADMIN). Visibility is a separate step with its own checks (§6).
- Moderators hold `manage:marketplace` (`admin/capabilities.ts`, granted per tenant through
  `systemGrant` in the capability editor) [T21].
- Default `moderation.autoApprove: [prompt]`. Auto-approve covers a first version and any later
  version whose capabilities do not widen. Any widening (new host, tool, `allowedTools` entry,
  `alwaysApply`, executable file, action domain) re-queues [T24, T26].
- Self-approval: a moderator approving their own listing is recorded as a distinct audit action;
  `moderation.allowSelfApproval` (default `true`, so a single-admin tenant can operate) can be set
  `false` to require a second moderator [T26].
- Unpublish (author): `state = unlisted`. Hidden from browse and search; installs keep working.
- Takedown (moderator): `state = removed` with a reason, then a durable job (below).
- Reports: one per user per listing; they raise queue priority and nothing else. No auto-hide [T19].
- Audit: a new `marketplace` category and actions `marketplace.publish`, `.approve`,
  `.self_approve`, `.reject`, `.unlist`, `.takedown`, `.promote`, `.demote`, `.report`, added to
  the closed lists in `types/admin.ts` and emitted through `createAdminAuditEmitter`
  (`packages/api/src/admin/audit.ts`), fail-closed for approve, reject, takedown and promote [T23].

### Takedown job [T11]

Takedown writes `state = removed` (browse stops showing it at once) and enqueues a job row keyed by
`listingId`, processed under `cache/lock.ts`, resumable by an `Install._id` cursor, retried with
backoff, and visible to moderators until done. Steps:

1. MCP listing: delete every ACL row on the materialized server with one `deleteMany` by
   `resourceId`; mark the server disabled through the registry's own update path, which
   invalidates its read-through caches; then tear down live connections the way MCP server
   deletion does today. If that teardown proves replica-local in link 6, link 6 adds the
   cross-replica signal; the takedown is not complete without it.
2. Copies (agent, skill, prompt): for a security takedown the moderator chooses "disable copies",
   which sets `marketplace.disabled = true` on each copied resource. The flag lives on the
   resource the runtime already loads (agent document, skill document, prompt group), so the check
   adds no query. Without "disable copies" the copies stay and show a banner.
3. Installs move to `orphaned` (MCP) or `disabled` (disabled copies).

## 4. Install semantics per kind

Copy is the only mode for user-authored content [T1, TRIAGE "Disagreements"]. MCP is the exception:
one marketplace-owned server per listing.

| Kind | What the installer gets | Updates |
|---|---|---|
| prompt | A new prompt group owned by the installer, the version's prompt as `productionId`. | "Update available" with a diff; applying writes a new prompt version. |
| skill | A new skill owned by the installer (`source: 'marketplace'`, `sourceMetadata: {listingId, versionId}`), its files copied from the version snapshot. Written with `alwaysApply: false` and `skillStates[id] = false` [T7]. A name collision with the installer's own skills gets a numeric suffix. | Diff and apply; applying never re-enables `alwaysApply`. No auto-sync. |
| mcpServer | A per-user VIEW grant on the listing's materialized server, then the existing per-user authorization (OAuth through `MCPTokenStorage`, or the user's key through `customUserVars`). | The materialized server follows the latest approved version; re-authorization is required when the URL or OAuth host changes. |
| agent | A new agent owned by the installer, built from the version payload and created through the existing create path, so `filterAuthorizedTools` runs and `mcpServerNames` is recomputed [T3]. Actions are copied as spec, domain and auth type, without secrets [T2]. | Diff and apply. |

**Materialized MCP server.** On first approval of an `mcpServer` listing the marketplace creates one
`mcpServer` document from the payload (it must parse with `MCPServerUserInputSchema` unchanged,
then the existing `transformUserApiKeyConfig` and sanitizers), records it in
`Listing.materializedId`, and writes no OWNER row: no user owns it, so nobody edits it outside a new
version, and nobody's manual shares can collide with install grants [T4]. Later approvals update it
through the registry's update path. Installs write USER VIEW rows on it, which only the marketplace
writes and only uninstall or takedown remove. Why one server and not per-user copies: server names
are a tenant-wide namespace [T5], the config holds no user content, and credentials are per user
anyway. Link 6 must audit the readers of `mcpServer.author` and set it to the publishing user
without implying ownership.

**Agent dependencies** [T5]. `requires` lists `{listingId, minVersion}`. The install dialog shows
each: already installed at or above `minVersion`, installable inline, or unavailable. Dependencies
install first, each as its own idempotent install. The agent copy then rewrites every
`<tool>_mcp_<serverName>` key in `tools` and `tool_options`, and `mcpServerNames`, to the
materialized server's actual name, and rewrites skill references to the installer's skill copies.
A dependency that stays unavailable leaves its tools off; the agent still installs.

**State machine** [T18]:

```
 create Install(pending, targetId = new ObjectId(), idempotencyKey)
   -> create target with _id = targetId (idempotent: exists -> skip)
   -> target needs credentials?  yes -> needs_auth   no -> active
   -> any step throws a coded error -> failed (error.code), target removed if created
 needs_auth -> active          (user completes Connect)
 active -> orphaned            (MCP takedown)      active -> disabled (copy disabled by takedown)
```

The repair sweep picks `pending` rows older than a bound: if the target exists, it finishes the
row; if not, it retries creation up to `attempts`, then marks `failed`. Because `targetId` is
pre-allocated there are no untracked orphans. No multi-document transaction is claimed; the
existing create paths are not session-aware (`ServerConfigsDB.add` creates then grants).

Rules common to all kinds:

- One install per `(tenant, user, listing)`. Installing again re-runs the state machine for the
  same row. Another copy of an agent is the existing Duplicate on the user's copy [T15].
- Install needs the target kind's `USE` and `CREATE`, and `MARKETPLACE.USE`.
- Uninstall: MCP removes the user's VIEW row; copies are the user's, and uninstall offers to delete
  them. The source is never touched.

## 5. Credentials and content safety [T2, T16, T17]

A listing never carries secrets or author-private references.

1. **Per-kind allowlists.** Each projector builds the payload from named fields only; nothing is
   spread from a document.
   - `prompt`: name, command, category, prompt text, `numberOfGenerations`.
   - `skill`: name, description, body, `allowedTools`, `alwaysApply` (recorded as a capability,
     never applied on install), `disableModelInvocation`, text files up to the size cap. Binary
     files are refused in v2.0.
   - `mcpServer`: `url`, `type` (`streamable-http` or `sse` only), `title`, `description`, icon
     file, `apiKey: { source: 'user', authorization_type, custom_header? }`, `oauth.{authorization_url,
     token_url, scope, client_id when the author marks it public}`. Never `apiKey.key`,
     `client_secret`, `redirect_uri` (server-derived), `oauth_headers`, `serverInstructions`,
     `customUserVars` values, literal header values, `env`, `command`, `args`, `proxy`, OBO.
   - `agent`: name, description, instructions, provider, model, `model_parameters`, `tools`,
     `conversation_starters`, `category`, `artifacts`, `recursion_limit`,
     `hide_sequential_outputs`, `end_after_tools`, skill and MCP references (as `requires`),
     actions as `{ raw_spec, domain, auth.type, oauth authorization_url/client_url, scope }`.
     Dropped: `tool_resources`, `code_*`, `git_identity`, `support_contact`, `tool_kwargs`,
     `tool_options` (rebuilt from tools), `memory_scope`, `avatar` unless an uploaded file.
     Refused with a stable code: `edges`, `agent_ids`, `subagents` (multi-agent graphs are not
     publishable in v2.0), and `instructionsPrompt` (the author inlines it first).
2. **Scan.** Canonical payload JSON and every text file are scanned before a version is stored.
   Known token shapes (`sk-`, `ghp_`, `xox`, `AKIA`, JWTs, PEM blocks) and URL userinfo or
   credential-named query params hard-block with the field path, never the value. High-entropy
   strings are warnings the author must acknowledge and the moderator sees. Tenant content
   `filters` run on the same text.
3. **Fixture test per kind.** A source loaded with a secret in every known slot projects to a
   payload that contains none of them byte for byte. This proves the allowlist, not absence from
   free text; the scan is defense in depth.

Listing detail returns `ListingVersion.payload` only, never the source document. Installers bring
their own credentials through the existing flows; an install missing them is `needs_auth` with one
Connect step per dependency.

## 6. Permissions and visibility [T8, T28]

- `ResourceType.LISTING` with seeded `listing_viewer/editor/owner` roles. The author gets OWNER on
  first publish; co-maintainers get EDIT (may cut versions).
- Three tiers, all existing principals:
  - **Private**: owner and explicit users.
  - **Shared**: groups and roles through `PeoplePicker`.
  - **Everyone in this tenant**: a PUBLIC row, which needs the listing kind's `SHARE_PUBLIC`.
  The UI never uses the word "public"; PUBLIC rows are tenant-scoped already. A `ROLE:USER` grant is
  not used because principals carry the user's own role only.
- **Share-policy hook.** `packages/api/src/middleware/share.ts` gains a per-resource resolver for
  `LISTING` (the static map stays for other types). It loads the listing and: refuses any grant
  unless `state = published`; requires the kind's `SHARE_PUBLIC` for PUBLIC; refuses `expiredAt`
  on PUBLIC rows; and after the write calls one listing-owned method that recomputes `visibility`
  from the listing's ACL rows. `PermissionsController` and the CJS route only register it [T25].
  `visibility` may lag the ACL only for rows changed outside this path; the backfill command's
  reconcile step (§8) recomputes it.
- Browse needs `MARKETPLACE.USE`; publish `MARKETPLACE.PUBLISH`; moderate `manage:marketplace`.
- A listing's visibility never grants anything on its source.

## 7. Search and ranking

- `GET /api/marketplace/listings?kind=&category=&q=&sort=&cursor=&limit=` and
  `GET /api/marketplace/listings/:slug`, in `packages/api/src/marketplace/` with a one-line CJS
  route registration. Disabled flag: 404.
- **Two-fetch merge** [T10]. Branch A: `state = published, visibility = 'tenant'` walks the browse
  index. Branch B: listing ids from `findAccessibleResources(LISTING)` for the caller's principals,
  capped at 1,000 ids (beyond that, Branch B shows the newest 1,000 and the response says so),
  queried as `_id: {$in}` with the same sort. Each branch fetches `limit + 1`; the server merges by
  the sort key and `_id`, and the cursor carries both branch positions. "Shared with me" is a
  filter that runs Branch B only.
- **Sorts**: `newest` (`publishedAt`) and `popular` (`stats.installs`, monotonic, with the agent
  walk's catch-up). The cursor format is versioned and names its ordering; mismatch is 409
  `cursor_ordering_mismatch`. v1's `oldest`, `author` and `name` sorts are not offered on the v2
  page; v1's own list keeps them [T14, T26].
- **Search** [T9]: `q` is tokenized with `computeSearchTokens` and matched on `nameTokens` or
  `tagTokens` (prefix, index-backed, DocumentDB-safe). With `q`, results are sorted in memory over a
  capped candidate set (500), as user search does today. No `$text`, no Atlas or Meili.
- **Promoted** rail: one indexed query on the promoted index, filtered to tenant visibility.
- **No N+1**: per page, in parallel: `Install.find({userId, listingId: {$in: pageIds}})` and one
  `User.find({_id: {$in: ownerIds}})` for author names [T22].
- **No caching in v2.0**: the reads are indexed and small; there is no generation counter.

## 8. Relationship to v1 (no mirror, no dual write) [T12, T13]

- v1 is untouched: `/api/agents`, `/api/agents/categories`, `agent.is_promoted`, `agentCategory`,
  `interface.marketplace`, and the agent selector, mention menu and schedule pickers.
- v1 sharing and v2 listings are different things: v1 shares a live agent, v2 publishes a reviewed
  version others copy. v2 does not mirror v1 and has no dual write.
- When the route switches (link 11), `workspace/marketplace` renders the v2 page. Its Agents tab
  has a "Shared with you" section driven by the v1 list API, so nobody loses an agent they could see
  before. `/:category` maps to the category filter.
- Source deletion (`v1.js`, `packages/api/src/agents/deletion.ts`, `packages/api/src/user/erasure.ts`,
  and the skill, prompt and MCP delete paths) sets `Listing.source = null`; existing versions and
  installs are unaffected. User erasure also unlists the user's listings.
- **Optional assisted backfill** (owner decision 6), an admin command, not a migration:
  enumerate tenant ids under `runAsSystem`, then for each tenant run inside
  `tenantStorage.run({ tenantId })`; walk agents with a PUBLIC, ROLE or GROUP VIEW grant by `_id`
  cursor in batches of 200; for each, project, scan and write `Listing` (upsert on
  `{tenantId, source}`), `ListingVersion` (upsert on `{tenantId, listingId, version}`) and the
  `LISTING` OWNER row (upsert on the ACL principal key), stamping `tenantId` and search tokens by
  hand where `bulkWrite` is used. Versions land `pending` in the queue, or `draft` with the scan
  findings when blocked; nothing is auto-published. A per-tenant marker records the last cursor and
  completion. A `--reconcile` mode recomputes `visibility` for every listing.

## 9. Configuration and admin controls [T21]

```yaml
marketplace:
  enabled: false                  # yaml-only; false keeps today's behavior exactly
  kinds: [prompt, skill, mcpServer, agent]
  moderation:
    autoApprove: [prompt]         # first versions and non-widening updates only
    allowSelfApproval: true
  publish:
    maxListingsPerUser: 50        # Mongo count
    maxVersionsPerDay: 20         # Mongo count
  skills:
    maxFileBytes: 1048576
    maxVersionBytes: 5242880
```

- New top-level `marketplace` in `configSchema`, every field defaulted to reproduce today.
  `marketplace` joins `BASE_PRINCIPAL_CONFIG_SECTIONS` (tenant base only, no role, group or user
  overrides); `marketplace.enabled` joins `BASE_ONLY_CONFIG_PATHS`.
- Role permissions stay in `interface.marketplace`: `use` exists, `publish` is added.
- `MarketplaceAdminSettings` gains the `PUBLISH` toggle only; `manage:marketplace` is granted in the
  admin capability editor.
- Moderation queue at `/workspace/marketplace/review`; promote, demote and takedown from the
  listing detail for moderators.

## 10. Threat model

| Threat | Mitigation |
|---|---|
| Author changes behavior after approval | Installs are built from immutable approved versions; nothing runs the author's live resource [T1]. Updates reach a user only when they apply a diff. Capability widening re-queues. |
| Author credentials used by installers | Payloads never carry secrets (§5). No agent VIEW grants are created, so `hasAccessViaAgent` gives installers nothing; agent copies pass `filterAuthorizedTools` [T2, T3]. Admin-credentialed MCP listings are out of v2.0. |
| Malicious MCP endpoint, SSRF | Only `streamable-http` and `sse` (SSRF-safe connect); `stdio` and `websocket` refused [T6]. URL and OAuth hosts resolved fail-closed at publish and install, and by the existing guards at connect; `mcpSettings.allowedDomains/allowedAddresses` apply because the server is a normal registry entry. |
| OAuth phishing | OAuth host shown beside the server host in the queue and install dialog and must share its registrable domain unless a moderator overrides; `redirect_uri` is server-derived [T17]. |
| Actions inside agent copies | `domain`, OpenAPI `servers[].url` and OAuth URLs checked against `actions.allowedDomains/allowedAddresses` at publish and install [T6]. |
| Prompt injection in skills, prompts, instructions | Shown verbatim with a notice. `alwaysApply`, `allowedTools`, model invocation and executable files are capabilities that force review; skill installs are inactive with `alwaysApply` off [T7]. Remote MCP tool descriptions come from the server at connect; the tool names seen at review are shown at install. |
| Remote MCP tool drift | Not detected in v2.0 (owner decision 8). |
| Tenant isolation | Isolation plugin on all four collections; hand-stamped `tenantId` wherever `bulkWrite` is used; a test asserts a tenant-A listing is invisible and uninstallable from tenant B by direct id and slug. |
| Abuse | Caps by Mongo count; per-minute burst limiters from `packages/api` factories; one report per user per listing; no auto-hide [T19, T20]. |
| Impersonation | Slugs and names checked against reserved words and promoted listings; the author is shown from the user record. |
| Data disclosure | Detail never returns the source. Stable codes: `LISTING_NOT_FOUND`, `LISTING_FORBIDDEN`, `LISTING_SECRET_DETECTED` (field path only), `LISTING_FIELD_UNSUPPORTED`, `LISTING_TRANSPORT_UNSUPPORTED`, `LISTING_HOST_UNRESOLVED`, `INSTALL_DEPENDENCY_MISSING`, `INSTALL_NAME_CONFLICT`. |

## 11. Performance and reliability

- Query budget per endpoint, asserted in tests [T30]: list is at most 2 listing queries, 1 ACL
  query, 1 install query and 1 user query, all parallel after the principal lookup; detail is 3.
  Lighthouse measures the page's LCP only.
- `stats.installs` is a direct `$inc` on install and `$inc -1` on uninstall, in the request.
- Failure modes: moderation backlog never blocks existing installs; a removed dependency marks
  installs `orphaned` rather than failing the agent at chat time; a stuck takedown job stays visible
  and retries.

## 12. UI

All screens compose `@librechat/client` primitives (`OGDialogTemplate`, `DropdownPopup` with
`Ariakit.MenuButton`, `TooltipAnchor`, `InfoHoverCard`, `Skeleton`, `Button`), semantic theme roles
only, strings through `useLocalize`. The v1 grid, `CategoryTabs`, `SearchBar`, `SortDropdown` and
the detail content generalize into kind-aware versions.

```
 Marketplace                                 [Search.........] [Sort v] [Mine]
 [All] [Agents] [MCP servers] [Skills] [Prompts]   [Shared with me]
 Category: [All] [Productivity] [Code] ...
 Promoted ------------------------------------------------------------------
 [icon] Name   kind badge  (installed)  author . 1.2k installs . v4
```

Detail (`/workspace/marketplace/l/:slug`): Overview, Capabilities, Versions, Requires. Capabilities
show hosts, OAuth host, tools, `alwaysApply`, executable files, and "needs your credentials".

Install dialog: dependency list with inline installs, then one Connect step per credentialed
dependency; skills end with an explicit "Turn on" choice, off by default.

Publish wizard: Listing details, Review (projected payload, capabilities, scan warnings to
acknowledge), Visibility (Private, Shared, Everyone in this tenant), then Submit or Publish.

Moderation queue: pending versions oldest first with capability diff against the approved version,
report count, self-approval marker.

## 13. Stack

Every link is behind `marketplace.enabled`, passes on its own, changes no v1 behavior, and names
the CJS files it touches, which gain registration only [T25, T29]. Sizes include tests.

| # | Link | Contents | CJS touched | Size |
|---|---|---|---|---|
| 1 | Listing model and ACL type | `Listing`, `ListingVersion` schemas, indexes, search tokens; `ResourceType.LISTING`, seeded roles; LISTING share-policy hook and `visibility` method; `MARKETPLACE.PUBLISH`, `manage:marketplace`; `marketplace` config schema and base-only registration; audit category and actions. | `routes/accessPermissions.js`, `middleware/accessResources` (registration) | ~1,100 |
| 2 | Read API | List (two-fetch merge, cursors, tokens), detail, promoted; data-provider types, keys, services. | one route file | ~900 |
| 3 | Publish: prompt and skill | Kind registry, prompt and skill projectors, skill file snapshot, scan, filters, caps, burst limiter, publish endpoint, auto-approve path. | route registration, limiter wrapper | ~1,200 |
| 4 | Moderation | Queue, approve, reject, self-approval, unlist, promote, reports, takedown job framework (hide plus job row, no install fan-out yet). | route registration | ~1,000 |
| 5 | Install core: prompt and skill | `Install` schema, state machine, pre-allocated `targetId`, repair sweep, prompt and skill installers (inactive, `alwaysApply` off, name suffix, `source: 'marketplace'`), uninstall, update apply, takedown fan-out for copies with `marketplace.disabled` checks. | route registration | ~1,300 |
| 6 | MCP kind | Projector, transport refusal, fail-closed resolution, OAuth host rule, materialized server, VIEW installs, `needs_auth`, takedown: ACL delete, registry invalidation, connection teardown (cross-replica if needed). | none expected | ~1,200 |
| 7 | Agent kind | Projector allowlist and refusals, action secret stripping and domain checks, `requires`, dependency-first install, tool-key and skill-ref rewrite through the existing create path, disabled-copy check at load. | `v1.js` only if the create path must be exported to `packages/api`; otherwise none | ~1,400 |
| 8 | Browse, detail and install UI | Kind chips, generalized grid and detail, install dialog, mounted at a flag-gated `/workspace/marketplace/v2` route. | none | ~1,400 |
| 9 | Publish and moderation UI | Publish wizard from each resource's menu, queue page, `PUBLISH` admin toggle. | none | ~1,300 |
| 10 | Assisted agent backfill (optional) | Admin command per §8 with reconcile mode. | a script entry | ~600 |
| 11 | Route switch | `workspace/marketplace` renders v2 when enabled, with the "Shared with you" section on v1's API; old links map. | none | ~300 |

Linear order; each link builds on the previous one. 5 depends on 3 and 4; 6 and 7 need 5 (install
lifecycle); 7 needs 6 for MCP dependencies; 8 needs 2 and 5 to 7; 11 needs 8 and 9 so the
moderation UI exists before the flag can be turned on. The librechat.ai config reference and admin
guide follow link 11 in the other repository.

## 14. Owner decisions

1. **Agents: copy-only or reference.** Recommendation: copy-only in v2.0. Reference to the live
   agent defeats review, runs author action keys and opens `hasAccessViaAgent`. A reference to an
   approved snapshot is possible later, but needs a versioned runtime resolver and a system owner
   that do not exist today.
2. **Visibility tiers.** Recommendation: Private (users), Shared (groups, roles), Everyone in this
   tenant (PUBLIC with the kind's `SHARE_PUBLIC`). Drop the v1 idea of a `ROLE:USER` grant, which
   misses admins and custom roles.
3. **v2.0 scope.** Recommendation: ship prompt, skill, MCP server and agent (copy), newest and
   popular sorts, token search, promoted rail, reports to the queue, takedown job. Defer standalone
   actions, admin-credentialed MCP listings, pinning, trending, favorites, ratings, auto-hide,
   external search, tool drift detection, binary skill files and multi-agent graphs.
4. **MCP install model.** Recommendation: one marketplace-owned server per listing with per-user
   VIEW and per-user credentials, not per-user copies (tenant-wide name space, nothing user-owned in
   the config).
5. **Admin-credentialed MCP servers** (publisher's key, users never see it). Recommendation: not in
   v2.0; admins keep sharing them through existing MCP sharing. If wanted later: `manage:mcpservers`
   holders only, never Everyone in this tenant, enforced in the share-policy hook.
6. **v1 agents.** Recommendation: no automatic mirror. Ship link 10 only if the owner wants
   existing shared agents seeded into the queue; it never auto-publishes.
7. **Self-approval default.** Recommendation: allowed and separately audited by default
   (`allowSelfApproval: true`) so single-admin tenants work; large tenants set it `false`.
8. **Remote MCP tool drift.** Recommendation: v2.1; v2.0 records and shows the tool names seen at
   review.
