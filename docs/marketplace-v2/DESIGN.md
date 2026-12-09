# Marketplace v2: one listing model for agents, tools, MCP servers, skills and prompts

Status: design, phase 1. Nothing here is built. Base: `origin/dev` at `8930bb43fa`.

## 0. Goal and non-goals

One marketplace where a user can publish, discover, install and share agents (as today), tool
actions, MCP servers, skills and prompts, through one `Listing` type that a new kind can join by
adding a payload schema and an installer, not a new collection or page.

Non-goals for v2: paid listings, ratings with free-text reviews, cross-deployment federation (a
public registry shared between LibreChat installs), and executing anything at publish time.

## 1. What exists today (read on `origin/dev`)

| Area | Where | What matters for v2 |
|---|---|---|
| Agent marketplace list | `api/server/controllers/agents/v1.js` `getListAgentsHandler` (l.1208), `packages/api/src/agents/marketplace.ts` | The "marketplace" is the agent list filtered by ACL: `findAccessibleResources` plus `findPubliclyAccessibleResources(AGENT)`. Filters `category`, `promoted`, `search` (escaped regex on name/description), `mine`. |
| Ordering and cursors | `packages/data-schemas/src/methods/agent.ts` (l.154-560) | Versioned cursors per sort (`newest`, `oldest`, `popular`, `author`, legacy `recent`), 409 `cursor_ordering_mismatch`, popular catch-up window. Indexes `{tenantId, createdAt, _id}`, `{tenantId, favoriteCount, _id}`. |
| Categories, promoted | `schema/agentCategory.ts`, `getAgentCategories` (v1.js l.1718), `agent.is_promoted` | Categories are per tenant (`{value, tenantId}` unique). Promoted is a boolean on the agent, set by admins. |
| MARKETPLACE permission | `packages/data-provider/src/permissions.ts` (`PermissionTypes.MARKETPLACE`, only `USE`), `packages/api/src/app/permissions.ts` l.634, `interface.marketplace.{use,retryDelaysMs}` in `config.ts` l.4398 | Gates the page only; visibility is all ACL. |
| Client | `client/src/components/Agents/*` (`Marketplace.tsx`, `VirtualizedAgentGrid.tsx`, `CategoryTabs.tsx`, `SortDropdown.tsx`, `AgentDetailContent.tsx`, `MarketplaceAdminSettings.tsx`), routes `workspace/marketplace[/:category]` in `client/src/routes/index.tsx` | Workspace page, virtualized grid, detail sheet, admin settings dialog. |
| Agent tool catalog | `client/src/components/SidePanel/Agents/Tools/MarketplaceCatalog.tsx`, `items/types.ts` (`AgentItemKind = builtin, tool, mcp, skill, action`) | An in-builder picker, not a sharing surface. Its kind vocabulary is a useful precedent. |
| ACL | `schema/aclEntry.ts`, `packages/api/src/acl/accessControlService.ts`, `ResourceType` and `PermissionBits` (VIEW 1, EDIT 2, DELETE 4, SHARE 8, VIEW_INSIGHTS 16) in `data-provider/src/accessPermissions.ts`, `AccessRoleIds` (`<type>_viewer/editor/owner`) | Principals USER, GROUP, ROLE, PUBLIC; tenant-scoped; public branch has its own index. Sharing UI: `client/src/components/Sharing/GenericGrantAccessDialog.tsx`, `PeoplePicker/`, `PublicSharingToggle.tsx`. |
| Admin capabilities | `packages/data-schemas/src/admin/capabilities.ts` (`manage:agents`, `manage:mcpservers`, `manage:skills`, `manage:prompts`), `systemGrant` | Where a `manage:marketplace` capability belongs. |
| MCP servers | `schema/mcpServer.ts` (`{serverName, tenantId}` unique, `config: Mixed`), `packages/api/src/mcp/registry/db/ServerConfigsDB.ts` | User servers are encrypted (`encryptConfig`), ACL-shared, and sanitized on write: `sanitizeConfigHeaderMaps` strips credential placeholders from `headers`/`requestHeaders`, `sanitizeUserManagedOAuthConfig` drops `audience` and blocked OAuth URL params. Admin-source `apiKey.key` and `oauth.client_secret` are author secrets that sharing lets others use without seeing. |
| SSRF guards | `packages/api/src/auth/domain.ts` (`isMCPDomainAllowed`, `isActionDomainAllowed`, `isOAuthUrlAllowed`, `resolveHostnameSSRF`, `isSSRFTarget`), `packages/api/src/mcp/domainValidation.ts`, `mcpSettings.allowedDomains/allowedAddresses` (config.ts l.6064), `oauth/hardenedFetch.ts` | Applied at connect time and OAuth fetch. Marketplace adds no new egress path if installs go through the same registry. |
| Per-user MCP credentials | `mcp/oauth/tokens.ts` (`MCPTokenStorage`, per user and server), `customUserVars` in `pluginAuth` | Already per user. An installer authorising a server is the existing flow. |
| Actions | `schema/action.ts` (`metadata.api_key`, `oauth_client_id/secret`, `domain`), duplicate path v1.js l.885 strips `sensitiveFields` by denylist | Actions belong to an agent, not standalone. |
| Skills | `schema/skill.ts` (`source: inline/github/notion`, `sourceMetadata`, `allowedTools`, `fileCount`, files in `skillFile`), `packages/api/src/skills/*`, GitHub sync in `skills/sync/*`, deployment skills in `skills/deployment.ts` | Skills carry files and `allowedTools`; GitHub sync already models "mirror an upstream and track SHA". |
| Prompts | `schema/promptGroup.ts` (`productionId`, `command`, `category`, `numberOfGenerations`), `schema/prompt.ts` | Group plus versioned prompts; `productionId` is the published pointer. |
| Tenancy | `data-schemas/src/config/tenantContext.ts` (`tenantStorage`, `runAsSystem`, `scopedCacheKey`), `models/plugins/tenantIsolation.ts` (`tenantPartitionFilter`, strict mode) | Every new collection uses the plugin; cache keys go through `scopedCacheKey`. |
| Caching and limits | `packages/api/src/cache/*` (`cacheFactory`, `lock.ts`, `principals.ts`), `api/server/middleware/limiters/*` | Redis-or-memory Keyv, a lock helper, cached principal sets. |

## 2. Data model and versioning

Three new collections in `packages/data-schemas`, all with the tenant isolation plugin.

```ts
Listing {
  _id, tenantId,
  kind: 'agent' | 'mcpServer' | 'action' | 'skill' | 'prompt',  // registry, extensible
  slug,                       // unique per tenant, stable URL
  ownerId, ownerName,         // author, denormalized name for the card
  source: { type: ResourceType, id: ObjectId } | null,  // the live resource it was cut from
  state: 'draft' | 'pending' | 'published' | 'rejected' | 'unlisted' | 'removed',
  latestVersionId, latestVersion: string,               // last approved version
  card: { name, summary, iconUrl, category, tags[] },  // copy of latest card for list reads
  stats: { installs, activeInstalls, favorites, reports, score, scoreAt },
  promoted: boolean, promotedRank?: number,
  createdAt, updatedAt, publishedAt, removedAt?, removedReason?
}
ListingVersion {             // immutable once state leaves 'pending'
  _id, tenantId, listingId, version,  // semver-ish string, monotonic per listing
  kind, payload,             // kind-specific, validated by the kind's zod schema
  payloadHash,               // sha256 of canonical JSON, used for dedupe and audit
  requires: { kind, listingId?, name }[],  // e.g. agent -> its MCP servers, skills
  capabilities: string[],    // derived: 'network', 'code', 'files', 'tools:<n>', 'oauth'
  changelog, review: { state, reviewerId, at, notes },
  secretScan: { passed: boolean, scannerVersion, findings: number },
  createdAt
}
Install {
  _id, tenantId, userId, listingId, versionId,
  mode: 'reference' | 'copy',
  pin: 'latest' | 'exact',
  targetType: ResourceType, targetId: ObjectId,       // what was created or granted
  state: 'active' | 'needs_auth' | 'update_available' | 'orphaned',
  createdAt, updatedAt
}
ListingReport { _id, tenantId, listingId, versionId?, reporterId, reason, note, state, createdAt }
```

Kind payloads are a discriminated union in `packages/data-provider` (one zod schema per kind) so
client and server share one contract. A new kind adds: a payload schema, a `toPayload(resource)`
projector, an installer, and a card renderer. Nothing else changes.

Versioning: publishing cuts a new `ListingVersion` from the live source resource through the
kind's projector. Versions are never edited; a fix is a new version. `Listing.latestVersionId`
moves only on approval, so installers never see an unreviewed version.

Indexes (each prefixed by `tenantId`, which the isolation plugin adds to every query):

- `Listing {tenantId, slug}` unique.
- `Listing {tenantId, state, kind, publishedAt: -1, _id: 1}`: newest per kind.
- `Listing {tenantId, state, kind, 'stats.score': -1, _id: 1}`: popular per kind.
- `Listing {tenantId, state, kind, 'card.category': 1, publishedAt: -1, _id: 1}`.
- `Listing {tenantId, state, promoted: 1, promotedRank: 1}` partial on `promoted: true`.
- `Listing {tenantId, ownerId, updatedAt: -1}`: "my listings".
- `Listing {tenantId, 'source.type', 'source.id'}` unique partial: one listing per resource.
- Text: Atlas Search or MeiliSearch when configured (the repo already has a Meili logger), else a
  `$text` index on `card.name, card.summary, card.tags` with a weighted score. No unanchored regex.
- `ListingVersion {listingId, createdAt: -1}`, `{tenantId, 'review.state', createdAt: 1}` (queue).
- `Install {tenantId, userId, listingId}` unique; `{listingId, versionId}` for update fan-out.
- `ListingReport {tenantId, state, createdAt: 1}`, `{listingId, reporterId}` unique (one per user).

## 3. Publish, review and takedown

```
 author edits resource -> "Publish" -> projector builds payload -> secret scan + validation
   -> ListingVersion(review.state = pending)
   -> tenant policy: autoApprove(kind, author role)?  yes -> published
                                                      no  -> moderation queue
   -> moderator approves -> Listing.latestVersionId moves, card copied, caches bumped
                rejects  -> author sees notes, version stays rejected (kept for audit)
```

- Publishing needs the source resource's `SHARE` bit plus a new `MARKETPLACE.PUBLISH` permission
  (role-level, default false for USER, true for ADMIN). Public visibility additionally needs the
  kind's existing `SHARE_PUBLIC` permission, so v2 never widens who can make something public.
- Moderation is per tenant. A moderator is anyone with the new `manage:marketplace` capability
  (`admin/capabilities.ts`), grantable per tenant through `systemGrant`. Config chooses
  auto-approve per kind; the default auto-approves `prompt` and `agent` without tools and
  queues `mcpServer`, `action`, `skill` and agents that carry tools, actions or MCP servers.
- A version auto-returns to the queue when its `capabilities` widen compared with the approved
  one (new domain, new tool, new `allowedTools` entry), even under auto-approve.
- Unpublish (author): `state = unlisted`. Hidden from browse and search, existing installs keep
  working, direct link shows "no longer listed".
- Takedown (moderator): `state = removed` with a reason. Hidden everywhere; reference installs
  are revoked (ACL grant removed, `Install.state = orphaned`); copy installs stay with the user
  but show a banner, and the moderator may also choose "disable copies" for a security takedown,
  which sets a `disabledByTakedown` flag the runtime checks for MCP and actions.
- Every transition writes an audit record through the existing `auditLog` (`admin/auditLog.ts`).

## 4. Install semantics per kind

| Kind | Default mode | What the installer gets | Updates |
|---|---|---|---|
| agent | reference | A VIEW ACL grant on the source agent (today's behaviour), pinned to the approved version through `agent.versions`. | Follows `latest` automatically unless pinned. |
| agent | copy ("Duplicate") | A new agent owned by the installer, built from the version payload; tools, MCP servers and skills resolved by `requires`; action secrets never copied. | None; the copy is the user's. "Update available" badge with a diff. |
| mcpServer | copy | A new user `mcpServer` document built from the payload (URL, transport, OAuth metadata without `client_secret`, `customUserVars` declarations, no values), then the existing authorise flow (OAuth per user, or the user's own key into `pluginAuth`). | Badge; user re-applies, re-authorise only when the URL or OAuth issuer changed. |
| mcpServer | reference (admin listings only) | VIEW grant on a server whose credentials are admin-owned, exactly today's sharing. Only `manage:mcpservers` holders may publish in this mode. | Follows the server. |
| action | copy | A draft action attached to an agent the user picks, OpenAPI spec and auth type, no key; the user supplies credentials. | Badge. |
| skill | reference | VIEW grant on the skill (skills already resolve through ACL). | Follows `latest`. |
| skill | copy | A new skill plus copied `skillFile`s, `source: 'marketplace'`, `sourceMetadata: {listingId, versionId}`, reusing the GitHub sync update path. | Badge, or auto-sync if the user opts in. |
| prompt | copy | A new prompt group with the version's prompt as `productionId`. | Badge. |

Rules common to all kinds:

- Install is idempotent per `(user, listing)`; a second install of the same listing updates the
  `Install` row instead of creating a duplicate resource.
- Dependencies: installing an agent lists its `requires` first. Each missing MCP server or skill
  is either already available to the user (no action), installable from the marketplace (offered
  inline), or unavailable (agent installs, the dependent tool stays off with a clear state).
- Uninstall removes the ACL grant (reference) or offers to delete the copy (copy); it never
  deletes the source.
- Pinning: `pin: 'exact'` keeps a reference install on `versionId`; for agents this uses the
  existing version history. Skills and MCP reference installs are always `latest` in v2.0 (open
  question 3).

## 5. Credentials

A listing never carries secrets. This is enforced three ways, and each is tested on its own:

1. Allowlist projection. Each kind's `toPayload` builds the payload from named fields only;
   nothing is spread from the source document. For `mcpServer` the projector emits `url`,
   `type`, `title`, `description`, `iconPath`, `oauth.{authorization_url, token_url, scope,
   redirect_uri, client_id when the author marks it public}`, `customUserVars` keys and
   descriptions, and header names whose values are only `{{user var}}` placeholders. It drops
   `apiKey.key`, `oauth.client_secret`, every literal header value, `env`, `command`, `args`
   (stdio is not publishable, see threat model) and OBO settings. The duplicate path's denylist
   (`sensitiveFields` in v1.js l.888) is the pattern v2 deliberately does not copy.
2. Secret scan. The canonical payload JSON is scanned before a version is stored: known token
   shapes (`sk-`, `ghp_`, `xox`, `AKIA`, JWTs, PEM blocks, long high-entropy strings in values,
   `user:pass@` in URLs, query params named `key/token/secret/sig`). A hit blocks publishing with
   the path of the field, never the value. `secretScan` on the version records that it ran and
   with which scanner version.
3. Proof of absence. The version also stores `payloadHash`; a test fixture per kind builds a
   source loaded with secrets in every known slot and asserts the projected payload contains
   none of them byte for byte. The client never receives the source document for a listing it
   does not own; listing detail reads only `ListingVersion.payload`.

Installers bring their own credentials through the existing flows: MCP OAuth per user
(`MCPTokenStorage`), `customUserVars` per user (`pluginAuth`), action keys per user. An install
with missing credentials is `needs_auth`, and the UI shows one "Connect" step per dependency.

## 6. Permissions and visibility

- The `Listing` is a new ACL resource: `ResourceType.LISTING` with `listing_viewer/editor/owner`
  roles. The owner gets OWNER on publish. Co-maintainers get EDIT (can cut versions).
- Visibility uses the same ACL principals, so there is no second permission system:
  private = owner plus explicit USER/GROUP grants (a "shared with me" listing);
  org = ROLE or GROUP grants, or a tenant-wide grant (open question 1);
  public = a PUBLIC entry, which requires `SHARE_PUBLIC` for the kind.
- Browse needs `MARKETPLACE.USE`. Publish needs `MARKETPLACE.PUBLISH`. Moderate needs
  `manage:marketplace`. Install needs the target kind's own `USE` (and `CREATE` for copies),
  so a user who cannot create MCP servers cannot install one as a copy.
- A listing's visibility never grants anything on the source: a reference install creates its own
  ACL grant through `accessControlService.grantPermission`, recorded on the `Install` row so it
  can be revoked on uninstall or takedown.
- Sharing UI reuses `GenericGrantAccessDialog`, `PeoplePicker` and `PublicSharingToggle` with
  `ResourceType.LISTING`.

## 7. Search and ranking

- One endpoint, `GET /api/marketplace/listings?kind=&category=&q=&sort=&cursor=&limit=`, in
  `packages/api/src/marketplace/` with a thin route in `/api`. `kind` accepts a list.
- Visibility filter: resolve the caller's principals once (cached by `cache/principals.ts`),
  then one query: `state = published AND (PUBLIC grant OR _id in accessibleIds)`. For large
  tenants the public branch is a field, not a join: `Listing.visibility = 'public'` is kept in
  sync with the PUBLIC ACL entry by the grant service, so the common query is a pure index walk;
  non-public accessible ids come from the existing ACL index and are bounded per page.
- Sorts: `newest`, `popular`, `trending`, `name`. Cursors reuse the agent marketplace design:
  opaque, versioned, naming their ordering, 409 `cursor_ordering_mismatch` on mismatch.
  `popular` uses `stats.score` (installs and favorites with time decay, recomputed by a
  batched job, written with `scoreAt`), so the sort key is stored and index-backed instead of
  computed per request, avoiding the catch-up logic the agent `popular` walk needs.
- Promoted: a separate small query (`promoted = true` ordered by `promotedRank`) shown as a rail.
- No N+1: list reads return `card` and `stats` from the `Listing` row only. Author names are
  denormalized at publish and refreshed by a user rename hook. Per-user state ("installed",
  "update available", favorite) is one `Install.find({userId, listingId: {$in: pageIds}})` and
  one favorites lookup per page, in parallel with nothing else serial.
- Caching: category counts and the promoted rail per tenant in Keyv (`scopedCacheKey`), TTL 60 s,
  and a per-tenant `marketplace:gen` counter bumped on every publish, approve, takedown or
  promote; cache keys include the generation, so invalidation is one INCR, never a scan. List
  pages are not cached (they depend on the caller's ACL). React Query keys live in
  `packages/data-provider/src/keys.ts`; mutations invalidate `listings`, `listing(id)` and
  `installs`.

## 8. Migration from v1 (no breaking changes)

- v1 routes (`GET /api/agents`, `/api/agents/categories`), the `workspace/marketplace` page,
  `agent.is_promoted`, `agentCategory`, and `interface.marketplace` keep working unchanged while
  `marketplace.v2.enabled` is false, and keep working after it is true (the agent selector, mention
  menu and schedule pickers read `/api/agents` regardless of the marketplace).
- Backfill: a resumable, idempotent migration (`_id` cursor, batches of 500, one `bulkWrite`
  per batch, run with `runAsSystem` per tenant) creates one `kind: 'agent'` `Listing` per agent
  that has a PUBLIC or ROLE/GROUP VIEW grant, with `source` pointing at the agent, a
  `ListingVersion` projected from the agent's current version, `state = published` (these were
  already visible; they skip the queue), `promoted` copied from `is_promoted`, categories mapped
  one to one. It never touches the agent or its ACL entries.
- Dual write while both exist: agent share, unshare, promote and delete hooks update the mirror
  listing. One writer: the v1 fields stay authoritative for v1 until a later release removes v1.
- When v2 is enabled the `workspace/marketplace` route renders the v2 page with `kind=agent`
  preselected, so old links and bookmarks land in the same place. `/:category` maps to the
  category filter.
- Mixed versions during a rolling deploy: v2 reads tolerate agents without a mirror (they simply
  do not appear in v2 until backfilled); old replicas ignore the new collections.

## 9. Configuration and admin controls

```yaml
marketplace:
  enabled: false              # feature flag; false keeps v1 exactly as today
  kinds: [agent, prompt, skill, mcpServer, action]   # which kinds are listable
  moderation:
    autoApprove: [prompt]     # kinds that skip the queue; agents with tools never do
    requireReviewOnCapabilityChange: true
  publish:
    maxListingsPerUser: 50
    maxVersionsPerDay: 20
  mcp:
    allowReferenceInstall: adminOnly   # adminOnly | never
  reports:
    autoHideThreshold: 5      # distinct reporters before a listing is hidden pending review
  ranking:
    scoreHalfLifeDays: 14
```

- Lives under a new top-level `marketplace` key in `configSchema`
  (`packages/data-provider/src/config.ts`), every field defaulted to reproduce today. Role-seeded
  permission fields stay in `interface.marketplace` (`use` exists; add `publish`), following
  `PERMISSION_TYPE_INTERFACE_FIELDS`.
- Tenant overrides go through the existing admin config store (`admin/config.ts`), so each tenant
  can pick its own moderation policy.
- Admin UI: the existing `MarketplaceAdminSettings` dialog gains publish/moderate toggles; a
  moderation queue page sits under the workspace; promote, demote and takedown act from the
  listing detail for moderators.

## 10. Threat model

| Threat | Mitigation |
|---|---|
| Malicious MCP endpoint (SSRF to internal hosts, metadata IPs) | Payload URL validated at publish and again at install and connect with `isMCPDomainAllowed` and `resolveHostnameSSRF`; `mcpSettings.allowedDomains/allowedAddresses` apply unchanged because the installed server goes through the same registry. OAuth endpoints checked with `isOAuthUrlAllowed`; fetches use `hardenedFetch`. Moderators see the resolved host and IP class in the queue. DNS rebinding is covered by connect-time resolution, not publish-time. |
| stdio MCP servers (arbitrary command) | Not publishable. The projector refuses `type: stdio`; only remote transports (`streamable-http`, `sse`, `websocket`) list. |
| Credential exfiltration through placeholders | Header maps pass `sanitizeConfigHeaderMaps` and OAuth `sanitizeUserManagedOAuthConfig` on install, same as user-created servers today, so a listing cannot name `{{LIBRECHAT_USER_*}}` or OBO placeholders. |
| Prompt injection in skills, prompts, tool descriptions | Content is data: shown verbatim in detail with a "contains instructions to the model" notice; skill `allowedTools` and MCP tool lists are surfaced as capabilities and widening them forces review. Installed skills keep the user's tool approval settings; a listing cannot set `disableModelInvocation: false` on a skill the tenant forces to manual. Tool descriptions from MCP servers are fetched at connect, not trusted from the listing. |
| Privilege escalation through a shared agent with tools | A reference-installed agent runs tools with the installer's credentials, never the author's: MCP servers resolve per user, actions need the installer's key. Admin-credentialed MCP servers in an agent require the installer to have their own VIEW on that server (today's `hasAccessViaAgent` logic is reviewed so a marketplace grant does not imply server access). |
| Tenant isolation | Every collection has the isolation plugin in strict mode; caches use `scopedCacheKey`; the backfill runs per tenant. Cross-tenant listing is out of scope. A test asserts a tenant-A listing is invisible and uninstallable from tenant B, including by direct id. |
| Supply-chain swap (author changes behaviour after approval) | Versions are immutable; `latestVersionId` moves only on approval; capability widening re-queues; installs can pin. |
| Rate limits and abuse | New limiters in `middleware/limiters` (Keyv-backed like `shareLimiters.js`): publish (per user per day), install (per user per minute), report (per user per day), search (per user per minute). Per-user listing cap. Reports: one per user per listing; at the threshold the listing is hidden pending review. |
| Spam and impersonation | Slugs and names checked against reserved words and existing promoted listings; the author's name is shown from the user record, not the payload. |
| Data disclosure | Listing detail never returns the source resource; errors map to stable codes (`LISTING_NOT_FOUND`, `LISTING_SECRET_DETECTED` with field path, `LISTING_FORBIDDEN`, `INSTALL_DEPENDENCY_MISSING`) per AGENTS.md "Service failures". |

## 11. Performance and reliability

- Every read in §7 is one indexed query plus at most two batched lookups in parallel; budgets:
  list p95 under 150 ms server time at 100k listings, detail under 50 ms. Measured with the
  `e2e/lighthouse` lane (250 ms per Mongo query) for the page's LCP.
- Install is a short transaction where the deployment supports it (copy resource, ACL grant,
  `Install` row); otherwise an ordered write with the `Install` row first in `pending` and a
  repair sweep for rows stuck in `pending`, following the idempotent install key.
- Stats are counters updated with `$inc` off the request path (fire and forget with a retry
  queue); `score` recomputed by a scheduled batch with a lock (`cache/lock.ts`), so one slow job
  never blocks a request.
- Failure modes: search backend down falls back to `$text`; cache down means direct reads;
  moderation queue backlog never blocks existing installs; a removed dependency marks installs
  `orphaned` rather than failing the agent at chat time.
- Cache invalidation is generation based (one INCR per tenant), so no stale promoted rail after
  a takedown beyond the 60 s TTL ceiling, and none at all on the same replica.

## 12. UI

All screens compose `@librechat/client`: `OGDialogTemplate`, `DropdownPopup` with
`Ariakit.MenuButton` (sort and kind menus, per AGENTS.md), `TooltipAnchor` for icon-button
tooltips, `InfoHoverCard` for (?) hints, `Skeleton`, `Button`, semantic theme roles only. The v1
grid (`VirtualizedAgentGrid`), `CategoryTabs`, `SearchBar`, `SortDropdown`, `MineFilterToggle`
and `AgentDetailContent` generalize into kind-aware versions instead of new components. Panels
and dialogs animate on open and close; switching between panels is instant; hover controls
reserve their space so nothing shifts.

Browse (`/workspace/marketplace`):

```
 Marketplace                                   [Search.........] [Sort v] [Mine]
 [All] [Agents] [MCP servers] [Skills] [Prompts] [Tools]       <- kind chips
 Category: [All] [Productivity] [Code] ...                     <- per kind
 Promoted ------------------------------------------------------------
 [card] [card] [card]
 ---------------------------------------------------------------------
 [icon] Name            kind badge   (installed) |  [icon] Name ...
        summary two lines                        |
        author . 1.2k installs . v1.4            |
```

Detail (sheet over the grid, deep link `/workspace/marketplace/l/:slug`):

```
 [icon] Name  v1.4  kind badge                     [Install v] [Share] [...]
 by Author . updated 3 days ago . 1.2k installs
 Overview | Capabilities | Versions | Requires
 Capabilities: network: api.example.com (?)  OAuth: example.com  tools: 6
 Requires: MCP server "Linear" [Install] . skill "Triage" [Installed]
 [...] menu: Report, Copy link, (moderator) Promote, Take down
```

Install flow (dialog, one step per kind, skipped when not needed):

- agent: choose "Use" (reference) or "Make a copy"; dependency list with inline installs.
- mcpServer: review URL and host, then "Connect" (existing OAuth or key dialog); done state shows
  tools discovered.
- action: pick the target agent, enter credentials.
- skill and prompt: one click; copy for prompt, choice for skill.

Publish flow (from the resource's own editor menu, "Publish to marketplace"):

```
 1 Listing   name, summary, category, tags, icon (prefilled from resource)
 2 Review    projected payload (what others will receive), capabilities, secret scan result
 3 Visible   private / groups and roles (PeoplePicker) / public (needs SHARE_PUBLIC)
 [Submit for review] or [Publish] when auto-approved
```

Moderation queue (`/workspace/marketplace/review`, `manage:marketplace` only): a table of
pending versions oldest first, columns kind, listing, author, capability diff vs approved,
reports; row opens the detail with Approve and Reject (notes required for reject).

## 13. Proposed phase 2 stack

Each link is behind `marketplace.enabled`, passes on its own, and changes no v1 behaviour.

| # | Link | Contents | Rough size |
|---|---|---|---|
| 1 | Data model and read API | `Listing`, `ListingVersion`, `Install`, `ListingReport` schemas and methods in data-schemas; `ResourceType.LISTING` and roles; `marketplace` config schema; `GET /api/marketplace/listings` and detail with cursors; data-provider types and keys. Seeds nothing. | ~1,300 lines |
| 2 | Publish and moderation (server) | Kind registry with `agent` and `prompt` projectors, secret scan, publish, approve, reject, unlist, takedown, reports, limiters, audit, `manage:marketplace`, `MARKETPLACE.PUBLISH`. | ~1,400 |
| 3 | Install (server) for agent, prompt, skill | Installers, `Install` lifecycle, dependency resolution, update badges, uninstall. | ~1,200 |
| 4 | MCP server and action kinds | Projectors with the allowlist and stdio refusal, SSRF checks at publish and install, `needs_auth` state, takedown disable flag at runtime. | ~1,100 |
| 5 | v1 backfill and dual write | Migration script, agent share/promote/delete hooks, route switch for `workspace/marketplace`. | ~700 |
| 6 | Browse and detail UI | Kind chips, generalized grid and detail, install dialog. | ~1,400 |
| 7 | Publish flow and moderation UI | Publish wizard, queue page, admin settings additions. | ~1,200 |
| 8 | Docs hand-off | librechat.ai config reference and admin guide (separate repo PR). | ~400 |

Links 3 and 4 can be reviewed in parallel once 2 lands; 6 needs 1 and 3; 7 needs 2.

## 14. Open questions for the owner

1. **Org visibility**: is "org" a tenant-wide grant (everyone in the tenant) or only explicit
   groups and roles? Recommendation: tenant-wide as a new principal-free option backed by a ROLE
   grant on the default user role, so no new principal type is needed.
2. **Agent install default**: reference ("Use", today's behaviour) or copy? Recommendation:
   reference by default, copy as a secondary action, because reference keeps updates and
   takedowns effective.
3. **Version pinning for reference installs of skills and MCP**: needed in v2.0? Recommendation:
   no; ship `latest` plus mandatory review on capability change, add pinning later if asked.
4. **Admin-credentialed MCP servers** (author pays, users never see the key): allow as listings?
   Recommendation: only for `manage:mcpservers` holders, reference mode only, never public.
5. **Standalone tools**: actions are agent-bound today. List them as a kind now, or wait until a
   standalone action resource exists? Recommendation: list them now as copy-only, attached to an
   agent at install time.
6. **Search backend**: require Meili/Atlas Search, or ship `$text` and add the backend later?
   Recommendation: ship `$text` (works everywhere, DocumentDB included), add the backend behind
   config.
7. **Ratings and reviews**: in scope for v2? Recommendation: no; installs, favorites and reports
   only, ratings as a follow-up after moderation proves out.
8. **Cross-tenant or public registry** (a listing visible to several tenants): Recommendation: out
   of scope; design keeps `tenantId` on every row so a later system-tenant catalog is additive.
