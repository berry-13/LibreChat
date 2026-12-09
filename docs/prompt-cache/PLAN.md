# Prompt-cache hit rate: plan

Base: `origin/dev` at `ac2dbbb465` (2026-12-09), `@librechat/agents` 4.2.26 (`packages/api/package.json:124`). SDK paths below are `agents@4.2.26 src/...`. Hit rate means cache_read / all prompt tokens over 30 days on chat.librechat.ai. Gains are estimates unless a measurement is cited.

## Findings that change the brief

1. **The default Anthropic TTL on dev is 1 hour, not 5 minutes.** The SDK default is `DEFAULT_PROMPT_CACHE_TTL = '1h'` (`agents@4.2.26 src/messages/cache.ts:34`). LibreChat sends a TTL only when one is configured (`packages/api/src/endpoints/anthropic/llm.ts:296-298`), and the parameter default is `undefined` (`packages/data-provider/src/schemas.ts:752`). One-hour writes are billed at 2x the input rate (`packages/data-schemas/src/methods/tx.ts:572`). So if production runs this SDK, its 31% write share is billed at 2x, not 1.25x. That cannot be checked from stored rows: `write1hTokens` is used in pricing (`packages/data-schemas/src/methods/transaction.ts:209`) but is not a field on the Transaction schema (`packages/data-schemas/src/schema/transaction.ts:54-56`), so it is never persisted.
2. **A "plain" row means no cache tokens were recorded, not that none were reported.** `recordCollectedUsage` writes a structured row only if `cacheCreation > 0 || cacheRead > 0` (`packages/api/src/agents/usage.ts:1336`, `:1363`, and the cost twin at `:351`). A cache read of 0 is collapsed into the same value as a missing one by `|| 0` (`usage.ts:242`). Grok and gpt-4o-mini rows are therefore "0 or unreported". Google also drops a 0 at the source (`agents@4.2.26 src/llm/google/index.ts:238`).
3. **Only Anthropic, OpenRouter and Bedrock get the per-turn text moved out of the system prompt.** For every other provider, `getPromptCacheProvider()` returns undefined (`agents@4.2.26 src/agents/AgentContext.ts:1647-1667`), so the move does not happen (`:1300-1302`). The per-turn text then sits in the system message, ahead of all history. That covers OpenAI, Azure, Google, Vertex, xAI, DeepSeek and every non-OpenRouter custom endpoint, and it is the main reason Gemini sits at 30-38%.
4. **`stableContext` is off in production**, because nothing is set in yaml and the default is false (`packages/data-provider/src/config.ts:2294`). With it off, an agent whose instructions use `{{current_date}}` or `{{current_datetime}}` moves its whole prompt into the per-turn part (`packages/api/src/agents/initialize.ts:2866-2884`). Web search also adds a turn-start timestamp every turn (`api/server/services/ToolService.js:1091`).

## Why Anthropic writes 31% of prompt tokens

The request order is tools, then system, then messages. Breakpoints are placed as follows:
- the last static tool (`agents@4.2.26 src/messages/anthropicToolCache.ts:192-264`);
- the stable system block and the conversation block (`AgentContext.ts:1749-1763`);
- the last assistant message of the history (`AgentContext.ts:1634-1645`);
- the tail (`cache.ts:531`).

The tools and the stable system block are byte-stable. The writes come from the per-turn part, `additional_instructions`, which is inserted as a separate message just before the latest user message (`AgentContext.ts:1608-1631`). These sources feed it:
- memory (`api/server/controllers/agents/client.js:2970-3010`);
- RAG context (`client.js:2838-2845`);
- the skills catalog (`packages/api/src/agents/skills.ts:824`);
- the web-search time;
- temporal agent instructions.

In turn N that part precedes user message N. In turn N+1 it moves to before user message N+1. User message N, the reply and its tool results therefore no longer follow the same bytes, so they are written a second time (inference from the layout).

The ranked causes:
1. The per-turn part moving each turn, roughly 2x the new tokens written per turn. Claude Code moves nothing and writes 1.4%.
2. Temporal instructions with `stableContext` off.
3. Pruning that rewrites old tool results in place (`agents@4.2.26 src/messages/prune.ts:1237`).
4. Subagents and summarization, each with its own prefix (`src/summarization/node.ts:2436-2457`).

Expiry between turns is unlikely on a 1-hour TTL.

The structural fix is to keep per-turn context in the history at the position where it was first sent. That is #17146 (below). Turning on `stableContext` covers only cause 2.

## Expected gain per provider

| Provider (today) | Main lever | Target hit rate | Basis |
|---|---|---|---|
| Claude native (Sonnet 5.5 68%, writes 31%) | `stableContext` on, #17146, #17189, mixed TTL | 85-88%, writes about 10% | #17102: Sonnet 5.5 with tools and thinking 78.6% to 88.1%, zero misses |
| Claude via OpenRouter (83%) | same series (OpenRouter is a cache provider already) | about 90% | same |
| Bedrock Claude | same, plus TTL; same tail move (`AgentContext.ts:1300`) | as native | Bedrock tested offline only (#17102) |
| GPT-6 luna (91-93%) | #15959 `prompt_cache_key` across conversations | 94-97% (Codex ceiling 99.3%) | key absent on dev; `user` only (`packages/api/src/endpoints/openai/initialize.ts:193`) |
| openai/gpt-5 (30%) | diagnose first (O3) | 70%+ if routing is the cause | inference, see O3 |
| Gemini 4 (30-38%) | per-turn text out of `systemInstruction` (S1), then #17146 | 60-75% | inference; implicit caching has no write fee, so this is pure saving |
| DeepSeek (65-90%) | S1 (custom endpoints get no move today) | 90%+ | #17102 comment: DeepSeek V4 Pro on the integration build, 98-99% at turn start |
| grok, gpt-4o-mini (not recorded) | M1, then judge | unknown | title and summary prompts are mostly under OpenAI's 1,024-token minimum, so 0 is expected (external) |

**Anthropic cost.** Prompt-side cost relative to uncached is 0.1 x reads + w x writes + uncached. Today: 0.068 + 0.31w + 0.01, which is 0.70 at w = 2 (1-hour) or 0.47 at w = 1.25. The target is 0.087 + 0.10 x 1.4 (mixed) + 0.03, about 0.26. That is 45-63% less Claude prompt spend, depending on which TTL production really pays today.

## 1-hour TTL: when it pays, and the recommended default

For each written token, 1-hour TTL costs 0.75x more than 5-minute. It saves 1.15x (a 1.25x rewrite instead of a 0.1x read) for every reuse that comes 5-60 minutes after the previous use. It pays off when such gaps occur at least 0.65 times per written token.
- The tools and system prefix are small and reused across every turn and every conversation of an agent, so they clear that bar.
- The newest turn's tail is reused at most once, on the next reply, and replies usually arrive within 5 minutes.

Recommended default: **mixed, 1 hour on the tools and system breakpoints, 5 minutes on the message breakpoints.** Anthropic accepts longer-TTL breakpoints ahead of shorter ones (external: Anthropic docs). Before choosing, measure the gap between consecutive user messages per conversation from `messages.createdAt`, bucketed as under 5 minutes, 5-60 minutes and over 60 minutes. If more than about 40% of replies fall in 5-60 minutes, keep 1 hour on the messages too.

The yaml shape extends the existing block rather than adding a new one:

```yaml
endpoints:
  anthropic:            # also bedrock, and agents via endpoint resolution
    promptCache:
      ttl: 5m           # message breakpoints
      prefixTtl: 1h     # tools and system breakpoints
      models: { "claude-haiku*": { ttl: 5m, prefixTtl: 5m } }
```

Precedence, highest first: a per-conversation, preset or agent `promptCacheTtl` (`packages/data-provider/src/schemas.ts:1459`), then a yaml model match, then yaml, then the SDK default. Bedrock already clamps the TTL to 5 minutes for non-Claude models (`agents@4.2.26 src/messages/cache.ts:118-126`).

## Stable-context PRs (#17102, by Shabonasar)

The `stableContext` setting has landed (#19353; `packages/api/src/agents/promptCache.ts:11`). The SDK half has also merged (agents#781, #780, #786, #783, #772). The open LibreChat PRs below all conflict with dev today.

| PR | What it fixes | Verdict |
|---|---|---|
| #17146, +4354, 53 files | per-turn context sampled at Send and stored as a delta on the user message; system prompt frozen per segment; fixes cause 1 above on every provider | **Build on it.** It is the core of the Anthropic and Gemini gain. Review it, and ask for a rebase plus a 3-way split (schema and ledger, anchor, Send wiring) and a cap on `contextAnchor` and `contextUpdates` size. Its controller edits in `api/` need checking against the `/api` wiring-only rule. |
| #17514, +24 net | passes the conversation block even when it is empty, so the summary stays in place after compaction | Fold it into #17146 as one commit. |
| #17189, own delta +1206 (+729 from #17149) | stores and replays signed thinking, so 5-10k tokens are not rewritten after each Claude tool turn | **Review first.** It is independent of #17146, needs no SDK release, and has the clearest measured gain. Land #17149 before it. |
| #17147, +2771 own | fixed tool set per segment, with a `call_tool` dispatcher | **Hold** until agents#614 merges. |
| #15959 (ours) | OpenAI `prompt_cache_key` | Orthogonal, but its key digest hashes `instructions` and tools, and #17146 changes those. Re-check the digest when #17146 lands. |

None of the series covers four things: per-turn text for non-cache providers (S1), TTL policy (A1), Gemini, or measurement (M1). That is what this plan adds.

## OpenAI

**What #15959 contains** (the owner's PR, being rebased elsewhere): +4692/-80, 26 files.
- A deterministic `prompt_cache_key`, hashed from the finished `AgentInputs` with every field either hashed or excluded for a stated reason.
- The key is scoped per user by default; `promptCacheScope: shared` is opt-in.
- `promptCacheRetention`, which sends `prompt_cache_retention`.
- A `knownOpenAIParams` fix.
- It is gated to first-party OpenAI and Azure, so gateways and custom endpoints are untouched.

At 4692 lines it is over the 1,500-line threshold, so it should be split (O1a, O1b below). The rebase must re-check `llm.ts:1245-1289` (`firstPartyEndpoint`, new on dev) and the Responses path:
- GPT-6 and gpt-5.6 default to the Responses API (`llm.ts:178,1256-1264`; `packages/data-provider/src/file-config.ts:254`).
- Everything else uses Chat Completions.
- Nobody sets `previous_response_id`, so history is replayed in full and caching relies on the prefix alone.

**What OpenAI needs beyond #15959:**
- **S1:** per-turn text out of the system message for OpenAI and Azure, because the key cannot help when the prefix changes in its first block.
- **Key on Responses:** confirm the key is emitted on the Responses serializer, not only on Chat Completions.
- **O3:** a gateway story.

**Why openai/gpt-5 sits at 30%** (inference, to be confirmed by O3). The slash id is the OpenRouter form. OpenRouter endpoints default to `promptCache: true` (`packages/api/src/endpoints/openai/config.ts:24`), so the per-turn text is already moved. But LibreChat sends no provider routing and no `user` or cache key to OpenRouter (no `order` or `user` in `packages/api/src/endpoints/custom/initialize.ts`). OpenRouter can spread one conversation across OpenAI and Azure upstreams, which do not share caches.

**O3 steps:**
1. Group the gpt-5 rows by endpoint.
2. If they are OpenRouter, send the user id as `user` (OpenRouter uses it for sticky routing; external) and test pinning the upstream provider.

## Gemini and Vertex

**Why implicit caching misses.** The system prompt is sent as `systemInstruction` (`agents@4.2.26 src/llm/google/index.ts:308-322`), and every per-turn source above is joined into it (`AgentContext.ts:1794-1797`). One changed byte there invalidates the whole prefix. Implicit caching also needs a minimum prefix (1,024 tokens on Flash, 2,048-4,096 on Pro in the 2.5 generation; external, so check the Gemini 4 values) and requests close together in time. S1 plus #17146 address the first cause; the other two are properties of the API.

**Explicit context caching** (`cachedContents`) is not worth it now:
- The SDK can forward `cachedContent` (`src/llm/google/transport.ts:63-74`), but nothing creates or refreshes caches.
- LibreChat blocks the parameter for Gemini 4 Neon and Hydrogen, which are implicit-only (`packages/api/src/endpoints/google/llm.ts:69,77-78`).
- It adds per-hour storage cost, a create and refresh lifecycle, invalidation on every tool or instruction change, and a rule that tools and the system instruction must live inside the cache.

Revisit it only for very large, fixed agent prompts after S1.

**Measurement gap.** Vertex goes through `@langchain/google-common`, and `repairStreamUsageMetadata` (`agents@4.2.26 src/llm/vertexai/index.ts:67-76`) may drop `input_token_details`. Not verified; M1b checks it.

## PR split

Each PR is under 1,500 lines and 40 files. The order is measurement first, so every later PR can be judged.

| # | Repo | Change | Size (est.) |
|---|---|---|---|
| M1 | LibreChat | Write a structured row whenever the provider reports cache fields, 0 included, by replacing the `> 0` gate at `usage.ts:351,1336,1363`. Persist `write1hTokens` and `write12hTokens` on the Transaction schema. Total cost is unchanged. | ~200 lines, 6 files |
| M1b | agents | Google emits `cache_read` when `cachedContentTokenCount != null` (`google/index.ts:238`). Confirm the xAI and Vertex usage mapping with one live probe each, and fix if needed. | ~60 lines |
| C0 | config only | Turn on `stableContext: true` on chat.librechat.ai for a canary week; compare hit rate and writes per provider. | 0 code |
| O1a | LibreChat | From #15959: `knownOpenAIParams` fix plus `promptCacheRetention`. | ~400 lines |
| O1b | LibreChat | From #15959: `prompt_cache_key` and scope, unit tests, Responses-path check. The e2e specs go in O1c if needed. | ~1,400 lines |
| S1 | agents, then a LibreChat bump | Move the per-turn text behind the history for OpenAI, Azure, Google, Vertex, xAI and custom endpoints when LibreChat asks for it. LibreChat asks only under `stableContext`, so default requests stay byte-identical. | ~300 lines SDK, ~50 LibreChat |
| A1 | agents | Separate TTLs for the tools and system breakpoints and for the message breakpoints. | ~250 lines |
| A2 | LibreChat | `promptCache.ttl`, `prefixTtl` and per-model overrides in yaml for anthropic and bedrock (`config.ts`, `anthropic/llm.ts:296`, the bedrock twin, `librechat.example.yaml`). | ~350 lines, ~8 files |
| O3 | LibreChat | Send `user` (and an optional upstream pin) on OpenRouter, if the diagnosis confirms routing is the cause. | ~150 lines |
| R | review only | #17149 then #17189; #17146 split with #17514 folded in; #17147 after agents#614. | not ours |

## Risks and cost impact

- **`stableContext` on:** the model sees the conversation's start date, and a date change arrives as an event (#16369). Long conversations read a stale "today" until that event. Trial it on a canary first.
- **S1 changes the message order** for providers that never had a moved tail. Possible model behaviour shift, hence the `stableContext` gate and the canary.
- **#17146 adds unbounded per-message fields** (the issue's own limitation). Ask for a cap before merging.
- **Mixed TTL needs the gap data.** If reply gaps are long, 5-minute message caches miss more often. The yaml lets the owner keep 1 hour everywhere.
- **`promptCacheScope: shared`** lets one user infer from a cache hit that another user sent a prompt. Keep the default `user`.
- **M1 changes row shape, not cost.** Read and write multipliers only apply to non-zero counts. Any dashboard that counts plain against structured rows will shift.
- **Cost impact:** Claude prompt spend falls 45-63% (see above). Gemini and DeepSeek savings are pure, because implicit caching charges no writes. On OpenAI, the extra hit rate is small on GPT-6, and the gateway outcome depends on O3.
