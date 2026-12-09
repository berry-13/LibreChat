# Prompt-cache hit rate: plan (rev 3)

Base: `origin/dev` at `ac2dbbb465` (2026-12-09), `@librechat/agents` 4.2.26 (`packages/api/package.json:124`). SDK paths are `agents@4.2.26 src/...`. Hit rate means cache_read / all prompt tokens over 30 days on chat.librechat.ai. Rev 2 folded in two independent reviews ([TRIAGE.md](TRIAGE.md)); rev 3 folds in the M0 results from lc-demo and decides the TTL question. Every gain below is a range with its assumptions, and every range is checked by a named measurement.

## Rev 3: what M0 decided

M0 ran on lc-demo on 2026-12-09: a standalone MongoDB 8.3.8 (no secondary, so on the primary under `nice`), 30 days, aggregates only, query text as in the [appendix](#appendix-m0-queries).

| Query | Result | Consequence |
|---|---|---|
| Q1 paid TTL | Factor 2.0 for every Claude 5.x model and week (Opus 5.5, week of Nov 8: 1.975). Sonnet 4.5 has no rate in Q1 and was not measured; it takes the same SDK default. | Production pays 1h writes. |
| Q2 by turn | 1,052 conversations, 797M Claude prompt tokens: 86.4% hits, 12.4% writes, 1.2% uncached. At 2x, writes are 71-82% of Claude prompt spend (reads at 0.1x or 0.05x). | Writes are the bill. |
| Q2 turn 1 | 12.2M of 98.5M writes (12.4%); turn 1 writes 56% and already hits 29%, most likely shared agent prefixes reused across conversations inside the hour. 313 conversations have one turn, 227 have 21 or more; 43 switched model. | The cold prefix is a small share of writes. |
| Q2 turns 2+ | 86.3M writes (88%). Turns 21+ alone write 37.8M at an 8.6% write share. | Long conversations dominate writes. |
| Q3 gaps | 704 conversations, 5,475 gaps, 1,014 of them 5-60 min. Token-weighted: written 32.3M, p<5 216.7M, p5-60 70.5M, p>60 48.0M. | See below. |
| Q4 | openai/gpt-5 is mostly OpenRouter (1,167 rows, 29% hits), 76% plain rows. | O3 waits for M1. |
| Q5 | Abort rows always plain; Gemini, grok and title rows mostly plain. | M1 (in progress). |
| Q6 | Sonnet 5.5 read overcharge $6.60 in 30 days (66.0M read tokens). | B1 (in progress). |

**Mix caveat.** Claude message rows are 81% Sonnet 4.5 (7,827 native, 3,142 via OpenRouter). Sonnet 5.5 has 678 rows and wrote 30.3M tokens against 66.0M read, 31% of its cached tokens, the figure rev 2 started from. Q2 and Q3 describe the 4.5-heavy mix, and M0b checks 5.5 on its own.

### TTL economics, recomputed

Server's quick rule is the plan's break-even. Per message token, 5m pays 1.25 on the first write and on every later gap of 5 minutes or more; 1h pays 2.0 on the first write and on every gap over 60 minutes, and r on gaps of 5-60 minutes (a hit refreshes either TTL at no cost). Summed over gaps, token-weighted, 1h saves `(1.25 - r) x p5_60 - 0.75 x (written + p60)` against 5m on message breakpoints: 84.6M - 60.3M = 24.3M input-token equivalents at r = 0.05, 20.8M at r = 0.1 (Sonnet 4.5).

Assumptions, and which way each moves the answer:
1. `written` counts each message once. When the per-turn tail is non-empty (cause 2), the previous user message and reply are written a second time; with every message written twice, 1h's edge is +0.1M at r = 0.05 and -3.4M at r = 0.1. A loose check says the real multiplier is near 1: turn 2+ writes are 86.3M, and gap rewrites over 60 minutes (48.0M plus about 12M of system prefix) plus first writes of new messages (about 30M) already reach about 90M. The units differ (message `tokenCount` against API tokens), so this narrows the range without closing it.
2. `tokenCount` stands in for API tokens. Uniform scaling keeps the sign, not the size.
3. Tools and system are not in Q3. Estimated separately with a prefix of 10-25k tokens (turn 1 averages 20.9k) and 600-1,000 gaps over 60 minutes (Q3's mean prefix per gap, 61k, applied to p>60).
4. Turn 1's 6.4M cross-conversation reads stay under 1h and lose 0-100% of their hits under 5m.
5. Branches are linearized by time; 43 conversations switched model.

Against today, Claude prompt spend is about 241-276M input-token equivalents per 30 days on lc-demo:

| Option | Messages | Tools and system | Turn-1 reuse | Spend vs today |
|---|---|---|---|---|
| 1h everywhere (today) | 0 | 0 | 0 | 0 |
| 1h prefix, 5m messages | +20.8 to +24.3M; -3.4 to +0.1M if every message is written twice | 0 | 0 | -1% to +10%, central +9% |
| 5m everywhere | as above | -1.5 to +6.0M | 0 to +7.7M | -2% to +16%, central +11% |
| X1: cross-conversation stable prefix, 1h kept | 0 | 0 | -2.9 to -13.4M | -1% to -5.5% |

X1 assumes 40-80% of turn-1 writes are the shared tools-and-system prefix and that 30-70% of first turns find the same agent's prefix warm inside the hour; each converted token saves 1.95.

**Decision.**
- **Keep 1h everywhere.** No shorter-TTL option has a positive central estimate, and the best case for 5m messages is a 1% saving, inside the noise of a 7-day split.
- **T0 as a 5m trial is dropped for this mix.** A concurrent arm would pay an expected 9-11% more on its share to measure a range whose best end is break-even. It comes back only if M0b shows Sonnet 5.5 differs, and then needs no code: `promptCacheTtl: '5m'` on one model spec preset or agent is already honored (`packages/api/src/endpoints/anthropic/llm.ts:171`, `:296-298`).
- **A1 and A2 are shelved.** Mixed TTL can only win where 5m messages win.
- **The cold turn-1 write (X1) is the largest addressable lever left, and it is small:** 1-5.5%. 88% of writes land in turns 2+, mostly rewrites after gaps over an hour, which no Anthropic TTL covers. X1 needs code (a tools-and-system block byte-identical across users: user variables, per-user MCP tools and dates moved out of it), so it is an owner decision, not started.

## Rev 2 corrections, still true

- **S1 is cut.** #17146 fixes the same cause on every provider, and S1 alone regresses the case where the per-turn text does not change between turns (it is byte-stable in the system string today and would start moving).
- **M0 comes first: zero code, read-only queries on stored rows** ([appendix](#appendix-m0-queries)). Rev 1 said the paid TTL "cannot be checked from stored rows". It can: each prompt row stores `tokenValue` next to `inputTokens`, `writeTokens` and `readTokens` (`packages/data-schemas/src/methods/transaction.ts:241-258`), so the effective write multiplier is `(|tokenValue| - input*im - read*rm) / (write*im)`. 2.0 means all 1h writes, 1.25 means all 5m.
- **A per-agent or per-spec TTL needs no code.** `promptCacheTtl` is already an agent, preset and model-spec parameter (`packages/data-provider/src/schemas.ts:1459`, `parameterSettings.ts:477`), read at `packages/api/src/endpoints/anthropic/llm.ts:171` and forwarded at `:296-298`.
- **New billing bug, B1.** Anthropic prices Sonnet 5.5 cache reads at $0.10/MTok, 0.05x input (live pricing page, checked 2026-12-09). `packages/data-schemas/src/methods/tx.ts:416-417` bills `read: 0.2`, so LibreChat debits users twice the real read price on Sonnet 5.5, its highest-volume cached model. Opus 5.5 (`:424`, $0.20), Fable 5.2 (`:430`, $0.20), Fable 5.1 (`:429`, $0.25), Sonnet 5 (`:415`, $0.20) and Haiku 5.5 (`:410`, $0.01) match the page.
- **#15959 has changed shape.** Its head is now `2900f95df1` (+311, 9 files, mergeable): retention and `knownOpenAIParams` only. The `prompt_cache_key` code lives on the earlier head (`0544a13ff7`), and three bugs found there become requirements for O1b.
- **Corrected facts.** OpenRouter already receives `user` (`packages/api/src/endpoints/custom/initialize.ts:306`, a known param at `openai/llm.ts:47`). Self-summarization reuses the agent's prefix rather than building its own (`agents@4.2.26 src/summarization/node.ts:1006-1031`, `:2473`). Pruning truncates as "a pure function of (content, cap)" (`src/messages/prune.ts:1228-1237`), so it rewrites a result once per tier change, not every turn. `repairStreamUsageMetadata` is at `src/llm/vertexai/index.ts:61-71` and swaps whole objects without dropping `input_token_details`. No `promptCache` block exists on the anthropic or bedrock endpoint schemas (`packages/data-provider/src/config.ts:3524-3532`, `:1096-1104`); only `endpoints.agents.promptCache.stableContext` exists (`:2294`).

## Why Anthropic writes 31% of prompt tokens

Layout and breakpoints are as in rev 1: the last static tool (`src/messages/anthropicToolCache.ts:192-264`), the stable and conversation system blocks (`src/agents/AgentContext.ts:1749-1763`), the last history assistant message (`:1634-1645`), and the tail (`src/messages/cache.ts:531`). The per-turn part (`additional_instructions`) is inserted just before the latest user message (`AgentContext.ts:1608-1631`). On the next turn it moves, so the previous user message, reply and tool results are written again.

It is non-empty far more often than rev 1 implied. Besides memory (`api/server/controllers/agents/client.js:2970-3010`), RAG (`:2838-2845`), the skills catalog (`packages/api/src/agents/skills.ts:824`), the web-search time (`api/server/services/ToolService.js:1091`) and temporal instructions (`packages/api/src/agents/initialize.ts:2866-2884`), it carries static text: the artifacts prompt (`initialize.ts:2905-2911`), the memory tool guard (`:2666`) and a system-prompt summary (`AgentContext.ts:1217-1224`). Any agent with artifacts on pays the moving-tail rewrite every turn.

The causes, without a rank until M0 measures them:
1. **Cold prefix per conversation.** Turn 1 writes everything. A 6-turn chat with a 6k tools-and-system prefix and 0.8k per turn writes about 20% even with perfect append-only caching. This is a floor that no change below removes, unless the prefix is byte-identical across conversations and users (user variables and per-user MCP tool sets break that).
2. **The moving per-turn tail**, above. Fixed by #17146.
3. **Signed thinking not replayed** after a Claude tool turn, 5-10k tokens rewritten (#17189).
4. **Temporal text with `stableContext` off** (`config.ts:2294`, default false).
5. **Model, thinking or effort changed mid-conversation**, regenerate, edit and branch. Caches are model-scoped.
6. **Pruning tier changes**, minor (see above).

Claude Code's 1.4% writes come mostly from long tool loops on one prefix. It is not a like-for-like target for short chats.

## Expected gain per provider

Assumptions that apply to every row: the 30-day production mix stays the same; numbers are prompt-side only (output and thinking are billed at 5x input on Sonnet 5.5 and are untouched); "after" means M1, C0, #17149, #17189 and #17146 have landed.

| Provider (today) | Levers | Expected after | Assumptions, and the measurement that falsifies it |
|---|---|---|---|
| Claude native, Sonnet 5.5 (68% hits, 31% writes) | C0, #17189, #17146, X1 | 75-84% hits, 15-25% writes | Floor is gap rewrites over an hour plus the cold prefix. On lc-demo's 4.5-heavy mix turn 1 is only 12% of writes; M0b checks whether 5.5 matches. The #17102 run (78.6% to 88.1%) is one synthetic multi-turn tool scenario, an upper bound only. |
| Claude via OpenRouter (83%) | same series | 85-90% | Per-turn text is already moved; gain is from #17189 and #17146. OpenRouter Responses sends one top-level `cache_control` (`src/llm/openai/index.ts:2548-2555`), so mixed TTL cannot apply there. |
| Bedrock Claude | same | as native | Tested offline only (#17102). Non-Claude models are clamped to 5m (`src/messages/cache.ts:118-126`). |
| GPT-6 luna (91-93%) | O1b key, #17149 | 93-97% | Writes are paid on GPT-5.6 and GPT-6 (`tx.ts:446-454`), so `24h` retention has a cost. Falsified if O1b's per-user key shows no change in a 7-day split. |
| openai/gpt-5 (30%) | diagnose only (O3) | unknown | Rev 1's routing theory lost its main support (`user` is sent). Openai/* on OpenRouter already uses a user-anchored layout (`AgentContext.ts:1530-1579`). M0 Q4 splits rows by endpoint first. |
| Gemini 4 (30-38%) | C0, #17146 | 40-70% | Wide on purpose: implicit caching is best effort and needs a minimum prefix. No write fee, so every gain is pure saving. Measured after M1b, because misses are not recorded today. |
| DeepSeek (65-90%) | #17146 | 85-95% | #17102 comment: 98-99% at turn start on the integration build. |
| grok, gpt-4o-mini (not recorded) | M1 | measure only | Title and summary prompts are mostly under OpenAI's 1,024-token minimum, so 0 is expected. |

**Claude prompt cost**, relative to all-uncached, at Anthropic's Sonnet 5.5 rates with 1h writes kept (read 0.05x, write 2x): cost = 0.05 x hits + 2 x writes + uncached. Today (68 / 31) is 0.66. The full series at 75-84% hits and 15-25% writes is 0.34-0.54, 19-48% less. On lc-demo's whole Claude mix (86 / 12) the same series can only remove the non-gap rewrites in turns 2+, at most about 30M of 86M writes: 0-20% less. TTL options are costed in [Rev 3](#ttl-economics-recomputed).

## PR split and order

Each PR is under 1,500 lines and 40 files. Sizes are estimates except where a PR exists.

| # | Repo | Change | Size | Success criterion |
|---|---|---|---|---|
| **M0** | none | Done 2026-12-09 on lc-demo ([Rev 3](#rev-3-what-m0-decided)). | 0 code | Answered all six. |
| **M0b** | none | Q2 and Q3 again with `model: /claude-sonnet-5-5/` and with `model: /^anthropic\//`; plus turn-1 writes grouped by the conversation's `agent_id` or `spec` and by distinct users per agent per hour. | 0 code | Says whether Sonnet 5.5 shares the 4.5 verdict, and bounds X1 by agent. |
| **B1** | LibreChat | Sonnet 5.5 cache read 0.2 to 0.1 (`tx.ts:416-417`), one test pinning the rate against the published price. Fix through `/bugfix`, independent of the rest. | ~15 lines, 2 files | Spec asserts 0.1; Q6 sizes what was overcharged. |
| **M1** | LibreChat | Structured row whenever the provider reports cache fields, 0 included: a presence bit from provider usage replaces the `> 0` gates (`packages/api/src/agents/usage.ts:351,1336,1363`), because the `Number(...) or 0` fallback already erased it (`:241-242`). Persist `write1hTokens` and `write12hTokens` (`schema/transaction.ts:54-56`). Title usage keeps cache fields: the mapping at `client.js:6223-6243` moves into a TS helper in `packages/api` (CJS stays wiring). Structured spend writes the zero-completion row like the plain path (`packages/api/src/agents/transactions.ts:307` vs `:358`), or Insights loses those calls (`packages/data-schemas/src/methods/insights.ts:719`). | ~350 lines, 8 files | A 0-hit grok row is structured with `readTokens: 0`; title rows carry cache tokens; Insights call counts unchanged on a replayed day; total cost unchanged. |
| **M1b** | agents | Google: emit `cache_read: 0` whenever `usageMetadata` is present (Gemini omits `cachedContentTokenCount` on a miss), not only `!= null` (`src/llm/google/index.ts:238`). Vertex via `@langchain/google-common` 2.2.0 maps the field when present (`dist/utils/gemini.js:584`) but has the same omission. One live xAI probe. | ~60 lines | Gemini miss rows show 0 reads instead of plain rows. |
| **T0** | config | Dropped for the lc-demo mix: every 5m arm is expected to cost more (Rev 3). Reopens only if M0b shows Sonnet 5.5 pays under 5m, as `promptCacheTtl: '5m'` on one model spec or agent for 7 days, no code. | 0 code | Write multiplier 1.25-1.4 and prompt cost per turn at least 5% below the 1h arm. Roll back by removing the parameter. |
| **C0** | config | `stableContext: true`. It is one global yaml boolean (`packages/api/src/agents/promptCache.ts:11-13`), so this is a before/after comparison, not a canary. Expect a small move: memory, RAG, skills and the artifacts prompt still ride the tail, and a day rollover adds a run-date line (`packages/api/src/agents/run.ts:3035-3042`). Land after M1 so there is a baseline. | 0 code | Write share falls on agents with temporal instructions or web search; no hit-rate drop elsewhere over 7 days. |
| **R1** | review | #17149 (Responses output replay, also an OpenAI lever), then #17189 (signed thinking). Also look at #17720 (file text moves every turn with `execute_code` plus `resendFiles`). | not ours | Writes per Claude tool turn fall by the thinking size in a replay. |
| **R2** | review | #17146 with #17514 folded in: ask for a rebase, a 3-way split (schema and ledger, anchor, Send wiring), a cap on `contextAnchor` and `contextUpdates`, and `/api` wiring-only controller edits. #17147 stays on hold for agents#614. | not ours | Writes fall to 15-25% on Claude; Gemini hit rate rises with no regression on unchanged per-turn text. |
| **A1, A2** | agents, LibreChat | Shelved. Separate TTLs for tools-and-system and for messages (with the non-increasing clamp and a yaml surface under `endpoints.agents.promptCache`) only pay where 5m messages pay, which M0 rules out for this mix. | was ~650 lines | Reopen only on a T0 arm that beats 1h. |
| **X1** | agents, LibreChat | Proposal, owner decision 6. Keep the tools-and-system block byte-identical across users of one agent so turn 1 reads it: user variables, per-user MCP tools and dates move behind the system breakpoint. Size after M0b. | unsized | Turn-1 hit rate up from 29%; Claude prompt spend 1-5.5% lower. |
| **M2** | LibreChat | OpenRouter reports Claude writes without a TTL split, so `getOneHourCacheWrites` (`usage.ts:101-116`) bills them at the 5m rate while OpenRouter bills 1h at 2x. Attribute writes to the TTL the request sent. Confirm with one OpenRouter generation cost record first. | ~80 lines | Ledger matches the OpenRouter invoice for one sampled day within 2%. |
| **O1a** | LibreChat | #15959 as it stands (`2900f95df1`): retention plus the `knownOpenAIParams` fix, first-party only. Add a model or api-version guard for Azure before `prompt_cache_retention` is sent, and say in the yaml docs that `24h` retention is billed. | +311 now, ~+60 more | Azure deployments on older api-versions get no new 400s. |
| **O1b** | LibreChat | `prompt_cache_key` and scope, from `0544a13ff7`, rebased. Three required fixes: `conversation_instructions` (`run.ts:3186`) is `excluded` from the digest; the key is kept on self-summarization, which reuses the prefix; the scope digest includes `tenantId` (`shared` is per tenant, `user` is per tenant and user), and the user id is hashed. Confirm the key is serialized on the Responses path. | ~1,400 lines | Key stable across turns of one user, distinct across tenants; GPT-6 hit rate up 1-4 points in a 7-day split. |
| **O3** | LibreChat | Code only if M0 Q4 and one wire capture show routing is the cause. | ~150 lines, conditional | |

**Order.** M0 is done; B1, M1 and M1b are in progress. Then C0, and M0b in parallel (zero code). R1 and R2 run alongside, since they are someone else's queue. T0 only if M0b reopens it; A1 and A2 only on a T0 arm that beats 1h; X1 on the owner's call. O1a is ready now; O1b after it. O3 only on evidence.

## Risks

- **Shared caches across users and tenants.** Anthropic caches by content per workspace, so every LibreChat user and tenant behind one API key shares them: a fast first token tells a user that someone else sent the same prefix. 1h TTL widens that window 12x. Low risk for identical agent prompts; real for prefixes that embed shared files or memory. The same holds for OpenAI keys, hence the tenant in O1b's digest. Keep the `user` default for `promptCacheScope`.
- **Mixed TTL 400s.** Anthropic and Bedrock require non-increasing TTL from tools to system to messages; SDK marker budgeting can drop the conversation breakpoint (`AgentContext.ts:1384-1411`). Moot while A1 is shelved; A1 clamps and tests per provider if it reopens.
- **`stableContext` on**: the model reads the conversation's start date until a date event arrives (#16369).
- **#17146 adds unbounded per-message fields**; ask for a cap before merge.
- **M1 changes row shape.** Dashboards counting plain against structured rows shift; Insights call counts must not.
- **B1 lowers what users are charged** for Sonnet 5.5 reads; no ledger rewrite of past rows is proposed (owner decision 1).
- **`24h` OpenAI retention is billed**; O1a keeps it an administrator setting only, as #15959 already strips it from author parameters.

## Cost impact

- Claude: production pays 1h (Q1), and keeping it is the cheapest TTL (Rev 3); a 5m switch would add 9-11%. The full series saves 19-48% of Sonnet 5.5 prompt spend and 0-20% on lc-demo's whole Claude mix; X1 another 1-5.5%.
- B1: users' Sonnet 5.5 read charges halve; deployment cost unchanged. M2 corrects an under-charge on OpenRouter Claude writes.
- Gemini and DeepSeek: pure saving on any hit-rate gain. OpenAI: small on GPT-6; gateway outcome unknown until O3.
- Prompt spend is not the whole bill: output is 5x input on Sonnet 5.5 and is untouched by every lever here.

## Owner decisions

1. **B1 scope.** Recommend: fix the rate now as a standalone bugfix, no rewrite of historical transactions; report the Q6 total so a goodwill credit can be decided separately.
2. **Who runs M0, where.** Recommend: the owner runs the appendix on a read replica or analytics secondary with `allowDiskUse`, 30-day window, and shares only the aggregates.
3. **T0.** Q1 shows 2x, so it was not skipped on that ground; M0 then prices every 5m arm above 1h. Recommend: drop T0 and shelve A1 and A2; run M0b, and reopen a single per-model arm only if Sonnet 5.5 differs.
4. **C0 on chat.librechat.ai.** Recommend: turn it on after M1 lands, as a before/after with same-weekday windows, accepting start-date semantics.
5. **#17146 path.** Recommend: ask the author for the 3-way split and the cap with a two-week window; take it over only if that stalls, since it is the core of the Claude and Gemini gain.
6. **X1, cross-conversation stable prefix.** Worth 1-5.5% of Claude prompt spend on lc-demo, needs code in the agents SDK and LibreChat, and was not in the approved scope. Recommend: size it after M0b's per-agent turn-1 numbers, and only then decide.

## Appendix: M0 queries

Read-only `mongosh` aggregations, not run against any production database. Run on a secondary (`db.getMongo().setReadPref('secondary')`), MongoDB 5.0 or later (`$setWindowFields`, `$dateTrunc`). Transaction token fields are stored signed, so every query uses `$abs`. Rates are LibreChat's own (`tx.ts` at `ac2dbbb465`), because `tokenValue` was computed with them.

```js
const since = new Date(Date.now() - 30 * 864e5);
db.getMongo().setReadPref('secondary');
```

**Q1. Which TTL does production pay?** Effective write multiplier per model and week; `share1h` = (factor - 1.25) / 0.75. OpenRouter rows (model `anthropic/...`) priced through `endpointTokenConfig` and Haiku 5.5 (long-context tier) are excluded; group by model shows the route.

```js
const rates = [ // first match wins
  { re: 'claude-sonnet-5[-.]5', im: 2, rm: 0.2 },
  { re: 'claude-opus-5[-.]5', im: 4, rm: 0.2 },
  { re: 'claude-fable-5-2', im: 8, rm: 0.2 },
  { re: 'claude-sonnet-5', im: 2, rm: 0.2 },
];
const branches = rates.map((r) => ({
  case: { $regexMatch: { input: '$model', regex: r.re } },
  then: { im: r.im, rm: r.rm },
}));
db.transactions.aggregate([
  { $match: { createdAt: { $gte: since }, tokenType: 'prompt', writeTokens: { $nin: [0, null] },
      model: { $regex: 'claude', $not: /^anthropic\// } } },
  { $set: { r: { $switch: { branches, default: null } }, w: { $abs: '$writeTokens' } } },
  { $match: { r: { $ne: null } } },
  { $set: { f: { $divide: [
      { $subtract: [{ $abs: '$tokenValue' }, { $add: [
        { $multiply: [{ $abs: { $ifNull: ['$inputTokens', 0] } }, '$r.im'] },
        { $multiply: [{ $abs: { $ifNull: ['$readTokens', 0] } }, '$r.rm'] } ] }] },
      { $multiply: ['$w', '$r.im'] } ] } } },
  { $group: { _id: { model: '$model', week: { $dateTrunc: { date: '$createdAt', unit: 'week' } } },
      rows: { $sum: 1 }, writeTokens: { $sum: '$w' }, fw: { $sum: { $multiply: ['$f', '$w'] } },
      rows1h: { $sum: { $cond: [{ $gte: ['$f', 1.9] }, 1, 0] } },
      rows5m: { $sum: { $cond: [{ $lte: ['$f', 1.35] }, 1, 0] } } } },
  { $set: { factor: { $divide: ['$fw', '$writeTokens'] } } },
  { $set: { share1h: { $divide: [{ $subtract: ['$factor', 1.25] }, 0.75] } } },
  { $sort: { '_id.model': 1, '_id.week': 1 } },
], { allowDiskUse: true });
```

**Q2. Writes by turn index, conversation depth, model switches.** A turn is all message-context prompt rows sharing a `messageId`.

```js
const tok = (f) => ({ $abs: { $ifNull: [f, 0] } });
db.transactions.aggregate([
  { $match: { createdAt: { $gte: since }, tokenType: 'prompt', context: 'message',
      model: /claude/, conversationId: { $type: 'string' } } },
  { $group: { _id: { c: '$conversationId', m: '$messageId' }, at: { $min: '$createdAt' },
      model: { $first: '$model' },
      input: { $sum: { $cond: [{ $eq: [{ $ifNull: ['$inputTokens', null] }, null] },
        { $abs: '$rawAmount' }, tok('$inputTokens')] } },
      write: { $sum: tok('$writeTokens') }, read: { $sum: tok('$readTokens') } } },
  { $setWindowFields: { partitionBy: '$_id.c', sortBy: { at: 1 }, output: {
      turn: { $documentNumber: {} },
      depth: { $count: {}, window: { documents: ['unbounded', 'unbounded'] } },
      models: { $addToSet: '$model', window: { documents: ['unbounded', 'unbounded'] } } } } },
  { $set: { total: { $add: ['$input', '$write', '$read'] },
      bucket: { $switch: { branches: [
        { case: { $eq: ['$turn', 1] }, then: '01' }, { case: { $eq: ['$turn', 2] }, then: '02' },
        { case: { $lte: ['$turn', 5] }, then: '03-05' }, { case: { $lte: ['$turn', 10] }, then: '06-10' },
        { case: { $lte: ['$turn', 20] }, then: '11-20' } ], default: '21+' } } } },
  { $facet: {
      byTurn: [ { $group: { _id: '$bucket', turns: { $sum: 1 }, total: { $sum: '$total' },
          write: { $sum: '$write' }, read: { $sum: '$read' } } },
        { $set: { writeShare: { $divide: ['$write', '$total'] },
          hit: { $divide: ['$read', '$total'] } } }, { $sort: { _id: 1 } } ],
      depth: [ { $match: { turn: 1 } }, { $group: { _id: { $min: ['$depth', 21] }, conversations: { $sum: 1 } } },
        { $sort: { _id: 1 } } ],
      modelSwitch: [ { $match: { turn: 1 } }, { $group: { _id: { $gt: [{ $size: '$models' }, 1] },
          conversations: { $sum: 1 } } } ] } },
], { allowDiskUse: true });
```

Read `byTurn`: the turn-1 write total over the overall write total is the cold-prefix share of the 31%.

**Q3. Token-weighted reply gaps, Claude conversations.** For each user message, the gap from the previous message's last update and the tokens already in the prefix. Branches (regenerate, edit) are linearized by time, an approximation. Decision for message breakpoints: 1h pays if `p5_60 * (1.25 - r) > 0.75 * (written + p60)`, with r = 0.05 on Sonnet 5.5.

```js
db.messages.aggregate([
  { $match: { createdAt: { $gte: since } } },
  { $setWindowFields: { partitionBy: '$conversationId', sortBy: { createdAt: 1 }, output: {
      prevAt: { $shift: { output: { $ifNull: ['$updatedAt', '$createdAt'] }, by: -1 } },
      prefix: { $sum: { $ifNull: ['$tokenCount', 0] }, window: { documents: ['unbounded', -1] } } } } },
  { $set: { gapMin: { $cond: [{ $and: ['$isCreatedByUser', { $ne: ['$prevAt', null] }] },
      { $divide: [{ $subtract: ['$createdAt', '$prevAt'] }, 60000] }, null] } } },
  { $group: { _id: '$conversationId', written: { $sum: { $ifNull: ['$tokenCount', 0] } },
      gaps: { $sum: { $cond: [{ $ne: ['$gapMin', null] }, 1, 0] } },
      g5_60: { $sum: { $cond: [{ $and: [{ $gte: ['$gapMin', 5] }, { $lt: ['$gapMin', 60] }] }, 1, 0] } },
      p_lt5: { $sum: { $cond: [{ $and: [{ $ne: ['$gapMin', null] }, { $lt: ['$gapMin', 5] }] }, '$prefix', 0] } },
      p5_60: { $sum: { $cond: [{ $and: [{ $gte: ['$gapMin', 5] }, { $lt: ['$gapMin', 60] }] }, '$prefix', 0] } },
      p60: { $sum: { $cond: [{ $gte: ['$gapMin', 60] }, '$prefix', 0] } } } },
  { $lookup: { from: 'transactions', let: { c: '$_id' }, as: 'claude', pipeline: [
      { $match: { $expr: { $eq: ['$conversationId', '$$c'] }, model: /claude/ } },
      { $limit: 1 }, { $project: { _id: 1 } } ] } },
  { $match: { 'claude.0': { $exists: true } } },
  { $group: { _id: null, conversations: { $sum: 1 }, gaps: { $sum: '$gaps' }, g5_60: { $sum: '$g5_60' },
      written: { $sum: '$written' }, p_lt5: { $sum: '$p_lt5' }, p5_60: { $sum: '$p5_60' }, p60: { $sum: '$p60' } } },
], { allowDiskUse: true });
```

**Q4. openai/gpt-5 by endpoint.** Transactions carry no endpoint; the response message does.

```js
db.transactions.aggregate([
  { $match: { createdAt: { $gte: since }, tokenType: 'prompt', model: /^(openai\/)?gpt-5$/ } },
  { $lookup: { from: 'messages', localField: 'messageId', foreignField: 'messageId', as: 'msg',
      pipeline: [{ $project: { endpoint: 1 } }] } },
  { $group: { _id: { model: '$model', endpoint: { $first: '$msg.endpoint' } }, rows: { $sum: 1 },
      plainRows: { $sum: { $cond: [{ $eq: [{ $ifNull: ['$readTokens', null] }, null] }, 1, 0] } },
      prompt: { $sum: { $abs: '$rawAmount' } }, read: { $sum: { $abs: { $ifNull: ['$readTokens', 0] } } },
      write: { $sum: { $abs: { $ifNull: ['$writeTokens', 0] } } } } },
  { $set: { hit: { $divide: ['$read', '$prompt'] } } },
], { allowDiskUse: true });
```

**Q5. Plain-row share and zero-output turns**, per model and context.

```js
db.transactions.aggregate([
  { $match: { createdAt: { $gte: since }, tokenType: { $in: ['prompt', 'completion'] } } },
  { $group: { _id: { model: '$model', context: '$context' },
      promptRows: { $sum: { $cond: [{ $eq: ['$tokenType', 'prompt'] }, 1, 0] } },
      plainPromptRows: { $sum: { $cond: [{ $and: [{ $eq: ['$tokenType', 'prompt'] },
        { $eq: [{ $ifNull: ['$readTokens', null] }, null] }] }, 1, 0] } },
      zeroCompletionRows: { $sum: { $cond: [{ $and: [{ $eq: ['$tokenType', 'completion'] },
        { $eq: ['$rawAmount', 0] }] }, 1, 0] } } } },
  { $sort: { promptRows: -1 } }, { $limit: 60 },
], { allowDiskUse: true });
```

**Q6. Sonnet 5.5 read overcharge (B1).** Credits are $1 per 1,000,000; the overcharge is 0.1 credit per read token.

```js
db.transactions.aggregate([
  { $match: { createdAt: { $gte: since }, tokenType: 'prompt',
      model: { $regex: 'claude-sonnet-5[-.]5', $not: /^anthropic\// },
      readTokens: { $nin: [0, null] } } },
  { $group: { _id: '$model', readTokens: { $sum: { $abs: '$readTokens' } } } },
  { $set: { overchargedUsd: { $divide: [{ $multiply: ['$readTokens', 0.1] }, 1e6] } } },
]);
```
