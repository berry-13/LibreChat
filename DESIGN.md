# Automations redesign (phase 1: design only)

Base: `origin/dev` at `41df29596`. Backend, routes, data shapes and query keys stay as they are. Screens below are a throwaway prototype built from the real `@librechat/client` primitives and the real data hooks, fed fixture data by route interception; `current-*` are today's page with the same data.

## What is wrong today

| Problem | Where | Screen |
| --- | --- | --- |
| No side panel. The rail item only navigates away (`navigates: true`, no `Component`), so the panel keeps showing chat history while every sibling (Agents, Skills, MCP, Prompts) has a panel. | `client/src/hooks/Nav/useSideNavLinks.ts:180` | `current-list-light` |
| Two editors for one concept: a schedule opens a full page with its own hand-built bar, an event opens a pick-agent dialog then an 863-line modal. | `Automations/Schedule.tsx:25`, `Automations/Create.tsx:191-221`, `SidePanel/Agents/Events/EventDialog.tsx` | `current-schedule-edit`, `current-create-menu` |
| Header repeats itself: h1 "Automations" beside a tab "Automations", plus a paragraph explaining the page. | `Automations/Page.tsx:544-569` | `current-list-light` |
| Three dropdown filters and a search for a list that is usually under ten items; on a phone they stack beside the label. | `Page.tsx:250-295` | `current-list-mobile` |
| Card inside card, grouped by agent, while each row repeats the agent name. | `Page.tsx:336-375`, `SidePanel/Schedules/ScheduleCard.tsx` | `current-list-light` |
| Pipeline chips repeat the same boilerplate on every row (Instructions, A new chat each run, Runs the agent) and truncate the only chip that varies (the cadence). | `SidePanel/Agents/Events/Pipeline.tsx`, `ScheduleCard.tsx` | `current-list-light` |
| A subscription has no name, so two triggers on the same event read the same. | `Page.tsx:213` (`titleOf`) | |
| The create button is a hand-styled `Ariakit.MenuButton` with its own classes instead of `Button`. | `Create.tsx:161` | |
| Per-user automations share tabs with tenant setup (connections, webhook sources, dead letters), unlike Slack, whose setup lives in Settings. | `Page.tsx:458`, `Page.tsx:598`, `Events/Connections.tsx`, `Nav/Settings/registry.tsx:57` | |

## New information architecture

1. **Rail opens an Automations side panel**, exactly like Skills and MCP: `PanelHeader` (title, `+` create menu, search), grouped list (Needs attention, Schedules, Event triggers), `PanelFooter` with Activity and Connections. Workspace presentation gets `/workspace/automations` as a `TileGrid`, like Skills. (`proto-01`, `proto-12`)
2. **Create**: `+` opens a `DropdownPopup` (Schedule, GitHub, Linear, Webhook). A provider with no connection reads "Connect" and opens Settings > Connections, coming back through the return path from #19413. Picking a trigger swaps the panel to the editor with that trigger preset; the agent is a field, not a separate dialog. Agent Builder's Automations "Add" opens the same editor with the agent preset. (`proto-02`, `proto-03`, `proto-04`)
3. **Edit in the panel**, as Agent Builder edits an agent: `BackButton`, title, "Open in full page". Sections: Name, Trigger (schedule: cadence `Radio`, `TimePicker`, time zone `ControlCombobox`, plain summary; event: connection with status badge, event `ControlCombobox`, Conditions disclosure), Agent, Instructions, Results go to (project), Active `Switch` with the next run in words, Recent runs. Sticky footer: Delete (`AlertDialog`), Run now, Save/Create (`submit`). (`proto-05`, `proto-06`, `proto-13`)
4. **Full page** for the same form: the shared `data-page` layout (`Workspace/Page`: `Back`, `Section`, `Rows`, `SaveButton`/`SaveBar`, `More`, `Status`), reached from the expand button, deep links and workspace mode. One form component, two presentations, as Agent Builder does today.
5. **`/automations` becomes Activity**: every run, newest first, in `VirtualizedDataTable` (row header, status in words, Open chat), filter by result and by automation (`?automation=`), cursor paging from the existing run and activity queries. Managers get an "Everyone" scope instead of the separate All activity tab. (`proto-08`, `proto-14`, `proto-10`)
6. **Connections move to Settings**, next to Slack Workspaces, reusing `Events/Connections`, `Sources` and `Letters` unchanged.
7. **Mobile**: the panel lives in the mobile sidebar switcher; the editor keeps Save, Run now and Delete in thumb reach; the table drops desktop-only columns. (`proto-16`, `proto-17`, `proto-18`)
8. **Old links keep working**: `?schedule=`, `?subscription=`, `?tab=activity|connections` and `/events` redirect to the new params.

## Reuse per part (nothing new in `@librechat/client`)

| Part | Reused |
| --- | --- |
| Panel shell | `PanelHeader`, `PanelContent` (skeleton/empty), `PanelFooter`, `NoMatches`, `FilterInput`, `EmptyState`, `Skeleton` |
| Row | `Button` (`row-content` for the row itself, `row-action-reveal` for More in a fixed slot, so hover never shifts layout), `TooltipAnchor`, `ProviderIcon`, `describeCadence`, `eventLabels`, `status-*` tokens |
| Create | `DropdownPopup` + `Ariakit.MenuButton` rendering `Button` (Share/Export contract) |
| Editor | `BackButton`, `Input`, `Textarea`, `Label` (`section` variant for the field headings), `Radio`, `TimePicker`, `ControlCombobox`, `Switch`, `Alert`; schedule fields from `SidePanel/Schedules/{form,Fields,Timing}`; event rules from `Events/Conditions`; `Leave` + `useUnloadGuard` for unsaved edits |
| Full page | `Workspace/Page/*`, `page.css` |
| Activity | `VirtualizedDataTable`, `Dropdown`, `EmptyState`, `OpenSidebar` |
| Connections | `Events/Connections`, `Sources`, `Letters`, Settings registry |

The prototype restyled `Button` and `Label` with utilities; the repo's `shadcn/no-restyle` lint rejects that, so phase 2 uses the variants named above and adds none. New code is feature-local: the panel, the row, the editor form and the Activity columns. No new primitive or token is needed.

## Accessibility

Panel is a labelled region (`PanelHeader` `titleId`), the list a `ul`, each row a real button named by the automation with cadence, agent and state in its description; state is always a word, the dot is decoration. More is always in the DOM, visible on focus and on touch, named with the item. Create menu has focus loop and returns focus to `+`; opening the editor focuses its first field and Back returns focus to the row it came from (`EditorOpener` pattern). Fields use `Label htmlFor`, errors on the label line with `aria-invalid`/`aria-describedby`; save state is a `sr-only` `Status` live region; search count and toggle results go through `useLiveAnnouncer`. Delete uses `AlertDialog`. Icon buttons use `TooltipAnchor`, never `title`. No new motion; existing transitions honour reduced motion. Verified in phase 2 with the axe `a11y.spec.ts` lane on the panel, editor and Activity, plus a keyboard-only walkthrough in light and dark.

## State

Reads are unchanged: `schedules`, `scheduleRuns`, `agentEventSubscriptions` (the `null` key and per agent), `agentEventConnections`, `agentEventActivity`, setup access, agents list. Writes reuse the existing schedule and subscription mutations. The on/off switch stays non-optimistic (the server can refuse it for consent, limits or suspension): pending switch with `aria-busy`, error in an `Alert`. Every subscription write must invalidate both the `null` key the panel reads and the per-agent key Agent Builder reads; phase 2 adds a test for that fan-out. `useRunSync` keeps one owner per surface. A background refetch never resets a dirty form (the schedule page's `rebase` behaviour carries over). Loading, empty, no-match and error are explicit in every surface (`proto-11`, `proto-09`, `proto-19`).

## Size and split

About 2,300 lines of new feature code, 1,500 of tests, 1,800 deleted (old `Page`, `Create`, `Schedule`, pipeline cards, the event modal on this surface): roughly 5,500 changed lines across 55 files, so a stack of four, each link shippable on its own:

1. Side panel and list (panel, row, create menu, workspace tiles), opening today's editors.
2. One editor for schedules in panel and full page, plus Activity on `/automations` and link redirects.
3. Event subscriptions in the same editor; the modal leaves this surface and Agent Builder.
4. Connections into Settings, retire the old page, tabs and pipeline cards.

## Open questions for the owner

1. Subscriptions have no name. Derive the title from event and source (proposal), or add an optional `name` field (a backend change)?
2. Edit in the side panel, Agent Builder style (proposal), or in the editor dialog beside the sidebar that Skills and Prompts use?
3. Connections in Settings next to Slack (proposal), or kept as a page reachable from the panel footer?
4. On/off only inside the editor and the row menu (proposal, no accidental flips), or keep an inline switch on each row?
5. Agent Builder's Automations section: keep inline cards, or a count plus "Manage" that opens the panel filtered to that agent?
6. Managers' tenant-wide activity: an "Everyone" scope on Activity (proposal), or the admin panel?

## Screens

Prototype: `proto-01` list, `02` create menu, `03` new schedule, `04` new GitHub trigger, `05` edit schedule, `06` edit event, `07` row hover (no shift), `08` Activity, `09` empty panel, `10` empty Activity, `11` loading, `12` list dark, `13` edit dark, `14` Activity dark, `15` create menu dark, `16` mobile panel, `17` mobile edit, `18` mobile Activity, `19` error. Current: `current-list-light`, `-dark`, `-mobile`, `current-create-menu`, `current-schedule-edit`, `current-activity`, `current-empty`. References: `ref-agent-panel`, `ref-skills-panel`, `ref-skill-new`.
