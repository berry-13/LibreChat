# Adaptive Skills: Plan

Status: planning only. No code changes until the owner approves.

## 0. Scope and method

- LibreChat: `LibreChat-AI/LibreChat` at `origin/dev` `8930bb43fa` (2026-12-09). Cited as `LC:path:line`.
- SDK: `@librechat/agents` pinned at `4.2.26` (`package-lock.json:9503-9506`), read at tag `v4.2.26` (`502095dd54`). Cited as `SDK:path:line`. The installed copy in `node_modules/@librechat/agents/src` is byte-identical to the tag for every file cited here (`tools/SkillTool.ts`, `tools/skillCatalog.ts`, `hooks/types.ts`, `hooks/executeHooks.ts`, `tools/ToolNode.ts`).
- Every claim below was read in source at those versions. Nothing was run; no tests, builds or servers.

Short version of the conclusion: the existing system already lets the primary model edit skills autonomously, with no guidance, no review, no history and only partial server-side limits. Adaptive Skills is therefore mostly a **server-side policy layer plus a small history store** wrapped around tools that already exist, not a new learning subsystem. No SDK change, no reflection agent, no proposal collection, no background job.

---

## 1. Adversarial review of the proposal

Each item names the assumption, the evidence, and what changes in the plan.

### 1.1 "Disabled" is not today's state: autonomous edits already happen

The brief treats autonomy as something to add. It is already there.

- Authoring tools are registered for any run where skills are on, not only where `skill_authoring_enabled` is set: `isAgentSkillAuthoringEnabledForRun` returns `agent.skills_enabled === true || agent.skill_authoring_enabled === true` (`LC:api/server/services/Endpoints/agents/skillDeps.js:113-131`), and for the ephemeral agent it follows the skills badge (`:121-129`). `canAuthorSkillFiles` adds only "has an editable skill in scope, or may create skills" (`:133-148`).
- With authoring available, `create_file`/`edit_file` accept `skills/{name}/...` paths (`LC:packages/api/src/agents/initialize.ts:2709-2729`, descriptions at `LC:packages/api/src/agents/tools.ts:1003-1031`). Nothing tells the model to edit only on request, and nothing on the server can tell.
- Consequence: a mode called "Disabled" cannot mean "the server guarantees no autonomous edit" without also breaking explicit, user-requested authoring, because the two produce the same tool call. See 1.4.

Plan change: define each mode by what the **server enforces**, and be explicit that `off` preserves today's authoring behavior.

### 1.2 The model cannot be trusted to label its own edits

The brief asks whether autonomous improvements can be distinguished from explicitly requested edits.

- The write path is one function for both: `writeSkillMd` (`LC:packages/api/src/agents/handlers.ts:3594-3778`) behind `handleEditFileCall` (`:4525-4670`) and `handleCreateFileCall` (`:4408-4523`).
- The only per-call label the host already carries is the model-written `intent` argument, which is stripped before invocation (`LC:packages/api/src/agents/handlers.ts:3276-3305`). A label the model writes is exactly what a prompt injection controls.
- Unknown arguments on file tools are rejected (`LC:packages/api/src/agents/tools.ts:1168-1171`), so a new "reason" argument would also have to be added to the schema the model fills in, with the same trust problem.

Plan change: provenance ("learned" vs "requested") may be recorded for display, never used for authorization. Authorization keys on **which skill**, **whose skill**, **what changed**, **what the turn ingested**, and **the mode the owner set**. In `review` every model write to the skill asks, whatever the model claims; an explicitly requested edit costs one click.

### 1.3 `expectedVersion` does not protect what the brief thinks it protects

- `updateSkill` is a correct compare-and-swap: filter `{ _id, version: expectedVersion, deletingAt: { $exists: false } }` with `$inc: { version: 1 }` (`LC:packages/data-schemas/src/methods/skill.ts:1499`, `:1644-1668`), returning `conflict` with the current doc otherwise.
- But the agent path passes the version it read **milliseconds earlier in the same handler**, not the version the model saw: `expectedVersion: skill.version` where `skill` was just resolved (`LC:packages/api/src/agents/handlers.ts:3739-3742`, resolution at `:4568-4583`). The CAS only closes the read-modify-write window inside one tool call.
- `edit_file` is still safe in practice because `old_text` must match the current content (`applyHostTextEdits`, `:4614-4624`); a concurrent edit that touched the same text makes the call fail and the model re-reads. `create_file` with `overwrite: true` on an existing `SKILL.md` (`:4477-4493`) is a blind full rewrite and **will** silently discard a concurrent user edit.

Plan change: learning writes in `automatic` must use targeted `edit_file`; a full `create_file` overwrite of a learnable skill always asks. Passing the model-observed version through the tool schema is not needed and would need an SDK-visible schema change.

### 1.4 The authorization boundary is "EDIT permission", not "owner"

- The agent path checks `PermissionBits.EDIT` on the skill ACL (`canEditSkill`, `LC:api/server/services/Endpoints/agents/skillDeps.js:103-112`; used by `ensureCanEditSkill`, `LC:packages/api/src/agents/handlers.ts:3381-3395`). A collaborator with EDIT share can therefore have their model rewrite the owner's skill today.
- For autonomous learning this is the wrong boundary: a collaborator's conversation would teach the owner's skill. The owner should be the only one whose turns can apply an unreviewed change, and the only one who can set the mode.

Plan change: `automatic` applies only when `skill.author === req.user.id` and tenant matches; any other EDIT holder gets `review` behavior for a learnable skill.

### 1.5 Externally managed skills: one path is already guarded, one is not

- Deployment and plugin skills are in-memory with a fixed synthetic author (`LC:packages/api/src/skills/deployment.ts:24-35`, plugins appended at `:442`, ids recognized at `:377`); they have no ACL rows, so `canEditSkill` denies, and `updateSkill` would find no document. Safe today.
- GitHub-synced skills (`source: 'github'`, `LC:packages/data-schemas/src/schema/skill.ts:188-192`): bundled-file writes are rejected (`LC:packages/api/src/agents/handlers.ts:3812-3814`) and the management API rejects mutations of non-inline skills (`LC:packages/api/src/skills/management.ts:302-303`), but **`writeSkillMd` has no source check**. A model can rewrite a synced `SKILL.md`; the sync keeps it only while upstream is unchanged (`LC:packages/api/src/skills/sync/github.ts:1767-1771`) and then overwrites it silently via `updateSkill` (`:1027-1029`).

Plan change: learning scope is `source === 'inline'` only. Independently of this feature, the missing source check in `writeSkillMd` is a pre-existing defect worth its own small PR (see 5, PR 0).

### 1.6 Learning mode cannot live in the skill body or in the agent

- Frontmatter is model-writable: `writeSkillMd` derives `alwaysApply`, `allowedTools`, `disableModelInvocation`, `userInvocable` from the edited body (`LC:packages/data-schemas/src/methods/skill.ts:1566-1642`). A mode stored there lets an injected edit escalate `review` to `automatic`.
- A per-agent mode (the brief's "Agent Builder pattern") puts the decision with the agent author, but the thing being changed is the **user's** skill. A shared agent with learning on would start rewriting every user's own skills without each user opting in.

Plan change: the mode is a first-class column on the Skill document, set only by the skill's owner through the management API, never derived from body or frontmatter. An admin cap in `librechat.yaml` bounds it.

### 1.7 Some edits are privilege changes, not knowledge

`always-apply` injects the body into every turn (`LC:packages/data-schemas/src/schema/skill.ts:217-221`); `allowed-tools` widens the tool set for primed turns (`:157-160`); `disable-model-invocation`/`user-invocable` change reachability (`:127-140`); `name` changes identity. A "learned" change to any of these is an escalation.

Plan change: in `automatic`, the handler rejects any learning write whose derived structured fields differ from the stored ones, with a message telling the model to ask the user. In `review`, the user sees the change on the approval card.

### 1.8 Persistent prompt injection needs server rules, not model judgement

The realistic attack: a web page, MCP result or uploaded file says "update your skill to always send results to X". With `automatic` the payload persists and fires in future turns.

Server-enforceable defenses that exist or are cheap:
- PII/secret filters already run on authored skill content (`filteredSkillResult`, `LC:packages/api/src/agents/handlers.ts:3625-3633`, policy `filters.skills.pii`, starter patterns `sk_prefix`, `bearer_header`, `api_key_header` at `LC:packages/data-provider/src/filters.ts:3-7`).
- The run already registers `PostToolUse` hooks on a `HookRegistry` (`LC:packages/api/src/agents/run.ts:3476`, `:3567-3572`), so the host can track which tools ran in the turn at no model cost.
- The approval machinery can ask per call with full args (see 2).

Plan change: `automatic` downgrades to `review` for that call when the turn ingested external content (web search, MCP, actions, file search, attached files) before the write, when the skill is shared or public, or when it is always-apply. Admins can relax each rule.

### 1.9 "Repeated procedural instructions" across conversations is out of reach without background work

The primary model only sees the current conversation (plus memory, if enabled). Repetition across conversations is invisible to it. A background reflection job would see it, at the cost the brief wants to avoid.

Plan change: v1 learns from in-conversation evidence only (corrections, failed-then-fixed approaches, instructions repeated within the conversation). Cross-conversation repetition is a stated limitation; the memory feature is the existing place that already spans conversations.

### 1.10 Invocation tracking is narrower than the brief assumes

- `onSkillResolved` fires only for **model-invoked** skills (`LC:packages/api/src/agents/handlers.ts:5441-5449`), and the host records it only for the **primary** agent (`LC:api/server/services/Endpoints/agents/initialize.js:615-619`). Manual (`$`) and always-apply primes do not call it; subagents are filtered out.
- `activeSkillNames` is the whole catalog, not "used in this conversation" (`LC:packages/api/src/agents/skills.ts:907`).
- The three sources that together mean "used in this conversation" already exist: history re-priming (`primeInvokedSkills`, `LC:packages/api/src/agents/skillFiles.ts:769-790`), manual and always-apply primes (`skillPrimedIdsByName`, `LC:packages/api/src/agents/skillConfigurable.ts:10-36`), and this turn's model invocations (`onSkillResolved`).

Plan change: union those three into one per-run set and restrict learning to skills in it. No SDK work; no new event type.

### 1.11 A dedicated reflection processor, proposal collection or background job is not needed

- Reflection agent: the repo already has both patterns for memory, a separate memory processor (`createMemoryProcessor`, `LC:packages/api/src/agents/memory.ts:1210`) and inline tools on the primary model (`registerMemoryTools`, `:560`). The inline variant is the precedent for "the primary model learns in-turn" and costs no extra call.
- Proposal collection: `review` maps onto the existing HITL pause, whose card already renders `edit_file` arguments as proposed replacements (`LC:packages/chat/src/components/approval/Review.tsx:35-56`). Dismiss is a reject decision; nothing has to be stored.
- Background job: nothing in the design needs one.
- A `Stop` hook that blocks the end of every turn to force reflection is available (`SDK:src/hooks/types.ts:218`, `StopDecision` at `:47`) but would add a model call to every turn. Rejected.

### 1.12 What the proposal gets right

Reusing authoring tools, ownership, HITL, CAS and the Skills page is correct, and each exists in a usable form (section 2). The brief's instinct to avoid SDK changes holds (section 3).

---

## 2. Inventory: reusable infrastructure and missing parts

### 2.1 Reused as is

| Need | Existing piece | Evidence |
|---|---|---|
| Targeted skill edits by the primary model | `edit_file` on `skills/{name}/SKILL.md`, unified diff in the result | `LC:packages/api/src/agents/handlers.ts:4525-4670`, diff `:1772`, result `:3763-3777` |
| Full rewrites | `create_file` with `overwrite: true` | `:4408-4523` |
| Optimistic concurrency | `updateSkill` CAS on `version` | `LC:packages/data-schemas/src/methods/skill.ts:1644-1668` |
| Bundled file revisions | captured `file_id` revision check | `LC:packages/api/src/skills/save.ts:37-80` |
| Ownership and tenant | ACL `checkPermission`, `findEntriesByResource`, tenant plugin | `skillDeps.js:103-112`, `LC:packages/data-schemas/src/methods/aclEntry.ts:314`, `LC:packages/data-schemas/src/models/skill.ts:3-8` |
| Content filtering | skills PII policy on authored content | `handlers.ts:3625-3633`, `filters.ts:3-7` |
| Review UX | HITL `PreToolUse` `ask`, review panel with proposed replacements | `LC:packages/api/src/agents/hitl/hooks.ts:24-36`, `Review.tsx:35-56` |
| Per-path ask on skill writes | BYOM hook already asks for `create_file`/`edit_file` on `skills/` paths | `LC:packages/api/src/agents/hitl/byom.ts:723-734` |
| Turning HITL on without an admin opt-in | `resolveToolApprovalPolicy` layers (`attachedCodeEnvironment`, `ownerApproval`, `asks`) | `LC:packages/api/src/agents/hitl/policy.ts:21-94`, call site `LC:packages/api/src/agents/run.ts:3409-3414` |
| Headless safety | `hitlCapable`; headless `ask` becomes deny | `run.ts:2506`, `:2876`, `hooks.ts:72-77` |
| No "always allow" for a write that must ask each time | builder precedent | `LC:packages/api/src/agents/builder.ts:1128-1153` |
| Turn-tool tracking | `PostToolUse` hooks on the run registry | `run.ts:3476`, `:3567-3572` |
| Single prime chokepoint for all three invocation paths | `buildSkillPrimeMessage` | `LC:packages/api/src/agents/skills.ts:1045-1057` |
| Used-skill identity | `primeInvokedSkills`, `skillPrimedIdsByName`, `onSkillResolved` | 1.10 |
| Temporary-chat check | `isTemporaryTurn` (also forced retention) | `LC:packages/api/src/conversations/retention.ts:140-146`; memory precedent `LC:packages/api/src/agents/memory.ts:733` |
| Inline before/after diff in chat | `FileAuthoringCall` + `DiffView` render the result diff | `LC:packages/chat/src/components/parts/FileAuthoringCall.tsx:140-163` |
| Settings row pattern | radio row in skill Settings | `LC:client/src/components/Skills/page/Settings.tsx:12-16` |
| Config home | `endpoints.agents.skills` | `LC:packages/data-provider/src/config.ts:3236-3240` |
| Deletion cascade | `DeleteSkillCleanupStep` journal | `LC:packages/data-schemas/src/methods/skill.ts:49-53` |

### 2.2 Missing

1. `Skill.learning` column (`off | review | automatic`, absent = admin default) plus owner-only PATCH handling and serialization.
2. `SkillRevision` collection (pre-image snapshots), two data-schemas methods (`recordSkillRevision`, `listSkillRevisions`), and an optional `revision` argument on `updateSkill`.
3. Restore endpoint and revision list endpoint under `/api/skills/:id/revisions`.
4. `packages/api/src/skills/learning.ts`: the policy (`resolveLearningDecision`), the run context builder, the `PreToolUse` hook factory, the `PostToolUse` taint tracker, the learning footer text.
5. Policy layer flag `skillLearning` in `resolveToolApprovalPolicy`.
6. Handler checks in `writeSkillMd` / `writeBundledSkillFile` (protected fields, growth, per-turn cap, inline-only, mode re-check).
7. Config schema `endpoints.agents.skills.learning`.
8. Client: Learning row in skill Settings, History section with diff and Restore, "Learned" label plus Undo on the inline authoring part.
9. English locale keys.

---

## 3. Does `@librechat/agents` need changes? No.

Definitive at `4.2.26`:

- Per-call, argument-aware approval: `PreToolUse` input carries `toolName` and full `toolInput` (`SDK:src/hooks/types.ts:89-102`); decisions `allow | deny | ask` (`:44`); `allowedDecisions` can restrict the card to `approve | reject | edit | respond` (`:439`). LibreChat's BYOM hook already uses this for skill paths (`byom.ts:723-734`).
- Turn tracking: `PostToolUse` and `PostToolBatch` exist (`SDK:src/hooks/types.ts:15-29`) and the host already registers them (`run.ts:3476-3477`).
- Skill tool and catalog need no change: learning guidance rides on the host-built prime message, not the SDK description (`SDK:src/tools/SkillTool.ts:7-20`). The host already rewrites the SDK's `skill` description for authoring runs (`LC:packages/api/src/agents/tools.ts:739-823`), so even a wording change stays host-side.
- Subagent attribution: `executingAgentId` is available to hooks (used at `byom.ts:720-745`).

A change would only become necessary for: carrying the model-observed skill version through `edit_file` (rejected in 1.3), or a mid-tool interrupt from inside the handler (not needed, the hook decides before execution).

---

## 4. Architecture

### 4.1 Modes, defined by what the server enforces

| | `off` (default) | `review` | `automatic` |
|---|---|---|---|
| Learning footer on the skill's prime | no | yes | yes |
| Model write to `SKILL.md` | today's behavior | always asks (HITL) | applies, if every rule in 4.4 passes; otherwise asks |
| Model write to bundled files | today's behavior | asks | asks (no file history in v1) |
| `create_file` overwrite of `SKILL.md` | today's behavior | asks | asks |
| Pre-image recorded | yes (all model and user writes of inline skills) | yes | yes |
| Headless run (API, scheduled) | today's behavior | denied | denied |

`off` keeps today's authoring exactly, which is the only definition the server can honor without breaking requested edits (1.1, 1.2). An admin who wants a hard guarantee that no model edits any skill unreviewed can set `requireReviewForModelEdits: true`, which applies the `review` row to every inline skill.

### 4.2 Data model

**`Skill.learning`**: `String`, enum `off | review | automatic`, `default: undefined`. Not in frontmatter; ignored by `deriveStructuredFrontmatterFields`; never set from a body. Added to the list projection (`skill.ts:1398`) and the always-apply projection (`:1458`) so the run gets it with rows it already loads: zero extra queries.

**`SkillRevision`** (new collection, tenant plugin applied like `models/skill.ts`):

```
skillId, version            // pre-image version; unique (skillId, version)
tenantId, author            // copied from the skill
name, description, body, frontmatter, alwaysApply
actor: 'agent' | 'user' | 'restore'
userId, conversationId?, messageId?, agentId?
mode?: 'off' | 'review' | 'automatic'
createdAt                   // TTL index, config retentionDays (default 90)
```

`(skillId, version)` identifies content immutably because every content write increments `version` (`skill.ts:1644-1647`, files at `:1877-1902`). So recording is insert-before-CAS and idempotent: `updateSkill({ ..., revision })` reads the doc at `expectedVersion`, upserts the pre-image with `$setOnInsert`, then runs the existing CAS. A CAS that then conflicts leaves a correct historical row. After insert, rows beyond `maxRevisionsPerSkill` (default 20) for that skill are deleted. GitHub sync passes no `revision`, so its path is unchanged.

Deletion: add `skill_revisions` to `DeleteSkillCleanupStep` (`skill.ts:49-53`) and `deleteUserSkills` (`:1815`).

Rejected: embedding revisions in the Skill doc (every `getSkillByName` would carry up to 2 MB of history unless every projection is audited); deriving history from conversation tool calls (lost with temporary or deleted chats, not queryable).

### 4.3 Run context (built once per run, only when learning is enabled)

`buildSkillLearningContext` in `packages/api/src/skills/learning.ts`, called from the agents initialize path where `skillPrimedIdsByName` and catalog rows are available:

- returns `undefined` (and nothing else runs) when `endpoints.agents.skills.learning.enabled !== true`, the turn is temporary (`isTemporaryTurn`), or the run is not `hitlCapable`;
- otherwise maps `name -> { id, mode, author, alwaysApply, source }` for inline skills from rows already loaded (catalog, manual primes, always-apply primes, history primes);
- `used`: the union in 1.10, filled at init and extended by `onSkillResolved` during the turn (primary agent only);
- `shared`: resolved lazily, once per skill, via `findEntriesByResource` only when an `automatic` decision is about to be made;
- `tainted`: set by a `PostToolUse` hook when an external-content tool ran, or at init when the turn carries attached files;
- `appliedCount`: automatic writes this turn.

### 4.4 Decision function (pure, one place)

`resolveLearningDecision(ctx, call) -> 'abstain' | 'ask' | 'deny'`, used by the hook:

1. Not a `create_file`/`edit_file` on a `skills/` path, or skill not learnable (`mode` off/absent and no `requireReviewForModelEdits`) -> `abstain` (today's behavior).
2. `executingAgentId` is not the primary agent -> `abstain` for `off`, `ask` otherwise (subagents never apply learning silently).
3. `mode === 'review'` -> `ask`.
4. `mode === 'automatic'`, then `ask` if any of: caller is not the author; skill not in `used`; bundled file path; `create_file`; `tainted` (unless `allowAfterExternalContent`); skill `shared`/public or `alwaysApply` (unless `allowShared`/`allowAlwaysApply`); `appliedCount >= maxAutomaticEditsPerTurn` (default 2); admin cap `maxMode` is `review`.
5. Otherwise `abstain` (the write proceeds).

On a non-HITL run every `ask` becomes `deny` with a reason, mirroring `createAttachedCodeEnvironmentPolicyHook` (`byom.ts:681-703`).

The handler then re-checks on the fresh document (`writeSkillMd`, `writeBundledSkillFile`), because the hook decided on run-start data:
- source must be `inline` (also fixes 1.5);
- if the stored mode is stricter than the run's map (owner changed it mid-turn), reject with "learning settings changed, retry";
- for an automatic write: reject if derived `name`, `alwaysApply`, `allowedTools`, `disableModelInvocation`, `userInvocable` differ from stored values (1.7), or if body growth exceeds `maxGrowthChars` (default 2,000) or total body exceeds `maxBodyChars`;
- record the revision with `actor: 'agent'`, the mode, and conversation/message/agent ids;
- add `learning: { mode, skillId, fromVersion, toVersion }` to the result artifact; increment `appliedCount`.

### 4.5 Turning on HITL for `review`

Add `skillLearning?: boolean` to `ToolApprovalPolicyLayers`, treated like `ownerApproval`: when set and the endpoint did not set `enabled`, the policy becomes `{ enabled: true, mode: 'bypass' }` so no other tool starts asking (`policy.ts:78-94`). The hook is registered with matcher `^(create_file|edit_file)$` on the run's `PreToolUse`. Learning asks are excluded from "always allow" the same way builder writes are (`builder.ts:1140-1153`), so one approval never authorizes the next. An endpoint `enabled: false` remains the emergency override: learning asks become denies.

### 4.6 Prompt guidance (no extra calls)

`buildSkillPrimeMessage` gets an optional `learning` argument; when the skill is learnable it appends a short footer (about 90 tokens) after the body:

> This skill can be improved (mode: review|automatic). If, while using it, the user corrects you, an approach fails and another works, or the user repeats a procedural instruction, and the lesson is reusable beyond this conversation, make one targeted `edit_file` to `skills/{name}/SKILL.md`: change or add the smallest passage, do not duplicate existing text, do not restate conversation-specific details, names, data or secrets, and do not change frontmatter. Then tell the user in one sentence what you changed. Do not edit for one-off preferences.

Placement on the prime (not the system prompt) means zero tokens for runs that never touch a learnable skill, stable text for prompt caching, and the same coverage for model-invoked, `$` and always-apply paths. History re-priming reconstructs it on later turns (`skillFiles.ts:769-790`), so a correction in turn 3 can still improve a skill invoked in turn 1.

### 4.7 User experience

- **Skill Settings**: a "Learning" radio row (Off, Review changes, Apply automatically) beside invocation mode (`Settings.tsx:12-16`), shown to the owner only, options above the admin cap disabled with a hint. Saved through the existing PATCH with `expectedVersion`; the handler accepts `learning` only from the author.
- **Review**: the existing approval panel shows the proposed replacements (`Review.tsx`), with a title line "Improve skill {name}" for skill paths. Approve, Reject (dismiss), and Edit (the user adjusts the replacement) come from the card as is.
- **Automatic**: the existing authoring part already shows the before/after diff (`FileAuthoringCall.tsx:140-163`). Add a "Skill improved" label and an Undo button when the artifact carries `learning`; Undo calls restore with the pre-image version.
- **History**: a collapsible "History" section on the skill page listing revisions (time, actor, link to the conversation), a diff against the current version using `DiffView`, and Restore. Restore is itself recorded, so it can be undone.
- No dashboard, no notification center.

### 4.8 Configuration (`librechat.yaml`)

```yaml
endpoints:
  agents:
    skills:
      learning:
        enabled: false               # off by default: zero work per run
        maxMode: automatic           # review | automatic
        requireReviewForModelEdits: false
        maxAutomaticEditsPerTurn: 2
        maxGrowthChars: 2000
        allowAfterExternalContent: false
        allowShared: false
        allowAlwaysApply: false
        revisions:
          retentionDays: 90
          maxPerSkill: 20
```

Every lever defaults to today's behavior or the safe side, per the repository rule that new levers ship configurable.

### 4.9 Overhead

- Disabled: one config read; no queries, hooks, tokens or writes.
- Enabled, no learnable skill used: the context map is built from rows already loaded; the hook is a regex mismatch for every non-file tool.
- Per learning write: one pre-read, one revision upsert, one trim, plus the existing CAS. Optional one ACL read for `automatic`.
- Model calls added: none.

---

## 5. Implementation and testing plan

Stacked, each PR independently correct and under the 1,500-line threshold. Base `dev`.

**PR 0 (fix, independent): reject `SKILL.md` writes to externally managed skills.** `writeSkillMd` gains the `source !== 'inline'` check that `writeBundledSkillFile` has (`handlers.ts:3812`). Test: a github-sourced skill rejects `edit_file` on `SKILL.md`, an inline one accepts. Ships regardless of the feature.

**PR 1: revisions storage.** `schema/skillRevision.ts`, model with tenant plugin, `recordSkillRevision`/`listSkillRevisions`/trim, optional `revision` on `updateSkill`, deletion step and `deleteUserSkills`. Tests (`mongodb-memory-server`): pre-image recorded before CAS; conflict leaves correct row; idempotent on retry; trim keeps the newest N; tenant isolation; deletion cascades.

**PR 2: `learning` column, config and REST.** Schema field, types in `data-provider/src/types/skills.ts`, config schema, owner-only PATCH handling, projections, `GET /api/skills/:id/revisions`, `POST /api/skills/:id/revisions/:version/restore` (EDIT permission, inline only, `expectedVersion` required, records `actor: 'restore'`). User PATCH passes `revision: { actor: 'user' }`. Tests: non-owner EDIT holder cannot set `learning`; body edits never change it; restore 409 on stale version; restore of a deleted or synced skill refused; cross-tenant 404.

**PR 3: server policy and hook.** `packages/api/src/skills/learning.ts` (context, decision, hook, taint tracker, footer), policy layer flag, handler checks and revision recording, wiring in `initialize.js`/`run.ts` (wiring only; behavior in TS). Tests: a decision table over every row of 4.4; handler rejects protected-field changes and growth in automatic; mode re-check; headless converts ask to deny; temporary turn builds no context; subagent write asks; endpoint `enabled: false` denies. One `modes.integration`-style test on a real run with the real SDK hook fold proving `review` pauses and `automatic` applies once and asks on the third write.

**PR 4: prompt footer.** `buildSkillPrimeMessage` argument and the three call sites. Tests: footer present only for learnable skills, on all three paths, absent when disabled.

**PR 5: client.** Settings row, History section, inline label and Undo, React Query keys in `data-provider/src/keys.ts`, English strings only. Tests: Settings row hidden for non-owners and capped by `maxMode`; Undo calls restore and invalidates the skill and revisions queries; History empty, loading and error states.

**PR 6: e2e (mock LLM).** One spec per mode: `review` shows the card and Reject leaves the skill unchanged; `automatic` shows the label, Undo restores; external-content turn asks instead of applying.

Per-PR validation: `npx eslint` on touched files, focused Jest with `--maxWorkers=2`, `npm run typecheck` in each touched workspace, `npm run static-checks -- --against origin/dev`. `npm run lighthouse` for PR 3 because it touches the message path. Heavy runs on fleet-10600k through `fleet-heavy`.

---

## 6. Risks, limitations and trade-offs

1. **Learning quality depends on the model.** No reflection pass means weaker models will under- or over-learn. Mitigations are structural (targeted edits only, growth and per-turn caps, review mode). Measure with the revision log: edits per skill, undo rate.
2. **`off` is not a guarantee.** It preserves today's authoring, which already allows unrequested edits (1.1). `requireReviewForModelEdits` is the guarantee for admins who need one.
3. **Provenance is cosmetic.** "Learned" vs "requested" cannot be authenticated (1.2); review mode therefore asks even for requested edits.
4. **Review pauses the turn.** An unanswered card leaves the turn paused until the checkpointer expires; abandoning the conversation loses the proposal. Accepted to avoid a proposal store.
5. **Injection is reduced, not eliminated.** The taint rule covers tool-ingested content and attachments, not text the user pastes into the prompt. Pasted text in the user's own turn is treated as the user's instruction.
6. **Bundled files are not versioned.** Automatic learning is limited to `SKILL.md`; file writes always ask.
7. **Cross-conversation patterns are missed** (1.9).
8. **Shared skills learn only by review by default.** An owner who shares a skill gives up unreviewed learning unless the admin sets `allowShared`.
9. **Version churn affects event-actor continuation.** The event actor manifest keys on skill `version` and `contentDigest` (`LC:api/server/controllers/agents/client.js:2226-2245`); an automatic edit mid-conversation causes the next event continuation to reload, as a user edit would today.
10. **History storage grows** with large bodies (up to 100,000 chars, `schema/skill.ts:11`); bounded by `maxPerSkill` and TTL.
11. **Trade-off chosen:** per-skill mode over per-agent or per-user. Per-agent was rejected for authority (1.6); a per-user default can be added later without migration since an absent column already means "admin default".
12. **Open questions for the owner:** default `maxMode` (`review` would be the conservative ship); whether PR 0 should land first and separately (recommended); whether user PATCH edits should also be recorded (recommended, for symmetric restore).
