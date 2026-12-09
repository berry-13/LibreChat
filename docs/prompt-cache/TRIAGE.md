# Prompt-cache plan: review triage

Two independent reviews of PLAN.md rev 1 (`9b57da7ab3`): **K** (Claude Fable 5.2, "kraken") and **G** (Gemini Neon). Each finding was checked against `origin/dev` `ac2dbbb465`, `@librechat/agents` v4.2.26, `@langchain/google-common` 2.2.0, PR #15959, and the live Anthropic pricing page (2026-12-09). "Where" points at PLAN.md rev 2.

Totals: 35 findings; 31 accepted, 3 accepted in part, 1 rejected (plus the rejected half of #8).

## Diagnosis and facts

| # | Src | Finding | Verdict | Evidence | Where |
|---|---|---|---|---|---|
| 1 | K, G | The paid TTL can be read from stored rows (rev 1 said it cannot) | Accepted | `tokenValue`, `inputTokens`, `writeTokens`, `readTokens` persisted (`schema/transaction.ts:51-56`); formula from `transaction.ts:241-258`. Only `rateDetail` and `write1hTokens` are dropped. | What changed; M0 Q1 |
| 2 | K | OpenRouter already receives `user` | Accepted | `custom/initialize.ts:306` sets `user: userId` in `requestedOptions`, which becomes `modelOptions` (`:387`, `:408`); `user` is known at `openai/llm.ts:47` and dropped only for `gpt-4o*search` (`:1346-1364`). A yaml `dropParams` could still remove it, hence the wire capture. | What changed; O3 |
| 3 | G | "custom/initialize.ts sends no `user`" | Rejected | Same lines as #2. G read `:387,408` without `:306`. | |
| 4 | K | OpenRouter `openai/*` already uses a user-anchored layout | Accepted | `AgentContext.ts:1530-1579` (`anchorsPromptCacheOnUser`). | Gains table, O3 |
| 5 | K | Pruning does not rewrite old results each call | Accepted | `prune.ts:1228-1237`: truncation is a pure function of (content, cap). | What changed; cause 6 |
| 6 | G | Summarization reuses the agent prefix, rev 1 had it backwards | Accepted | `summarization/node.ts:1006-1031` binds the agent's tools when self-summarizing; `summarizeWithCacheHit` at `:2473`. Separate prefixes only with a different provider. | What changed; O1b requirement |
| 7 | K | "Tail reused at most once" is wrong; the break-even must be token-weighted over remaining gaps | Accepted | Every message token stays in the prefix. Added the >60 min side too (a 1h rewrite also costs 0.75 more). | TTL break-even; M0 Q3 |
| 8 | G | Rev 1's 40% threshold contradicts its own 0.65 | Accepted in part | The contradiction is real, but G's replacement (65% under single reuse) inherits the "reused once" error from #7. Used K's token-weighted rule. | TTL break-even |
| 9 | K, G | The 31% decomposition omits turn depth and the cold prefix; 85-88% is one synthetic scenario | Accepted | Arithmetic checked (6k prefix, 0.8k turns, 6 turns gives about 20% writes). | Causes; gains table; M0 Q2 |
| 10 | K, G | Sonnet 5.5 cache reads billed at 2x | Accepted | Live pricing page: Sonnet 5.5 hits $0.10/MTok (0.05x). `tx.ts:416-417` bills 0.2. Other current Claude rates match. | B1; owner decision 1; M0 Q6 |
| 11 | G | Cost model assumes 0.1x reads for every Claude model | Accepted | Opus 5.5 0.05x, Fable 5.1/5.2 0.025x (`tx.ts:424-430`, pricing page). Rev 2 uses 0.05x for Sonnet 5.5. | Cost table |
| 12 | G | Cost covers prompt spend only | Accepted | Output is 5x input on Sonnet 5.5 (`tx.ts:227`). | Gains assumptions; Cost impact |
| 13 | G | No existing anthropic/bedrock `promptCache` yaml block | Accepted | `config.ts:3524-3532`, `:1096-1104`; only `endpoints.agents.promptCache` (`:2294`). A2 now extends that block. | What changed; A2 |
| 14 | G | Vertex line numbers wrong and premise doubtful | Accepted | `repairStreamUsageMetadata` is `vertexai/index.ts:61-71` and swaps whole objects. google-common 2.2.0 sets `cache_read` when the count is a number (`dist/utils/gemini.js:584`) and streams it (`dist/chat_models.js:197-200`). | What changed; M1b |
| 15 | G | Gemini omits `cachedContentTokenCount` on a miss, so `!= null` is not enough | Accepted | Consistent with `gemini.js:584` (number check) and `google/index.ts:238`. Not verified live; the M1b probe confirms. | M1b |
| 16 | G | Static writers to `additional_instructions` omitted: artifacts, memory guard, system summary | Accepted | `initialize.ts:2905-2911`, `:2666`; `AgentContext.ts:1203-1224` (`buildDynamicInstructionsString`). | Causes |
| 17 | K | `stableContext` is global, so C0 is not a canary | Accepted | `promptCache.ts:11-13`. | C0 |
| 18 | K | C0 moves the 31% only a little: memory, RAG, skills stay; day rollover adds a run-date line | Accepted | `run.ts:3035-3042`; `contextUpdates.ts:266-277` emits it only on a new day. | C0 |
| 19 | G | Rev 1 PR sizes for #17189 and #17147 slightly off | Accepted, minor | Not re-measured; sizes dropped from rev 2 since those PRs are not ours. | R1, R2 |

## Scope and order

| # | Src | Finding | Verdict | Evidence | Where |
|---|---|---|---|---|---|
| 20 | K, G | Cut S1: superseded by #17146, and regresses unchanged per-turn text | Accepted | Non-cache providers keep the tail in one system string (`AgentContext.ts:1793-1797`), byte-stable when unchanged; moving it into a relocating message breaks that. Also shifts memory and RAG to user role. | Removed; What changed |
| 21 | K, G | Zero-code M0 first | Accepted | | M0; appendix |
| 22 | K, G | Config-only 5m trial before A1/A2 | Accepted | `promptCacheTtl` on agents, presets and model specs (`schemas.ts:1459`, `parameterSettings.ts:477`, read at `anthropic/llm.ts:171`, OpenRouter at `openai/llm.ts:1223-1228`). Rev 2 uses concurrent arms, not a global switch (#17). | T0 |
| 23 | G | "Ship a simple 5m default early" | Accepted in part | Only if Q1 shows 2x writes, and as a trial with arms, because it can raise cost if gaps are long. | T0; owner decision 3 |
| 24 | K, G | Review #17149 first, then #17189; #17149 is also an OpenAI lever; mention #17720 | Accepted | | R1; gains table |
| 25 | K | Per-PR success criteria and rollback | Accepted | | PR table |
| 26 | K | Replace point targets with ranges and falsifiers | Accepted | | Gains table |

## Measurement (M1, M1b, M2)

| # | Src | Finding | Verdict | Evidence | Where |
|---|---|---|---|---|---|
| 27 | K | M1 needs a presence bit; the `Number(...) or 0` fallback already erased "reported 0" | Accepted | `usage.ts:241-242`. | M1 |
| 28 | G | `titleConvo` strips cache fields | Accepted | `client.js:6223-6243` keeps only input and output tokens. The fix goes into a TS helper so `/api` gains no behavior. | M1 |
| 29 | G | Structured spend skips zero-completion rows, plain spend writes them; Insights counts calls from them | Accepted | `transactions.ts:307` vs `:358`; `insights.ts:719`. Switching rows to structured would drop calls. | M1; M0 Q5 |
| 30 | G | OpenRouter Claude 1h writes billed locally at the 5m rate | Accepted in part | `getOneHourCacheWrites` (`usage.ts:101-116`) reads only Anthropic and Bedrock shapes; that OpenRouter reports no TTL split is G's claim, unverified, so M2 starts with one invoice check. | M2 |

## Providers, TTL and OpenAI

| # | Src | Finding | Verdict | Evidence | Where |
|---|---|---|---|---|---|
| 31 | G | Mixed TTL: 5m before 1h is a hard 400 on Anthropic and Bedrock; rev 1 precedence allows it | Accepted | Rev 1 precedence let a per-request `1h` override only the message TTL under a `5m` model rule. Ordering rule is external (Anthropic docs). | A1 clamp; A2 precedence; Risks |
| 32 | G | A2 misses OpenRouter, custom `provider: anthropic`, Vertex Claude; `conversationInstructions` TTL and breakpoint budget; OpenRouter Responses has one top-level `cache_control` | Accepted | `custom/initialize.ts:390`; `anthropic/initialize.ts:33-52`; `AgentContext.ts:1384-1411`; `openai/index.ts:2548-2555`. | A1, A2; gains table |
| 33 | K, G | Multi-tenant: shared caches per workspace (Anthropic) and per key (OpenAI); `shared` scope lacks `tenantId` | Accepted | Old #15959 head `0544a13ff7`, `promptCache.ts:784-785`: `scopeId = null` under `shared`, no tenant. | Risks; O1b |
| 34 | G | #15959 bugs: `conversation_instructions` missing from dispositions; key stripped on summarization | Accepted, retargeted | On `0544a13ff7`: dispositions at `promptCache.ts:663` lack it (dev adds it at `run.ts:3186`); `run-summarization.test.ts:1494,1507` expect `promptCacheKey: undefined`. The current head `2900f95df1` (+311) no longer contains this code, so these are O1b requirements, not rebase bugs. | O1a, O1b |
| 35 | K, G | O1a: Azure api-version gate; `24h` retention and GPT-5.6/6 writes are billed | Accepted | `tx.ts:446-454`; current #15959 already strips cache levers from author parameters. | O1a; gains table |

## Rejected, summary

- **#3**: OpenRouter does get `user` (see #2).
- **G's "65% threshold"** (part of #8): replaced by the token-weighted rule.
