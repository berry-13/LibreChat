# Discord rebuild on dev

35 dependent PRs. Build from origin/dev (d85f14f9f at revision time), using integration tip 828880b09 for behavior. Discord installations and config from that experimental branch get a clean break. Preserve existing dev Slack installations and Discord social login.

Each link builds on its predecessor and ships its contract with focused tests. Unmounted adapters and storage methods are safe to land before their callers. Sizes estimate changed lines/files, including tests. Combine adjacent work only when it proves one outcome within 1,500 lines/40 files. Signed ingress and startup share a signed-ping test, socket and pool share takeover tests, and DM admission and delivery share revocation tests. Split a combined link at its storage or adapter boundary if its measured diff exceeds budget.

P = packages/data-provider/src, A = packages/api/src/channels, S = packages/data-schemas/src, G = packages/channel-gateway/src, U = client/src/components.

## Phase 1. Signed interactions and management

| Link | Paths | Lines/files | Merge condition and verification |
|---|---|---|---|
| 1. Provider contracts and Slack isolation | P/types, A, S/methods | 1,410/22 | Existing Slack routes accept Slack records and skip other providers. |
| 2. Provider-scoped identity and consent | P/types, S/methods, A | 1,250/15 | Existing Slack identity remains usable. Equal external IDs in different providers remain independent. |
| 3. Operator policy | P/config.ts | 550/5 | Absent config disables Discord. Native ingestion and private approvals each require a separate explicit opt-in. |
| 4. Application registry and reservation | S/models, S/methods | 1,400/13 | Concurrent claims elect one owner. Retry with the same token resumes publication. |
| 5. Guild installation and revocation | S/models, S/methods | 1,250/10 | A stale callback or cleanup cannot change a newer installation revision. |
| 6. Binding authority and destination | P/types, S/models, S/methods | 1,400/15 | Readers ignore unpublished records and reject stale grants after concurrent unbind. |
| 7. REST application verification | A/discord | 1,150/7 | Mock REST proves application identity and guild scope before any grant. |
| 8. OAuth, credential routes and telemetry | A/discord, api/server/routes, client/src/lib/rum | 1,350/14 | State is single use. RUM browser tests cover callback aliases and credential rotation. |
| 9. Management and discovery | A/discord, P endpoints/services | 1,400/17 | Authorized operators list and revoke grants, including disabled cleanup. |
| 10. Binding management | A/discord, P endpoints/services | 1,250/12 | Agent binding changes require live application and installation revisions. |
| 11. Durable interaction inbox | S/models, S/methods | 1,400/12 | Duplicate delivery and interrupted enqueue converge on one occurrence. |
| 12. Ordered effects and admission | S/methods, A/discord | 1,400/12 | Expired workers cannot publish or reorder an effect. |
| 13. Signed ingress and process entry | G/discord, G/main, A/discord | 1,450/16 | Signed ping and deferred acknowledgement work with native sockets disabled. |
| 14. Command registration | S/methods, A/discord | 1,300/12 | Retry after partial registration converges on one command version. |
| 15. Signed command execution and private replies | A/discord, G/discord | 1,400/14 | A signed consent or selection command executes once and replies privately via REST. |
| 16. Application settings | U/Channels, U/Nav/Settings | 1,350/16 | Rotate credentials and remove an install through Settings. |
| 17. First-run wizard | U/Channels/discord, e2e/specs/mock | 1,400/16 | Start empty, cancel, retry OAuth, discover server, reload and verify persisted completion. |
| 18. Builder binding and recovery | U/SidePanel/Agents, e2e/specs/mock | 1,300/14 | Keyboard activation of the #19204 recovery action opens the right settings and restores focus. |
| 19. Signed deployment and acceptance | docker-compose.discord*, e2e/discord, e2e/specs/mock | 1,450/15 | Compose renders and starts a signed-only process. Live install, OAuth, binding, slash command and private reply complete with sockets off. |

**Phase boundary.** Record live signed-only acceptance at link 19. Phase 1 requires neither a native socket nor native reviews. Phase 2 capabilities stay gated pending live acceptance at link 35.

## Phase 2. Native ingestion and private reviews

| Link | Paths | Lines/files | Merge condition and verification |
|---|---|---|---|
| 20. Shared worker and Slack adapter | G/shared, G/slack, G/worker | 1,350/12 | Existing Slack retries and cancels still work. |
| 21. Native REST delivery and rates | G/discord | 1,450/13 | Rate-limit retries respect budgets and suppress duplicate replies. |
| 22. Ownership and checkpoints | S/models, S/methods, A/discord | 1,350/12 | A stale session cannot overwrite a takeover checkpoint. |
| 23. Socket and pool | G/discord | 1,450/13 | Identify, resume and invalid sessions recover with only one active owner. |
| 24. Health and redacted metrics | G/discord, A/discord | 1,250/10 | Stale heartbeats expire and errors omit credentials. |
| 25. Mentions and cancellation | A/discord, G/discord | 1,350/13 | Live permission checks precede mention admission and cancel. |
| 26. Thread storage and routing | S/methods, A/discord, G/discord | 1,450/15 | Restart resolves the same thread and rechecks parent visibility. |
| 27. Explicit DM selection | S/models, S/methods, P/types | 1,400/12 | A user can revoke their own selection and erase its private state. |
| 28. DM admission and private delivery | A/discord, G/discord | 1,450/14 | Revocation between admission and delivery suppresses the private reply. |
| 29. Feedback ledger | S/methods, A | 1,400/15 | One eligible actor records one decision for the run. |
| 30. Feedback controls and receipts | A/discord, G/discord | 1,200/12 | Replay returns the existing result without duplicate feedback. |
| 31. Private native reviews | A/discord, G/discord, packages/api/src/agents/responses | 1,400/15 | Opted-in private decisions reject stale receipts and the wrong actor. Browser review still works. |
| 32. Bounded previews and full replies | A/discord, G/discord | 1,250/11 | Cancel and overflow preserve edit budgets and complete attachments. |
| 33. DM settings and private handoff | U/Channels, client/src/routes, e2e/specs/mock | 1,350/15 | Select, link and revoke on desktop and phone. |
| 34. Helm and operator guidance | helm/librechat, gateway docs | 850/12 | Render Slack-only, signed Discord and dual deployment. Compare config examples to shipped defaults. |
| 35. Native acceptance | e2e/discord, e2e/specs/mock | 1,400/12 | Live reconnect, mention, private DM and private approval pass with two differently privileged users. |

## Storage and release gates

CI runs the same Discord storage contract suite twice, once against MongoMemoryServer standalone and once against MongoMemoryReplSet. Use unique keys, conditional single-document writes and per-record publication tokens. Across records, publish only after prerequisites exist, match revisions on reads, and scope retries and cleanup to the initiating token. Exercise interrupted publication, replay, takeover, revocation and erasure on both topologies. Required multi-document transactions would break standalone deployments. Start the topology matrix with the first Discord storage change.

For each link run scoped ESLint, incremental workspace tsc and focused unit tests. Include browser tests for user-facing flows and RUM, attach screenshots under Screenshots / recordings, and run Lighthouse for applicable config, startup, auth or message-loading changes. Run real Discord checks in the dedicated test guild and record redacted evidence at the tested SHA.

## Porting decisions


* Current dev moved ToolApproval.tsx from client/src/components/Chat/Messages/Content to packages/chat/src/components/approval. Keep review presentation in the current shared package if a browser change is needed. Dev's response controller replaced formatAgentMessages with formatResponseMessages and now binds stored client results and remote execution context. Adapt the preview callback at the TS runtime boundary without replacing the controller.
* Dev's config.ts has new operator policy for endpoints.agents.events, remote integrations and model schema changes. Extend its existing agents.channels object with the optional Discord schema. Preserve current policy keys, defaults and Slack parsing. Reconcile resource locks, user erasure, package indexes, route keys and lockfile against dev. Port worker.ts changes onto dev's worker and run the existing Slack suite before introducing Discord effects.
* The historical api/server/routes/discord.js and services/{DiscordChannels,DiscordManagement,Channels}.js compose policy, dependencies and handlers. Keep registration and dependency injection in Express, move conditional behavior into A/discord, and keep Mongo operations in S/methods. Use current Settings registry, AgentPanel and RUM rules. Do not transplant global Button, Vite, AutoHeight or CI changes without a reproducing Discord requirement.
* Agents only. No added Assistants references appeared in the source diff search. Exclude legacy Assistants controllers, transports, endpoint choices and compatibility adapters from reconstruction. Preserve unrelated existing dev behavior.
* #19204 lands with link 18 and first-run wizard browser coverage with link 17. LibreChat-AI/docs#978 pairs with link 34 and merges after code lands.
