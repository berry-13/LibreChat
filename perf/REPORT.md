# Mongo work on LibreChat's conversation read paths: report

Owner request: Orchestrator item 397. Branch `berry-13/perf-mongo-reads`, base `origin/dev`
`5435c5910c`. No pull requests were opened and nothing outside a private, throwaway mongod
was touched. Built by claude-opus-5-5.

## Summary

The 100x goal is met at 100k conversations on every path whose old cost grew with the
user's history, and not on the paths that already read about one page per request, where
the floor is the rows the response itself returns.

- **Met**: the bookmark filter (rare tag 89,606 -> 22 documents examined, 4073x; p95
  1,072 -> 2.8 ms; 1% tag 124x), a deep scroll (page 201: 5,970 -> 35, 171x; the old cost
  grew linearly with depth, so page 41 shows 43x and every deeper page more), and the idle
  pollers (21,648 -> 11 documents examined per minute, about 1950x; keys 10,545 -> 20).
- **Large but under 100x on documents**: the shared-only facet (round trips 29 -> 2, p95
  1,521 -> 16 ms, 97x; documents 4,846 -> 1,868 because every active link is still read)
  and the has-files facet (14,488 -> 5,869, 2.5x; 26x with a MongoDB-only partial index
  that DocumentDB 5.0 cannot build).
- **At the floor, no 100x possible**: first pages of every list (31 to 32 documents for a
  26-row page; the sidebar default was 64 because every row was fetched twice), pinned,
  archive, project, endpoint and date facets, the tag and project lists, search (bounded by
  Meili's hit cap: at most about 2,000 ids, 1,104 for a common word), and loading a chat
  (documents = messages returned; round trips 3 -> 2 above 101 messages).
- **The fleet's "Slow query" lines were not query work**: the 386 slow trigger-claim polls
  examined 0 documents and 0 keys and used 15 ms of CPU on average, but waited 3 s on
  admission and locks while the host was starved. Planning time in those lines is wall time.
- **Pre-existing bug found**: title-sorted pages repeat rows (639 of the first 10,000 at
  100k) and can lose one when legacy chats lack both `title` and `isArchived`; unchanged by
  this work, reported below.

Ten code commits on the branch, one per kept experiment in `RESULTS.md`. Every benchmark
response, every full listing walk at 1k and 10k and the first 400 pages of every listing at
100k are byte-identical to the baseline, and the 12 behavioural suites over the touched code
(1,082 tests, including the DocumentDB static guard) pass.

## Method

- **Database**: a private mongod 8.2.6 (the fleet's version) with `--wiredTigerCacheSizeGB 2`
  and its data on the HDD RAID, never the shared dev database.
- **Data** (`perf/harness/seed.js`, deterministic): one user with 1k, 10k or 100k
  conversations and about 22 messages each on average (half have 2 to 6, a 0.5% tail has
  200 to 1000), 15% archived, 40 pinned, 12 tags (5% down to 0.01% of chats), 8 projects
  holding 20%, 8% with files, 1% shared, 1% temporary, 0.5% subagent child threads, 5% legacy
  rows without `isArchived`; 50 other users add 10% more conversations. At 100k that is
  110,000 conversations (89 MB, 29 indexes) and 2.43 M messages (3.4 GB, 18 indexes). The
  trigger queue holds `scale / 4` deliveries shaped like an idle automation install:
  93% retained successes, 2% dead letters, 5% waiting on future retries or a generation.
- **Requests** (`perf/harness/bench.js`): the real `convos`, `messages`, `tags` and
  `projects` routers over the app's own `~/models`, in-process. Only JWT verification is
  stubbed (it sets `req.user`) and the Meili client is faked so the real `mongoMeili`
  plugin answers from recorded hit lists. 27 actions: the sidebar's default list, deep
  pages, the pinned drain, archive, title sort, tag, project, endpoint, date, has-files and
  shared facets, search (rare and capped terms, message search), the tag and project lists,
  the sidebar's boot sequence, and opening 4, 40, 200 and 1000-message conversations.
- **Metrics**: documents and keys examined, plans and server time from the profiler at
  level 2 (one profiled run after two warm-ups); round trips from the driver's command
  monitoring; p50/p95 of the whole action over up to 100 unprofiled runs.
- **Pollers** (`perf/harness/pollers.js`): what the server starts at boot for durable agent
  triggers (`~/server/services/Agents/triggers`: delivery engine, maintenance loop, queued
  turns) plus playground recovery, 3.5 minutes of warm-up into the idle cadence, then 4.5
  profiled minutes, reported per minute.
- **Equivalence** (`perf/harness/compare.js`): a SHA-256 of every response body per action,
  and full walks of 10 listings (every page, ordered ids hashed, duplicates counted).

## The fleet's slow-query lines

Over the last week the shared mongod logged 476 "Slow query" lines on
`LibreChat.agenttriggerdeliveries`. The 386 lines for the delivery claim averaged 3.6 s of
"planning" and 3.9 s in total, yet 15 ms of CPU, 0 keys and 0 documents examined, and 3.0 s
of `delinquencyInfo` (time spent waiting for execution admission and locks). One sample, a
lane-cleanup poll: `planningTimeMicros` 332,366, `cpuNanos` 773,722,
`totalAcquisitionDelinquencyMillis` 332, from a cached plan. The same minutes show a 12 s `createIndexes` on a verify database. These polls
were queued behind a starved host, not expensive.

Two real costs sit underneath. The claim returns nothing when idle and never came from the
plan cache (not in the 386 fleet lines, not in any poll profiled here), consistent with
MongoDB not caching a plan whose trial returned no rows, so every poll replans its seven
`$or` branches: 2.7 ms
of planning when the host is quiet, about 86 ms per poll when it is loaded (the 10k baseline
run caught 345 ms of claim planning per minute). And two maintenance passes scanned the
whole delivery collection every two minutes, which is where the idle cost grows with data.

## Baseline

Documents examined / round trips / p95 ms per user action (p95 is the whole action,
including every request it makes):

| action | 1k docs / rt / p95 | 10k docs / rt / p95 | 100k docs / rt / p95 |
|---|---|---|---|
| list.unassigned | 74 / 2 / 5.2 | 73 / 2 / 3.2 | 64 / 2 / 5.4 |
| list.all | 34 / 2 / 5.1 | 36 / 2 / 3.4 | 31 / 2 / 8.4 |
| list.deep | 1000 / 2 / 7.2 | 1211 / 2 / 4.7 | 1198 / 2 / 8.6 |
| list.deep200 | 1000 / 2 / 4.3 | 6006 / 2 / 10.6 | 5970 / 2 / 12.4 |
| list.deepTitle | 874 / 2 / 5.4 | 1107 / 2 / 7.2 | 425 / 2 / 4.7 |
| list.deepTitleDesc | 874 / 2 / 5.2 | 1105 / 2 / 7.2 | 1092 / 2 / 6.7 |
| list.deepArchived | 164 / 2 / 3.2 | 1032 / 2 / 6.4 | 1031 / 2 / 7.0 |
| list.deepUnassigned | 1674 / 2 / 6.3 | 2534 / 2 / 5.8 | 2476 / 2 / 9.5 |
| list.pinned | 40 / 2 / 5.0 | 28 / 2 / 2.7 | 40 / 2 / 5.1 |
| list.archived | 26 / 2 / 4.5 | 26 / 2 / 3.3 | 27 / 2 / 4.8 |
| list.title | 27 / 2 / 4.6 | 27 / 2 / 4.2 | 51 / 2 / 4.5 |
| list.tag | 874 / 2 / 6.3 | 2313 / 2 / 10.0 | 3957 / 2 / 21.0 |
| list.tagRare | 874 / 2 / 6.0 | 10000 / 2 / 28.3 | 89606 / 2 / 1263.6 |
| list.project | 26 / 2 / 5.1 | 26 / 2 / 3.4 | 27 / 2 / 4.3 |
| list.projectRare | 0 / 1 / 1.6 | 10 / 2 / 2.4 | 26 / 2 / 3.2 |
| list.endpoint | 26 / 2 / 3.7 | 29 / 2 / 2.9 | 30 / 2 / 3.0 |
| list.updatedAfter | 34 / 2 / 3.9 | 36 / 2 / 3.3 | 31 / 2 / 2.6 |
| list.hasFiles | 18987 / 7 / 71.6 | 24408 / 8 / 88.8 | 14488 / 7 / 51.5 |
| list.sharedOnly | 1063 / 11 / 74.0 | 12509 / 39 / 255.5 | 4846 / 29 / 1460.8 |
| search.rare | 69 / 2 / 2.8 | 70 / 2 / 4.3 | 69 / 2 / 4.9 |
| search.common | 89 / 2 / 3.1 | 308 / 2 / 6.0 | 1104 / 2 / 12.7 |
| search.messages | 56 / 5 / 7.0 | 52 / 5 / 8.3 | 55 / 6 / 7.5 |
| sidebar.tags | 12 / 1 / 1.1 | 12 / 1 / 1.5 | 12 / 1 / 1.0 |
| sidebar.projects | 8 / 1 / 1.4 | 8 / 1 / 1.8 | 8 / 1 / 1.3 |
| sidebar.boot | 134 / 6 / 8.5 | 121 / 6 / 12.2 | 124 / 6 / 10.2 |
| messages.m4 | 5 / 2 / 2.0 | 5 / 2 / 2.5 | 5 / 2 / 2.2 |
| messages.m40 | 41 / 2 / 3.3 | 41 / 2 / 4.1 | 41 / 2 / 2.8 |
| messages.m200 | 201 / 3 / 9.4 | 201 / 3 / 13.2 | 201 / 3 / 7.3 |
| messages.m1000 | 1001 / 3 / 39.5 | 1001 / 3 / 45.7 | 1001 / 3 / 37.0 |
| convo.open | 42 / 3 / 5.3 | 42 / 3 / 5.4 | 42 / 3 / 4.1 |

Idle pollers per minute (delivery engine, maintenance loop, queued turns, playground
recovery):

| scale | ops/min | docs/min | keys/min | server ms/min | planning ms/min | round trips/min |
|---|---|---|---|---|---|---|
| 1k | 13.9 | 224 | 118 | 13.3 | 16.3 | 14.0 |
| 10k | 13.7 | 2185 | 1083 | 348.0 | 349.8 | 13.8 |
| 100k | 14.2 | 21648 | 10545 | 38.7 | 35.2 | 14.0 |

At 100k the delivery collection holds 25,000 rows, and the batch-receipt recovery (10,526
docs/min) and the legacy staging backfill (11,111 docs/min, a collection scan) were 99.9% of
the documents examined.

## Best result per path at 100k

Baseline (main run) -> final; p95 from a back-to-back A/B at 100k (baseline build, then
final build, same host minutes), because host load moved p95 between separate runs by up to
2x on actions under 10 ms.

| action | docs examined | gain | round trips | p95 ms (A/B) | same result |
|---|---|---|---|---|---|
| list.unassigned | 64 -> 32 | 2.0x | 2 -> 2 | 3.0 -> 3.6 | yes |
| list.all | 31 -> 31 | 1.0x | 2 -> 2 | 3.6 -> 3.5 | yes |
| list.deep | 1198 -> 28 | 43x | 2 -> 2 | 7.2 -> 4.2 | yes |
| list.deep200 | 5970 -> 35 | 171x | 2 -> 2 | 14.6 -> 4.1 | yes |
| list.deepTitle | 425 -> 425 | 1.0x | 2 -> 2 | 4.6 -> 5.1 | yes |
| list.deepTitleDesc | 1092 -> 29 | 38x | 2 -> 2 | 6.6 -> 4.1 | yes |
| list.deepArchived | 1031 -> 27 | 38x | 2 -> 2 | 6.2 -> 4.5 | yes |
| list.deepUnassigned | 2476 -> 32 | 77x | 2 -> 2 | 6.8 -> 3.7 | yes |
| list.pinned | 40 -> 40 | 1.0x | 2 -> 2 | 4.0 -> 4.1 | yes |
| list.archived | 27 -> 27 | 1.0x | 2 -> 2 | 3.1 -> 3.4 | yes |
| list.title | 51 -> 51 | 1.0x | 2 -> 2 | 2.6 -> 2.4 | yes |
| list.tag | 3957 -> 32 | 124x | 2 -> 2 | 16.2 -> 2.7 | yes |
| list.tagRare | 89606 -> 22 | 4073x | 2 -> 2 | 1072.3 -> 2.8 | yes |
| list.project | 27 -> 27 | 1.0x | 2 -> 2 | 2.7 -> 3.7 | yes |
| list.projectRare | 26 -> 26 | 1.0x | 2 -> 2 | 2.7 -> 3.8 | yes |
| list.endpoint | 30 -> 30 | 1.0x | 2 -> 2 | 2.3 -> 3.7 | yes |
| list.updatedAfter | 31 -> 31 | 1.0x | 2 -> 2 | 2.7 -> 3.7 | yes |
| list.hasFiles | 14488 -> 5869 | 2.5x | 7 -> 8 | 49.6 -> 38.6 | yes |
| list.sharedOnly | 4846 -> 1868 | 2.6x | 29 -> 2 | 1521.3 -> 15.7 | yes |
| search.rare | 69 -> 69 | 1.0x | 2 -> 2 | 3.0 -> 4.3 | yes |
| search.common | 1104 -> 1104 | 1.0x | 2 -> 2 | 12.2 -> 13.3 | yes |
| search.messages | 55 -> 55 | 1.0x | 6 -> 6 | 6.6 -> 8.9 | yes |
| sidebar.tags | 12 -> 12 | 1.0x | 1 -> 1 | 1.8 -> 1.3 | yes |
| sidebar.projects | 8 -> 8 | 1.0x | 1 -> 1 | 2.0 -> 1.7 | yes |
| sidebar.boot | 124 -> 92 | 1.3x | 6 -> 6 | 9.4 -> 10.3 | yes |
| messages.m4 | 5 -> 5 | 1.0x | 2 -> 2 | 1.9 -> 2.2 | yes |
| messages.m40 | 41 -> 41 | 1.0x | 2 -> 2 | 3.1 -> 3.7 | yes |
| messages.m200 | 201 -> 201 | 1.0x | 3 -> 2 | 8.4 -> 9.8 | yes |
| messages.m1000 | 1001 -> 1001 | 1.0x | 3 -> 2 | 41.4 -> 35.6 | yes |
| convo.open | 42 -> 42 | 1.0x | 3 -> 3 | 5.7 -> 4.8 | yes |

Pollers, final configuration:

| scale | ops/min | docs/min | keys/min | server ms/min | planning ms/min | round trips/min |
|---|---|---|---|---|---|---|
| 1k | 13.7 | 11 | 12 | 12.0 | 15.9 | 13.6 |
| 10k | 13.7 | 11 | 20 | 7.8 | 12.6 | 13.8 |
| 100k | 13.7 | 11 | 20 | 21.8 | 26.1 | 13.8 |

### Where 100x was not reached, and why

| path | final | floor and reason |
|---|---|---|
| first pages (`list.unassigned`, `list.all`, project, endpoint, date, archive, title) | 27 to 51 docs | A page returns 26 rows and reads 27 to decide `nextCursor`; nothing can read fewer. The title sort reads 51 because its plan fetches the `isArchived`-missing branch twice (see the pre-existing bug). |
| pinned drain | 40 docs | Every pinned row is returned. |
| tag and project lists | 12 and 8 docs | One read each, every row returned; counts are already denormalized on the documents. |
| search | 69 (rare) and 1,104 (common) docs | One document per Meili hit the user owns. The planner's `$in` point plan ends its trial first; a hinted newest-first walk reads 32 for a common word but 39,802 keys for a rare one (experiment 7b). Below this floor the search engine must sort and page by `updatedAt` itself, so Mongo fetches one page by id. |
| shared-only facet | 1,868 docs, 2 round trips | 934 active links are read to know which chats are shared, then 934 point reads and a sort. A `sharedAt` stamp on the conversation (write path plus a backfill) would make it a 27-row index walk. |
| has-files facet | 5,869 docs (567 MongoDB-only) | Every message of each candidate chat without its own `files` is read to evaluate seven attachment predicates. Experiment 9's `$or` partial index brings it to 567; a `hasFiles` stamp maintained on message writes would bring it to about 27. |
| opening a chat | docs = messages | The history route returns every message; round trips are already 2. Fewer documents means paging the history, a client change. |
| sidebar boot | 92 docs, 6 round trips | Sum of the above; 26 + 40 pins + 12 tags + 8 projects is the floor, and 2 of the 6 round trips are the shared-badge lookups. |

## Changes, gains and costs

Index build times and sizes are measured on the 100k collections (110k conversations,
25k deliveries, 2.45M messages). Write amplification was measured on a clone of the 100k
conversations with the schema's indexes, replaying the update a chat turn makes 3,000 times
on tagged and untagged rows: p50 0.31 -> 0.26 ms untagged and 0.31 -> 0.26 ms tagged, p95
0.43 -> 0.34 and 0.36 -> 0.33, i.e. no measurable cost (run-to-run noise is larger). The
new partial and sparse indexes are written only by the rows they cover.

| change | commit | gain at 100k | risk | migration | index build / size | DocumentDB 5.0 |
|---|---|---|---|---|---|---|
| 1, 1b: cursor pages add a plain range on the sort field beside the `$or` clauses; descending nullable sorts use `$not: {$gt}` | `1d58aba264`, `2312e375c3` | deep pages O(depth) -> O(page): page 41 43x, page 201 171x, title and archive page 41 38x, unassigned 77x | low: a redundant predicate; full walks identical | none | none | `$not`, `$lte` supported |
| 6: unassigned scope `chatProjectId: null` | `334e0bf1a2` | sidebar default 64 -> 32 | low: `null` matches missing on every server version | none | none | yes |
| 2: partial `{user, tags, updatedAt, _id}` over tagged chats + `tags.0` predicate | `7a9754bea2` | tag filter 124x, rare tag 4073x | low | autoIndex builds it at boot | 113 ms / 276 KB | partial with `$exists: true`: supported |
| 3: facet batches match one `$in` per tenant | `e4f44a096e` | shared-only p95 1461 -> 69 ms; has-files 1.7x | low: same rows | none | none | yes |
| 4: facet `getMore` batches of 100, no message probe for rows that already have `files` | `161f3c3950` | has-files 8,423 -> 5,869 | low; +1 round trip for has-files | none | none | yes |
| 5: shared-only reads the owner's links once and pages the named chats | `7cf3f0c467` | round trips 29 -> 3, p95 -> 9 ms | medium: restructures the facet path (tenant matching kept per link); a user with hundreds of thousands of links would send a large `$in` | none | none | yes |
| 8: whole histories and link sets in one batch | `02d24b6252` | chats over 101 messages 3 -> 2 round trips | low | none | none | yes |
| P2: partial `{batchMembersSettledAt, settledAt, _id}` over batch roots | `eba6c5eb7f` | batch-receipt pass 10,526 -> 0 docs/min | low | autoIndex / `ensureAgentTriggerDeliveryIndexes` | 43 ms / 12 KB | partial with `$exists: true`: supported |
| P1: `{capabilityStatus, updatedAt, _id}`, partial on `capabilityStatus` existing (the study first made it sparse, but a sparse compound index holds every row with `updatedAt` or `_id`; corrected in PR #19737) | `6e6e726053` | staging backfill 11,111 -> 0 docs/min | low | as P2 | 57 ms / 140 KB (sparse version: 644 KB, whole collection) | partial with `$exists: true`: supported |
| 9 (not committed): `$or` partial index on file-bearing messages | RESULTS row 9 | has-files 5,869 -> 567 | MongoDB-only: DocumentDB rejects `$or` partial filters (the build fails and is logged; queries fall back) | as 2 | 13.6 s / 444 KB | no |

## Equivalence evidence

- **Responses**: all 30 actions at 1k, 10k and 100k return byte-identical bodies
  (SHA-256 per response, chained per action) for the baseline and the final build;
  `perf/harness/compare.js` exits 0 for each scale. Two separate baseline runs produced the
  same hashes, so the comparison is deterministic.
- **No lost or duplicated rows**: 10 listings (newest, unassigned, archive, title both ways,
  created, pinned, a tag, a project, a search) walked page by page through `nextCursor`:
  whole listings at 1k and 10k, the first 400 pages (10,000 rows) at 100k, identical ordered
  ids and duplicate counts. Before 1b (which changes only descending title and archive
  pages, covered by the 400-page walks), the final build also walked the whole 100k newest
  (83,841 rows), unassigned (67,292) and archive (14,618) listings with no duplicates, and
  the whole title listing (83,841 distinct rows, each returned, plus the 639 pre-existing
  repeats).
- **Messages**: every message load returns the same body (a 1,000-message chat included).
- **Behavioural tests**: `conversation`, `convoStructure`, `message`, `conversationTag`,
  `playgroundPublication`, the four `triggerDelivery` method suites, the `triggerDelivery`
  model suite, `insights` and the `documentdb` static guard: 12 suites, 1,082 tests, pass.
  `tsc --noEmit` on `packages/data-schemas` and ESLint on every touched file are clean. The
  `api` route tests mock `~/models`, so they cannot exercise these methods and were not run.

## Pre-existing defects found

1. **Title-sorted pagination repeats and loses rows** (all versions on dev). The title list
   is served by a `SORT_MERGE` over two branches of `{user, isArchived, title, updatedAt,
   _id}`: `isArchived` missing (fetched, to tell missing from null) and `isArchived: false`.
   Within the missing-title group the merge emits the fetched branch first instead of
   ordering by `updatedAt`, while the cursor assumes one `updatedAt` order. Ascending, the
   next page re-includes rows (639 repeats in the first 10,000 rows at 100k); descending, a
   row can be skipped (seen at 10k in the first seed). It needs legacy chats that lack both
   `title` and `isArchived`. Fix options: backfill `isArchived: false` on rows missing it
   (then the plan has one branch), or match `isArchived: {$ne: true}` if explicit `null`
   values can be treated as not archived.
2. **The facet stream fetched 1,000 rows per `getMore`** although it sized its first batch at
   100 (`Aggregate.cursor({ batchSize })` does not reach `getMore`); fixed by experiment 4.
3. **Two trigger maintenance passes were O(collection) on every pass** (fixed by P1, P2), and
   the delivery claim replans on every idle poll (open, below).
4. **Planner trials are expensive on `conversations`** (29 indexes at baseline): a cold plan for the
   rare-tag query spent 896 ms planning, the common search 184 to 300 ms with 34 candidate
   plans. Any index build or restart flushes the plan cache, and deep pages whose cost grew
   with depth kept replanning in the baseline. The changes above remove the worst shapes;
   consolidating the conversation indexes is a separate, riskier lever.

## Smallest set worth turning into PRs, by gain per risk

1. **Cursor range bounds + unassigned null filter** (commits 1, 1b, 6): query-only, no index,
   no migration. Every scrolled page in every list stops rescanning the user's history.
2. **Trigger maintenance indexes** (P1, P2): two small partial indexes, DocumentDB
   safe, idle poller cost 21,648 -> 11 documents examined per minute at 100k.
3. **Bookmark tag index** (2): one partial index plus one predicate; the rare-tag filter went
   from 1.1 s to 3 ms.
4. **Facet path** (3, 4, 5, and the link half of 8): shared-only 1.5 s -> 16 ms and 29 -> 2
   round trips, has-files 2.5x. Most code of the set; review the tenant handling.
5. **History in one batch** (the message half of 8): one round trip less for chats over 101
   messages; a one-line change.

Not recommended: experiment 7 (no gain) and 7b (a hint that makes rare searches 15x slower).
Optional, MongoDB-only: experiment 9 for has-files.

## Not done, and limits

- **Claim replanning** is left as is. Per-branch queries with hints would drop its planning
  (2.7 ms per poll quiet, about 86 ms loaded) to near zero but cost six more round trips per
  poll and make the claim depend on every index existing; on the fleet the waiting, not the
  planning, made the lines slow. Raising the idle ceiling (`idlePolling.deliveryMaxIntervalMs`,
  15 s) is the cheaper lever if fewer polls are wanted.
- JWT verification is stubbed (the per-request user lookup is not counted) and Meili is
  faked (its latency is not counted). One user at a time, no concurrent load, one standalone
  mongod with a 2 GB cache; the DocumentDB compatibility of the new constructs is checked
  against the repo's static guard and AWS's documented support, not a live cluster.
- Outside the request paths, the conversations collection also logged slow
  `{user}`-scoped counts and `_id` scans on the fleet (account and verify tooling); not
  measured here.

## Reproduce

`perf/README.md` has the commands; `perf/RESULTS.md` has one line per experiment;
`perf/results/<label>/` holds every run (profiler ops, plans, `explain` at 100k for the
baseline and final, latency samples, hashes, walks, write cost, poller breakdowns).
