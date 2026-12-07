# Results log

One line per experiment, in the order run. Numbers are from `perf/harness/bench.js` and
`perf/harness/pollers.js` on the private mongod (8.2.6, `--wiredTigerCacheSizeGB 2`) on
fleet-10600k; JSON for each run is under `perf/results/<label>/`. "docs" is documents
examined per user action, summed over every Mongo operation the action caused; "rt" is
driver round trips; p95 is the whole action's wall time. "Equivalent" means `compare.js`
passed: every response body hash identical, and (where walked) every full listing in the
identical order with no duplicates.

## Baseline (origin/dev 5435c5910c)

See the baseline tables in `REPORT.md`.

## Experiments

| # | change | path(s) | docs at 100k before -> after | p95 at 100k before -> after | equivalent | kept |
|---|---|---|---|---|---|---|
| 1 | Cursor pages add a plain range on the sort field (`updatedAt <= boundary`, or the matching bound for title/archive sorts) beside the existing `$or` clauses, so the index scan starts at the boundary instead of the top of the list | list.deep (page 41), list.deepUnassigned | 1198 -> 28 (43x); 2476 -> 64 (39x) | 8.6 -> 3.8; 9.5 -> 4.1 | yes: all list responses at 3 scales, 10 full walks at 1k and 10k | kept |
| 2 | Partial index `{user, tags, updatedAt, _id}` over tagged conversations only (`tags.0` exists), and the tag filter names `tags.0: {$exists: true}` so the planner may use it. Build 111 ms / 276 KB at 100k | list.tag (1%), list.tagRare (0.02%) | 3957 -> 32 (124x); 89606 -> 22 (4073x) | 21.0 -> 3.6; 1263.6 -> 3.3 | yes: all list responses, tag walks | kept |
| 3 | The per-batch link/message lookups of the facet path match one `conversationId: {$in}` per tenant instead of an `$or` of 100 `{conversationId, tenantId}` branches (same rows; the `$or` was subplanned and never cached, about 50 ms planning per batch) | list.sharedOnly, list.hasFiles | 4846 -> 4846 (1x, planning only); 14488 -> 8423 (1.7x) | 1460.8 -> 69.2; 51.5 -> 35.6 | yes | kept |
| 4 | Facet stream: `getMore` batches of 100 instead of mongoose's 1000 (`.option({ batchSize })`), and no message lookup for rows whose own `files` already qualify | list.hasFiles, list.sharedOnly | hasFiles 8423 -> 5869 (2.5x vs baseline); sharedOnly 4846 -> 4846 but round trips 29 -> 49 | 35.6 -> 25.5; 69.2 -> 71.1 | yes | kept for hasFiles (sharedOnly's extra round trips go away in 5) |
| 5 | `sharedOnly` reads the owner's active shared links once and pages the conversations they name (`conversationId: {$in}` per tenant) through the ordinary find, instead of streaming every conversation past per-batch link lookups | list.sharedOnly | 4846 -> 1868 (2.6x); round trips 29 -> 3 | 1460.8 -> 9.3 (157x) | yes | kept |
| 6 | The unassigned-project scope filters `chatProjectId: null` (which already matches a missing field) instead of `$or: [null, {$exists: false}]`, whose second branch made the plan fetch every row twice | list.unassigned (sidebar default), list.deepUnassigned, sidebar.boot | 64 -> 32 (2x); 64 -> 32 (77x vs baseline); 124 -> 92 | 5.4 -> 2.7; 9.5 -> 2.4; 10.2 -> 6.4 | yes: incl. unassigned walks | kept |
| 7 | `conversationId` appended to `{user, updatedAt, _id}` so a search/shared `$in` could be filtered on index keys while walking newest first. Build 201 ms / 7.4 MB at 100k | search.common, list.sharedOnly | 1104 -> 1104; 1868 -> 1868 (planner keeps the `$in` point plan, which ends its trial first) | 12.7 -> 7.7; 9.3 -> 9.4 | yes | reverted |
| 7b | Same index plus `hint` for search/shared pages sorted by `updatedAt` | search.common, search.rare, list.sharedOnly | 1104 -> 32 (35x); rare 69 -> 29 but 162 -> 39802 keys; shared 1868 -> 968 | 12.7 -> 7.2; rare 4.9 -> 73.8; shared 9.3 -> 14.4 | yes | reverted: a sparse hit list walks the whole recency index |
| 8 | Full reads ask for one large batch: the message history (`getMessages` without a limit, `batchSize` 10000) and the shared-link read of experiment 5; the driver's default first batch of 101 cost a `getMore` | messages.m200, messages.m1000, list.sharedOnly | 1001 -> 1001 (floor); round trips 3 -> 2; shared round trips 3 -> 2 | m1000 37.0 -> 30.4; shared 9.3 -> 11.6 (noise) | yes | kept |
| P2 | Partial index `{batchMembersSettledAt, settledAt, _id}` over batch roots (`batchMemberIds` exists) for the batch-receipt recovery pass, which walked every succeeded or dead delivery through `{status, updatedAt}`. Build 43 ms at 100k | poller: recoverAgentTriggerBatchReceipts | 10526 -> 0 docs/min (total 21648 -> 11122) | server 38.7 -> 22.4 ms/min; planning 35.2 -> 15.3 ms/min | n/a (same query, same rows) | kept |
| P1 | Sparse index `{capabilityStatus, updatedAt, _id}` so the staging backfill's `capabilityStatus: 'publishing'` branch has an index and its `$or` stops falling back to a collection scan. Build 66 ms / 644 KB at 100k | poller: recoverAgentTriggerLanePublications (legacy staging backfill) | 11111 -> 0 docs/min (total 11122 -> 11, 21648 at baseline: about 1950x) | server 22.4 -> 21.8 ms/min (the claim's planning now dominates) | n/a | kept |
| 9 | Partial index `{user, conversationId, tenantId}` on messages over the same seven file predicates the `hasFiles` probe uses (`$or` partial filter). 444 KB at 100k | list.hasFiles | 5869 -> 567 (26x vs baseline 14488) | 25.5 -> 10.8 | yes | measured, not in the final set: DocumentDB 5.0 rejects `$or` partial filters, so it is a MongoDB-only option |
| 1b | The descending missing-value bound becomes `{field: {$not: {$gt: boundary}}}` (one range that still reaches the missing group) instead of `$or: [{$lte}, {field: null}]`, which again gave no bounds; found when the uncapped 100k title-descending walk replanned for 1.2 s per page | list.deepTitleDesc, list.deepArchived (page 41) | 1092 -> 29 (38x); 1031 -> 27 (38x) | 6.6 -> 4.1; 6.2 -> 4.5 (A/B) | yes: incl. all 10 walks (400 pages) at 100k | kept |

## Final (commits 1, 1b, 2, 3, 4, 5, 6, 8, P1, P2)

- Equivalence: `compare.js --base baseline --head final` passes at 1k, 10k and 100k (30
  actions, identical response hashes; 10 listings walked in full at 1k and 10k and for 400
  pages at 100k, identical order and duplicate counts). Before 1b the final build also walked the
  whole 100k newest, unassigned and archive listings with no duplicates.
- Back-to-back latency A/B at 100k: `perf/results/ab-baseline` and `perf/results/ab-final`.
- Pollers (idle, per minute): 224 / 2185 / 21648 docs at 1k / 10k / 100k -> 11 / 11 / 11.
- Write cost on a clone of the 100k conversations (3,000 chat-turn updates): p50 0.31 ->
  0.26 ms, no measurable amplification; `perf/results/{baseline,final}/writes-100k.json`.
- Stop rule: the remaining paths are at their floor (rows returned plus one) or bounded by
  something outside these collections (Meili's hit cap, the history route returning every
  message); see "Where 100x was not reached" in `REPORT.md`.

## Follow-up corrections

- P1 (2026-12-07, PR #19737): the sparse `{capabilityStatus, updatedAt, _id}` index held all 25,000 deliveries at 100k (644 KB), because a sparse compound index includes every document that has any of its keys and every delivery has `updatedAt` and `_id`. The PR makes it partial on `capabilityStatus` existing: 4,891 entries, 140 KB, 57 ms build, the staging backfill still reads 0 documents, and plain deliveries no longer write to it (capability-row updates p50 0.202 to 0.205 ms against 0.196 to 0.198 ms without the index). Found by the local cross-family review.
