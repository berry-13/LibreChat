# Grok (xAI) prompt caching: plan

Companion to [PLAN.md](PLAN.md) rev 3. This is a planning document only. Code references are to `origin/dev` at `fa7ce10251` and `@librechat/agents` 4.2.26 (the version in the lockfile).

## TL;DR

- On lc-demo, `grok-4.20-0309-non-reasoning` shows 935 of 935 plain prompt rows. Those rows were written before M1 (#19919), when a row became structured only if it carried more than 0 cache reads. So a miss and a dropped field look the same, and M0 cannot tell them apart. The code suggests two causes: no routing key, and a usage-shape quirk in `@langchain/xai`. Both are listed below. One probe (G0) decides which one it is.
- xAI caches automatically, but entries live on individual servers. Hits depend on a routing key, sent as either `prompt_cache_key` or the `x-grok-conv-id` header. LibreChat sends neither to xAI. #19904 already synthesizes a stable, opaque, tenant-scoped key, but only for first-party OpenAI and Azure. The plan extends that gate to the canonical xAI host, with no parallel mechanism.
- LibreChat bills `grok-4.20-*` with the `grok-4` entry: $3 in and $15 out, with no cache-read rate. xAI charges $1.25 in, $0.20 cached and $2.50 out. Fix the rates before measuring savings, or a hit saves the user nothing.
- OpenRouter Grok (`~x-ai/grok-latest`) already hits: 147 of 148 rows were structured even under the old `> 0` gate. It needs no change.

## 1. How LibreChat calls xAI today

| Route | Client | Evidence |
|---|---|---|
| Custom endpoint named `xai` (any case) | `Providers.XAI` is mapped to `initializeCustom`, and the SDK builds `ChatXAI`, which extends `@langchain/xai`'s `ChatXAI` (Chat Completions) | `packages/api/src/endpoints/config/providers.ts:25-28,52,206-208`; agents `src/llm/providers.ts:44`, `src/llm/openai/index.ts:3842` |
| Custom endpoint with any other name pointing at `api.x.ai` | `Providers.OPENAI` and `ChatOpenAI` (Chat Completions) with that `baseURL` | `providers.ts:209-215`; the host is recognized only for branding (`endpoints/custom/providers.ts:12`) |
| OpenRouter `x-ai/*` | `Providers.OPENROUTER`, OpenAI client | `endpoints/openai/config.ts:124-127,363-364` |

Usage is requested on every route. `streamUsage` defaults to true (`agents/run.ts:2706,3191`), and `@langchain/openai` 1.5.5 then sends `stream_options.include_usage` (`dist/chat_models/completions.js:26`). It maps `prompt_tokens_details.cached_tokens` to `input_token_details.cache_read` on the final usage chunk (`:221-244`). M1 then turns any reported count, zero included, into a structured row (`agents/usage.ts:295-311`), and `xai` already counts as a cache-subset provider (`data-provider/src/schemas.ts:183-193`). So missing `stream_options` is not the cause.

**Why the rows are plain.** There are two candidates, and nothing in the M0 data separates them:

1. **Real misses.** LibreChat sends no routing key to xAI. #19904's key is gated on `firstPartyEndpoint`, which is true only for OpenAI and Azure (`endpoints/openai/llm.ts:1305-1313,1388-1399`). The custom initializer also never passes the lever through (`endpoints/custom/initialize.ts:306-411` has no `promptCache*`, unlike `openai/initialize.ts:205-207`). Per xAI, a request without a key may land on a server that does not hold the prefix.
2. **A usage-shape quirk on the `xai` route.** `@langchain/xai` 1.4.5 replaces the normalized `usage_metadata` on the `finish_reason` chunk with xAI's raw `usage` object (`dist/chat_models/completions.js:525-532`). `mergeUsageMetadata` (`@langchain/core` 1.2.8 `dist/messages/metadata.js:26-33`) reads only `input_tokens`, `output_tokens` and the detail objects, so after the merge the separate normalized chunk should still carry `cache_read`. That suggests the counts survive, but it is unverified. The 468 of 935 zero-completion rows (exactly half) point at something odd in how this route's usage is collected. G0 settles it.

Which route lc-demo uses for `grok-4.20-0309-non-reasoning` is not in M0, because Q5 did not group by endpoint. G0 reads it from the response messages.

## 2. What xAI and OpenRouter document

**xAI** (docs.x.ai now redirects to docs.grok.com):

- Caching is automatic, but entries are stored per server. `prompt_cache_key` "routes requests with the same key to the same server". The `x-grok-conv-id` header "functions identically", and if both are sent the body key wins. Both are accepted on Chat Completions and on Responses. [maximizing-cache-hits](https://docs.x.ai/developers/advanced-api-usage/prompt-caching/maximizing-cache-hits), [how-it-works](https://docs.x.ai/developers/advanced-api-usage/prompt-caching/how-it-works)
- The match is an exact prefix from the start of the messages. Only append to the history, and put static content first. Any edit, removal or reorder misses from that point on. A UUID or session id is the suggested key. No length limit or format is documented. [best-practices](https://docs.x.ai/developers/advanced-api-usage/prompt-caching/best-practices), [multi-turn](https://docs.x.ai/developers/advanced-api-usage/prompt-caching/multi-turn)
- There is no documented TTL: entries "can be evicted at any time". No minimum prefix is documented. Isolation per team or key is not stated. Caching works when streaming.
- Usage fields: `usage.prompt_tokens_details.cached_tokens` on Chat Completions, `usage.input_tokens_details.cached_tokens` on Responses. [usage-and-pricing](https://docs.x.ai/developers/advanced-api-usage/prompt-caching/usage-and-pricing)
- Pricing per 1M tokens for `grok-4.20-0309-(non-)reasoning`: $1.25 input, **$0.20 cached** (84% off), $2.50 output. At 200K prompt tokens or more, all three double, with cached tokens counted toward the threshold. `grok-4.7`: $2.00 input, $0.50 cached. There is no cache-write line. [pricing](https://docs.x.ai/developers/pricing)

**OpenRouter**:

- Grok caching is automatic, writes are free, and reads cost 0.25x input. It is reported in `prompt_tokens_details.cached_tokens`, and usage is always included in streams. [prompt-caching](https://openrouter.ai/docs/features/prompt-caching), [usage-accounting](https://openrouter.ai/docs/use-cases/usage-accounting)
- Sticky provider routing applies per account, model and conversation, and expires after 60 minutes idle. By default the conversation is a hash of the first system message plus the first user message. A `session_id` (or `x-session-id`), or failing that `prompt_cache_key`, starts stickiness before the first hit. It is off when `provider.order` is set. Nothing documents OpenRouter forwarding a conversation id to xAI. [prompt-caching](https://openrouter.ai/docs/features/prompt-caching)

## 3. Design

**Reuse #19904; do not add a header mechanism.** `buildPromptCacheKey` (`endpoints/openai/promptCache.ts:621-673`) already returns an opaque `librechat:<v>:<sha256>`. It is built from the agent's stable prefix, the hashed user (`promptCacheScope: user`, the default) and the tenant (`agents/run.ts:3205-3222`), and it is stamped per run (`run.ts:2241-2249`). `@langchain/openai` serializes it as the body field `prompt_cache_key` on Chat Completions (`dist/chat_models/completions.js:51`), and xAI accepts that body field on Chat Completions. A per-prefix key also routes every turn of one user's conversation with that agent to the same server, which is what the conversation id is for. It does better than a per-conversation id on a shared system prompt.

- **Gate.** Add `firstPartyXAI`: the resolved `baseURL` host is `api.x.ai` or a subdomain of it (`providerFromBaseURL(baseURL) === ProviderId.xai`, from `endpoints/custom/providers.ts:38-57`). It applies on both the `xai` route and the generic custom route. Only this lever is widened. `firstPartyEndpoint` keeps meaning OpenAI or Azure for retention, Responses and reasoning.
- **Config.** `endpoints.custom[].promptCacheKey` and `promptCacheScope` already parse on every custom endpoint (`data-provider/src/config.ts:1082-1088`, the base schema). The comment there says "ignored elsewhere", and it changes to name xAI. Pass both through `custom/initialize.ts` the way `openai/initialize.ts:205-207` does. This stays opt-in like #19904, and the default reproduces today's behavior. Recommend turning it on for the xAI endpoint on lc-demo.
- **Chat Completions, not Responses.** LibreChat builds `ChatXAI` for Chat Completions, and `@langchain/xai`'s `ChatXAIResponses` is unused. Moving to Responses buys nothing for caching here. It only matters for reasoning replay, which a non-reasoning model does not have.
- **Recording.** No new code if G0 shows the counts survive. M1 writes `readTokens`, 0 included. Otherwise G1 fixes the merge.
- **Summarization and titles.** These keep #19904's rules (`run.ts:1478-1485,1815-1863`).

## 4. Gain, risks, PRs

**Gain.** Grok is a small slice of lc-demo: 935 message calls in 30 days. With hit share `h` of prompt tokens, grok input cost falls by `0.84 x h`. Claude on lc-demo reads about 86% of prompt tokens from cache across all turn depths (M0 Q2), but that uses explicit breakpoints. xAI is best effort, so expect `h` between 0.5 and 0.8, which cuts input cost by 42% to 67%. The rates fix (G2) matters more to users than caching: today they pay 2.4x xAI's input price and 6x its output price. For dollars, G0 runs `sum(inputTokens) x $1.25/M` for the grok model over 30 days.

**Risks.**
- *Cross-user sharing.* xAI does not say whether its cache is isolated per team. The `user` scope hashes the user and tenant into the key, so users route apart, but nothing proves that their content is isolated. Keep `user` as the default, and document `shared` as one entry per tenant, the same as for OpenAI.
- *Leaking the key to other hosts.* The key is a body field sent only when the host is xAI's. Since it is a digest, a leak would expose no PII anyway. No `x-grok-conv-id` header is added, so nothing rides `defaultHeaders` to a proxy.
- *xAI-compatible proxies* such as LiteLLM or a gateway in front of xAI get no key, because the host check fails. That is deliberate, matching #19904's "gateway shares the request shape, not the caching contract".
- *Hot key under `shared`.* Every user of an agent would hit one xAI server, which risks eviction and throughput limits. This is one more reason to keep `user`.
- *Body key on Chat Completions.* xAI's own Chat Completions example uses the header. If G0 shows the body key is ignored there, G3 sets the header instead, under the same host gate.

**PRs.** Each is well under 1,500 lines.

| PR | Repo | Change | Size | Success criterion |
|---|---|---|---|---|
| G0 | none | One live probe through the `xai` route and the generic route, logging the raw final chunks and the collected `usage_metadata`, once with `prompt_cache_key` and once without. A lc-demo query on post-M1 grok rows: endpoint, structured share, `readTokens`, and the zero-completion rows. This can fold into M1b's xAI probe. | 0 | Says whether plain rows were misses or lost counts, and explains the 468 zero-completion rows. |
| G1 | agents | Only if G0 shows loss: override `_convertCompletionsDeltaToBaseMessageChunk` in the SDK's `ChatXAI` so the normalized `usage_metadata` (with `cache_read`) is kept. Includes a stream test. | ~60 | A replayed xAI stream yields `cache_read` equal to `cached_tokens`, 0 included. |
| G2 | LibreChat | `grok-4.20` token values (1.25 / 2.50), cache read 0.20 (write 1.25, unused), premium at 200K or more (2.50 / 5.00 / read 0.40), and a 1M context window (`data-schemas/src/methods/tx.ts:272-296,402+,535+`; `api/src/utils/tokens.ts:509`). | ~80 | A `grok-4.20-*` row bills at xAI's rates, and a hit bills reads at 0.20. |
| G3 | LibreChat | The xAI host gate and custom-endpoint pass-through for #19904's key, plus a schema comment and tests: the key is sent on `api.x.ai` under both routes, and absent for proxies, OpenRouter and the default config. | ~300 | On lc-demo with the flag on, the grok cache-read share of prompt tokens is at least 50% over 7 days on conversations of 2 or more turns, with the key absent on non-xAI hosts in the request log. |
| G4 | LibreChat | Optional, evidence-gated: send the key as OpenRouter `session_id`. Skip it unless OpenRouter grok's hit share drops. | ~60 | No regression, and turn-2 hits on OpenRouter grok go up. |

Order: G0, then G2 (independent), then G1 if needed, then G3. G4 only on evidence.
