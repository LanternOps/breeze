# AI and Wisp

Marked in code at: `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/ai-agents/fix-memory`](ai-agents-fix-memory.md)<br>`pages/ai-agents/fix-memory.astro` | `FixMemoryPage` | List | done | not run | 5 |
| [`/ai-agents/fleet-design`](ai-agents-fleet-design.md)<br>`pages/ai-agents/fleet-design.astro` | `FleetDesignPage` | List | done | not run | 13 |
| [`/ai-agents/impact`](ai-agents-impact.md)<br>`pages/ai-agents/impact.astro` | `ImpactPage` | Overview | done | not run | 5 |
| [`/ai-agents/runs/[id]`](ai-agents-runs-id.md)<br>`pages/ai-agents/runs/[id].astro` | `RunDetailPage` | Record | done | not run | 7 |
| [`/ai-agents/runs`](ai-agents-runs.md)<br>`pages/ai-agents/runs/index.astro` | `RunsListPage` | List | done | not run | 9 |
| [`/ai-for-office`](ai-for-office.md)<br>`pages/ai-for-office.astro` | `AiForOfficePage` | List | done | not run | 9 |
| [`/ai-risk`](ai-risk.md)<br>`pages/ai-risk.astro` | `AiRiskDashboard` | List | done | not run | 7 |
| [`/ai/chat`](ai-chat.md)<br>`pages/ai/chat.astro` | `WorkspacePage` | None of the four | done | not run | 5 |
| [`/ai/wisp/thread/[threadId]`](ai-wisp-thread-threadId.md)<br>`pages/ai/wisp/thread/[threadId].astro` | `WispThreadPage` | None of the four | done | not run | 3 |
| [`/approvals`](approvals.md)<br>`pages/approvals.astro` | `ApprovalsInbox` | List | done | not run | 6 |
| [`/fleet`](fleet.md)<br>`pages/fleet/index.astro` | `FleetOrchestrationPage` | Overview | done | not run | 10 |
| [`/operator`](operator.md)<br>`pages/operator/index.astro` | `OperatorWorkspace` | List | done | not run | 4 |
| [`/operator/tasks/[taskId]`](operator-tasks-taskId.md)<br>`pages/operator/tasks/[taskId].astro` | `OperatorTaskDetail` | Record | done | not run | 4 |
| [`/settings/ai-agents`](settings-ai-agents.md)<br>`pages/settings/ai-agents.astro` | `AiAgentsPage` | List | done | not run | 3 |
| [`/settings/ai-script-authoring`](settings-ai-script-authoring.md)<br>`pages/settings/ai-script-authoring.astro` | `ScriptAuthoringPage` | Editor | done | not run | 4 |
| [`/settings/ai-usage`](settings-ai-usage.md)<br>`pages/settings/ai-usage.astro` | `AiUsagePage` | Overview | done | not run | 6 |
| `/settings/ai`<br>`pages/settings/ai.astro` | `SettingsCatalog` | Overview | same as `../settings/settings.md` | not run | – |
| [`/settings/tool-sources`](settings-tool-sources.md)<br>`pages/settings/tool-sources.astro` | `ToolSourcesPage` | List | done | not run | 2 |
| [`/settings/tool-sources/[id]`](settings-tool-sources-id.md)<br>`pages/settings/tool-sources/[id].astro` | `ToolSourceDetail` | Record | done | not run | 3 |
| [`/settings/wisp-memory`](settings-wisp-memory.md)<br>`pages/settings/wisp-memory.astro` | `WispMemoryPage` | List | done | not run | 6 |
| [`/wisp`](wisp.md)<br>`pages/wisp/index.astro` | `WispHomePage` | None of the four | done | not run | 3 |

## Notes for the reviewer

- Read `docs/agents/wisp-experience.md` first.
- The number of open findings does not count the shared faults below.
- The parts of a chat are marked on `/ai/chat`; the parts of a Wisp thread on `/ai/wisp/thread/[threadId]`.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/ai-agents/fleet-design`: List, not Overview. Reason: the designs generated so far, with a form that starts a new one.
- `/ai-for-office`: List, not Overview. Reason: opens on the organizations table.
- `/ai-risk`: List, not Overview. Reason: opens on the searchable list of tools by tier and has no tiles; other tabs are reports.
- `/fleet`: Overview, not List. Reason: counts, the findings feed and status bars.
- `/wisp`: None of the four, not Overview. Reason: the conversation is the page, beside a rail.

## Shared faults

Each is one fault on several pages. The page files name them in one line, with the place.

### SF1. No access reads the same as a server fault, and many load errors have no Retry.
- Rule: 15. Cost: B. Size: S. Belongs to: S1.
- Each page has one text for every failed read, except, on some, a missing record. A technician whose role lacks the right is told to try again. The line in each page file says where Retry is missing.
- Pages: [`/ai-agents/fix-memory`](ai-agents-fix-memory.md), [`/ai-agents/fleet-design`](ai-agents-fleet-design.md), [`/ai-agents/impact`](ai-agents-impact.md), [`/ai-agents/runs`](ai-agents-runs.md), [`/ai-agents/runs/[id]`](ai-agents-runs-id.md), [`/ai-for-office`](ai-for-office.md), [`/ai-risk`](ai-risk.md), [`/ai/chat`](ai-chat.md), [`/ai/wisp/thread/[threadId]`](ai-wisp-thread-threadId.md), [`/wisp`](wisp.md), [`/approvals`](approvals.md), [`/fleet`](fleet.md), [`/operator/tasks/[taskId]`](operator-tasks-taskId.md), [`/settings/ai-agents`](settings-ai-agents.md), [`/settings/ai-script-authoring`](settings-ai-script-authoring.md), [`/settings/ai-usage`](settings-ai-usage.md), [`/settings/tool-sources`](settings-tool-sources.md), [`/settings/tool-sources/[id]`](settings-tool-sources-id.md), [`/settings/wisp-memory`](settings-wisp-memory.md).
- Fix: the shared error state, which tells no access from a fault and carries Retry. Filed: . Fixed: .

### SF2. While it loads, a page or panel is one line of text, a bare spinner, or a table with no rows.
- Rule: 15. Cost: C. Size: S. Belongs to: S1.
- An empty table under its headings can be read as an answer.
- Pages: [`/ai-agents/fix-memory`](ai-agents-fix-memory.md), [`/ai-agents/fleet-design`](ai-agents-fleet-design.md), [`/ai-agents/impact`](ai-agents-impact.md), [`/ai-agents/runs`](ai-agents-runs.md), [`/ai-for-office`](ai-for-office.md), [`/ai/wisp/thread/[threadId]`](ai-wisp-thread-threadId.md), [`/fleet`](fleet.md), [`/operator`](operator.md), [`/operator/tasks/[taskId]`](operator-tasks-taskId.md), [`/settings/ai-agents`](settings-ai-agents.md), [`/settings/ai-script-authoring`](settings-ai-script-authoring.md), [`/settings/ai-usage`](settings-ai-usage.md), [`/settings/tool-sources`](settings-tool-sources.md), [`/settings/tool-sources/[id]`](settings-tool-sources-id.md).
- Fix: the shared loading state. Filed: . Fixed: .

### SF3. The organization is missing, is only the word "Organization", or is plain text instead of a link.
- Rule: 10. Cost: B. Size: M. Belongs to: this area.
- With all organizations in view the technician opens other pages to learn whose object it is. Most of the answers already carry the organization's id; the line in each page file says so where it was seen.
- Pages: [`/ai-agents/fix-memory`](ai-agents-fix-memory.md), [`/ai-agents/impact`](ai-agents-impact.md), [`/ai-agents/runs`](ai-agents-runs.md), [`/ai-agents/runs/[id]`](ai-agents-runs-id.md), [`/ai-for-office`](ai-for-office.md), [`/ai-risk`](ai-risk.md), [`/ai/chat`](ai-chat.md), [`/ai/wisp/thread/[threadId]`](ai-wisp-thread-threadId.md), [`/approvals`](approvals.md), [`/operator`](operator.md), [`/operator/tasks/[taskId]`](operator-tasks-taskId.md), [`/settings/ai-agents`](settings-ai-agents.md), [`/settings/tool-sources`](settings-tool-sources.md), [`/settings/tool-sources/[id]`](settings-tool-sources-id.md).
- Fix: send the organization's name where only the id is sent, and use `EntityLink` for it, or pass the name to `ScopeBadge`. Filed: . Fixed: .

### SF4. Device names are plain text, though the page has the device's id.
- Rule: 2. Cost: B. Size: S. Belongs to: this area.
- To look at the device the technician copies the name and searches for it. Some places show the hostname and not the display name.
- Pages: [`/ai-agents/impact`](ai-agents-impact.md), [`/ai-agents/runs/[id]`](ai-agents-runs-id.md), [`/ai/chat`](ai-chat.md), [`/approvals`](approvals.md), [`/fleet`](fleet.md), [`/operator/tasks/[taskId]`](operator-tasks-taskId.md).
- Fix: `EntityLink` or `DeviceCell`, as the sweep findings of a run already do. Filed: . Fixed: .

### SF5. Filters are controls made for one page, and some lists have none.
- Rule: 6. Cost: B. Size: M. Belongs to: F1a.
- A filter learned on one list does not work on the next, and columns the list shows cannot be filtered.
- Pages: [`/ai-agents/fix-memory`](ai-agents-fix-memory.md), [`/ai-for-office`](ai-for-office.md), [`/ai-risk`](ai-risk.md), [`/approvals`](approvals.md), [`/settings/ai-usage`](settings-ai-usage.md), [`/settings/tool-sources/[id]`](settings-tool-sources-id.md), [`/settings/wisp-memory`](settings-wisp-memory.md).
- Fix: the generic filter bar. Filed: . Fixed: .

### SF6. Filters, and on some pages the open row, are lost on reload and are not in a shared link.
- Rule: 12. Cost: B. Size: S. Belongs to: this area.
- The tab is kept in the address on most of these pages; what was chosen inside it is not.
- Pages: [`/ai-agents/fix-memory`](ai-agents-fix-memory.md), [`/ai-for-office`](ai-for-office.md), [`/ai-risk`](ai-risk.md), [`/approvals`](approvals.md), [`/fleet`](fleet.md), [`/settings/ai-usage`](settings-ai-usage.md).
- Fix: write them to the hash, as the tabs already are. Where the filter bar comes (F1a), it does this. Filed: . Fixed: .

### SF7. The page header or the tabs are written by hand instead of with the shared parts.
- Rule: 13. Cost: C. Size: S. Belongs to: this area.
- Title, description and buttons are laid out differently on each page, and the tabs differ in look and in keyboard use.
- Pages: [`/ai-agents/fix-memory`](ai-agents-fix-memory.md), [`/ai-agents/runs/[id]`](ai-agents-runs-id.md), [`/ai-for-office`](ai-for-office.md), [`/ai-risk`](ai-risk.md), [`/fleet`](fleet.md), [`/operator`](operator.md), [`/operator/tasks/[taskId]`](operator-tasks-taskId.md), [`/settings/ai-script-authoring`](settings-ai-script-authoring.md), [`/settings/ai-usage`](settings-ai-usage.md), [`/settings/tool-sources`](settings-tool-sources.md), [`/settings/tool-sources/[id]`](settings-tool-sources-id.md), [`/settings/wisp-memory`](settings-wisp-memory.md).
- Fix: `PageHeader` and the shared tab strip; on records the record shell (C1). Filed: . Fixed: .

### SF8. The page cannot be found in search.
- Rule: 11. Cost: B. Size: S. Belongs to: this area.
- Fix memory and Fleet design have no entry of their own in the sidebar or in the settings catalog, only an alias that marks another entry as current (`components/layout/Sidebar.tsx:643-650`). AI tasks has an entry, but search leaves out every entry with `requiresAiOperatorTasks` (`lib/paletteIndex.ts:142`), also when the feature is on.
- Pages: [`/ai-agents/fix-memory`](ai-agents-fix-memory.md), [`/ai-agents/fleet-design`](ai-agents-fleet-design.md), [`/operator`](operator.md).
- Fix: add the two pages to the index, and let search ask for the feature instead of leaving the entry out. Filed: . Fixed: .

### SF9. Fixed English words, names from the code, and dates or sizes in the page's own format are shown.
- Rule: 4. Cost: C. Size: S. Belongs to: this area.
- Tool names, operation keys and statuses are drawn as they are stored, in every language.
- Pages: [`/ai-agents/fix-memory`](ai-agents-fix-memory.md), [`/ai-agents/fleet-design`](ai-agents-fleet-design.md), [`/ai-agents/impact`](ai-agents-impact.md), [`/ai-agents/runs/[id]`](ai-agents-runs-id.md), [`/ai-for-office`](ai-for-office.md), [`/ai-risk`](ai-risk.md), [`/ai/chat`](ai-chat.md), [`/wisp`](wisp.md), [`/approvals`](approvals.md), [`/fleet`](fleet.md), [`/operator`](operator.md), [`/operator/tasks/[taskId]`](operator-tasks-taskId.md), [`/settings/ai-usage`](settings-ai-usage.md), [`/settings/tool-sources/[id]`](settings-tool-sources-id.md).
- Fix: translation keys, a readable name for each tool and operation, and the shared formatters. Filed: . Fixed: .

## Findings by order of work

Cost A and size S first, then A and M, then B and S, then the rest. The finding number is the one in the page file.

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | [`/ai-agents/fleet-design`](ai-agents-fleet-design.md) F1 | 15 | After another organization is chosen, the designs of the previous one stay in the table while the new ones load, and for good when that read fails. | A | S | |
| 2 | [`/ai-agents/fleet-design`](ai-agents-fleet-design.md) F2 | 15 | "What the designer is unsure about" leaves out the devices it could not reach and the roles it was not sure of; when only those exist, the section is blank. | A | S | |
| 3 | [`/ai-agents/fleet-design`](ai-agents-fleet-design.md) F3 | 15 | The page never says that a design was made from cut evidence. | A | S | |
| 4 | [`/ai-agents/runs`](ai-agents-runs.md) F1 | 15 | Under a status filter, and past the first 25 rows, a run that has moved on keeps its old status while the page says it is updating live. | A | S | |
| 5 | [`/ai-agents/runs`](ai-agents-runs.md) F2 | 13 | After new runs arrive, Load more leaves out some older ones. | A | S | |
| 6 | [`/ai-agents/runs/[id]`](ai-agents-runs-id.md) F1 | 15 | A failed run does not say why, though the server sends the reason. | A | S | |
| 7 | [`/ai-for-office`](ai-for-office.md) F1 | 15 | When the users cannot be read, the policy says that no users have signed in yet. | A | S | |
| 8 | [`/ai-for-office`](ai-for-office.md) F2 | 10 | The policy editor does not say which organization it changes. | A | S | |
| 9 | [`/ai-for-office`](ai-for-office.md) F3 | 9 | Going back with unsaved edits loses them without a warning. | A | S | |
| 10 | [`/ai-for-office`](ai-for-office.md) F4 | 9 | A limit out of range is saved as another value, and the message says it was saved. | A | S | |
| 11 | [`/ai-for-office`](ai-for-office.md) F5 | 10 | With an organization selected in the header, Sessions, Usage and the CSV file hold only that one, while the filter says "All organizations". | A | S | |
| 12 | [`/ai-risk`](ai-risk.md) F1 | 15 | With all organizations in view, the page says there were no tool executions, no approvals and no denied actions, whatever happened. | A | S | |
| 13 | [`/ai-risk`](ai-risk.md) F2 | 15 | The Approvals tab knows 18 tools by name; every other action that needs approval is missing, and the tab can say there were none. | A | S | |
| 14 | [`/ai-risk`](ai-risk.md) F4 | 15 | When the script proposals cannot be read, the tab says there are none in the period. | A | S | |
| 15 | [`/ai/chat`](ai-chat.md) F1 | 15 | After a reload, a tab whose conversation could not be read opens as a new, empty chat. | A | S | |
| 16 | [`/approvals`](approvals.md) F1 | 15 | A link to one waiting request can say "That approval is no longer pending." while it still waits. | A | S | |
| 17 | [`/fleet`](fleet.md) F1 | 15 | When a read fails, every figure except the alerts is drawn as 0. | A | S | |
| 18 | [`/fleet`](fleet.md) F2 | 15 | The figures for policies, automations, reports and deployments count the first page of each list, so they stop at 25 or 50. | A | S | |
| 19 | [`/fleet`](fleet.md) F3 | 10 | The deployment figure does not follow the organization chosen in the header. | A | S | |
| 20 | [`/settings/ai-agents`](settings-ai-agents.md) F1 | 9 | Cancel, or closing the drawer, loses changes to an agent, or a new agent, without a warning; only changes to a schedule are asked about. | A | S | |
| 21 | [`/settings/ai-script-authoring`](settings-ai-script-authoring.md) F2 | 15 | When the partner's limit cannot be read, the page says only a partner administrator can change it, also to one. | A | S | |
| 22 | [`/settings/ai-usage`](settings-ai-usage.md) F1 | 15 | When the usage cannot be read, the page shows a cost of zero, zero messages and zero tokens. | A | S | |
| 23 | [`/settings/ai-usage`](settings-ai-usage.md) F2 | 15 | With all organizations in view, the page says there are no AI sessions, under figures that count them. | A | S | |
| 24 | [`/settings/ai-usage`](settings-ai-usage.md) F3 | 15 | When the conversations cannot be read, the page says there are none; after the flagged filter is changed, it keeps the previous ones. | A | S | |
| 25 | [`/ai-agents/runs/[id]`](ai-agents-runs-id.md) F2 | 9 | To attach a file to a ticket the technician must type the ticket's internal id by hand. | A | M | |
| 26 | [`/ai-risk`](ai-risk.md) F3 | 15 | Approvals and denials are picked from the newest 200 executions and 100 events of all kinds, and the tabs do not say so. | A | M | |
| 27 | [`/approvals`](approvals.md) F2 | 13 | "Expiring soonest", the order the page starts with, sorts only the loaded rows; a request that expires first can be on a page not loaded yet. | A | M | |
| 28 | several, [SF1](#shared-faults) | 15 | No access reads the same as a server fault, and many load errors have no Retry. | B | S | |
| 29 | several, [SF4](#shared-faults) | 2 | Device names are plain text, though the page has the device's id. | B | S | |
| 30 | several, [SF6](#shared-faults) | 12 | Filters, and on some pages the open row, are lost on reload and are not in a shared link. | B | S | |
| 31 | several, [SF8](#shared-faults) | 11 | The page cannot be found in search. | B | S | |
| 32 | [`/ai-agents/fix-memory`](ai-agents-fix-memory.md) F1 | 15 | A failed "Load more" replaces the rows already loaded with an error, and Retry starts again at the first page. | B | S | |
| 33 | [`/ai-agents/fix-memory`](ai-agents-fix-memory.md) F2 | 15 | Reviewed steps stop at the newest 100 and the tab does not say so. | B | S | |
| 34 | [`/ai-agents/fleet-design`](ai-agents-fleet-design.md) F4 | 15 | The Applied column is "—" for every design except the open one, so applied designs look as if they were not. | B | S | |
| 35 | [`/ai-agents/fleet-design`](ai-agents-fleet-design.md) F5 | 9 | When a design run fails, "running" goes away and nothing is said. | B | S | |
| 36 | [`/ai-agents/fleet-design`](ai-agents-fleet-design.md) F6 | 9 | Roll back starts at once, without asking. | B | S | |
| 37 | [`/ai-agents/fleet-design`](ai-agents-fleet-design.md) F7 | 2 | A corrected role does not say for which device. | B | S | |
| 38 | [`/ai-agents/fleet-design`](ai-agents-fleet-design.md) F8 | 15 | When the sites cannot be read, nothing is said: on the first load the choice of site is missing, and after a change of organization it holds the sites of the previous one. | B | S | |
| 39 | [`/ai-agents/fleet-design`](ai-agents-fleet-design.md) F9 | 10 | The page has its own organization choice, and a link to one design does not carry the organization. | B | S | |
| 40 | [`/ai-agents/fleet-design`](ai-agents-fleet-design.md) F13 | 15 | While another design loads, the previous one stays on the page, and its buttons already act on the new one. | B | S | |
| 41 | [`/ai-agents/impact`](ai-agents-impact.md) F2 | 10 | In the helpdesk tables the same agent repeats once per organization, and the organization is not shown. | B | S | |
| 42 | [`/ai-agents/runs`](ai-agents-runs.md) F3 | 12 | The chosen status and agent are not written to the address, so they are lost on reload; a link can carry only the agent. | B | S | |
| 43 | [`/ai-agents/runs`](ai-agents-runs.md) F9 | 9 | When the list updates itself during Load more, the rows just asked for never appear, and nothing is said. | B | S | |
| 44 | [`/ai-agents/runs/[id]`](ai-agents-runs-id.md) F3 | 2 | The alert or ticket that started the run is named by kind only. | B | S | |
| 45 | [`/ai-agents/runs/[id]`](ai-agents-runs-id.md) F4 | 2 | "Open report" opens the list of reports, not the report this run wrote. | B | S | |
| 46 | [`/ai-for-office`](ai-for-office.md) F6 | 15 | When the organizations cannot be read, the filter offers only "All organizations", and a new template only all organizations. | B | S | |
| 47 | [`/ai-risk`](ai-risk.md) F5 | 15 | When the executions cannot be read, Analytics stays grey and the other tabs say nothing was found; after a change of period, the figures of the previous one stay. | B | S | |
| 48 | [`/ai/chat`](ai-chat.md) F2 | 15 | After a reload, a tab whose conversation was closed keeps its title but not its conversation, and nothing is said. | B | S | |
| 49 | [`/ai/chat`](ai-chat.md) F3 | 15 | Past conversations end at 20, both the list and the search, and the list does not say so. | B | S | |
| 50 | [`/ai/chat`](ai-chat.md) F4 | 2 | A past conversation says "Device" but not which one. | B | S | |
| 51 | [`/ai/chat`](ai-chat.md) F5 | 9 | The message that a ticket was made gives its number but no link. | B | S | |
| 52 | [`/ai/wisp/thread/[threadId]`](ai-wisp-thread-threadId.md) F1 | 15 | A thread whose delegation has ended shows none of what Wisp did or said; a paused one does. | B | S | |
| 53 | [`/ai/wisp/thread/[threadId]`](ai-wisp-thread-threadId.md) F2 | 15 | When the conversation cannot be opened, the posts and the history are hidden with it. | B | S | |
| 54 | [`/wisp`](wisp.md) F1 | 15 | "No specialists running" is said after looking only at the newest 50 activities. | B | S | |
| 55 | [`/wisp`](wisp.md) F2 | 10 | A concern does not say which organization it is about, though the panel holds all of them. | B | S | |
| 56 | [`/wisp`](wisp.md) F3 | 2 | The device or ticket a concern is about is not a link. | B | S | |
| 57 | [`/fleet`](fleet.md) F5 | 2 | The fixes already run for a finding are listed, but none can be opened to see what happened on each device. | B | S | |
| 58 | [`/fleet`](fleet.md) F6 | 6 | The organization filter offers only organizations met in the findings loaded so far. | B | S | |
| 59 | [`/fleet`](fleet.md) F9 | 12 | The progress of a fix is lost on reload. | B | S | |
| 60 | [`/operator`](operator.md) F1 | 2 | A row shows only state, goal and time, not the device or person, not the agent, and not what the task waits for. | B | S | |
| 61 | [`/operator`](operator.md) F3 | 15 | The list does not update by itself and has no Refresh, so a task that began to wait looks as if it still runs. | B | S | |
| 62 | [`/operator/tasks/[taskId]`](operator-tasks-taskId.md) F1 | 15 | The page does not update by itself and does not say how old it is, so "Running" can be long over. | B | S | |
| 63 | [`/operator/tasks/[taskId]`](operator-tasks-taskId.md) F2 | 9 | "Reveal" for a new account's password opens AI governance in general, not the account's entry. | B | S | |
| 64 | [`/operator/tasks/[taskId]`](operator-tasks-taskId.md) F4 | 2 | The agent and the ticket of a task are not links in the summary. | B | S | |
| 65 | [`/settings/ai-agents`](settings-ai-agents.md) F2 | 15 | A link to an agent that is disabled or gone opens the plain list and says nothing. | B | S | |
| 66 | [`/settings/ai-script-authoring`](settings-ai-script-authoring.md) F1 | 15 | When the organization's settings cannot be read, the page asks to select an organization, though one is selected. | B | S | |
| 67 | [`/settings/ai-script-authoring`](settings-ai-script-authoring.md) F3 | 10 | The card does not say which organization it changes. | B | S | |
| 68 | [`/settings/ai-script-authoring`](settings-ai-script-authoring.md) F4 | 9 | Leaving with unsaved edits loses them without a warning. | B | S | |
| 69 | [`/settings/ai-usage`](settings-ai-usage.md) F4 | 13 | The conversations stop at the newest 50, and the page neither says so nor offers more. | B | S | |
| 70 | [`/settings/ai-usage`](settings-ai-usage.md) F6 | 10 | The page does not name the organization the figures are for. | B | S | |
| 71 | [`/settings/tool-sources`](settings-tool-sources.md) F1 | 10 | "This organization only" does not say which one, and is offered with all organizations in view, where saving is then refused. | B | S | |
| 72 | [`/settings/tool-sources/[id]`](settings-tool-sources-id.md) F1 | 15 | While tools are discovered, one failed read replaces the whole page with an error until the next read. | B | S | |
| 73 | [`/settings/tool-sources/[id]`](settings-tool-sources-id.md) F2 | 9 | Discovery that takes longer than a minute ends without a word; the button comes back as if it had finished. | B | S | |
| 74 | [`/settings/wisp-memory`](settings-wisp-memory.md) F3 | 9 | Retract takes effect at once and cannot be undone here. | B | S | |
| 75 | [`/settings/wisp-memory`](settings-wisp-memory.md) F4 | 10 | The Organization tab ignores the organization in the header. | B | S | |
| 76 | [`/settings/wisp-memory`](settings-wisp-memory.md) F5 | 12 | The chosen organization or person is not in a shared link. | B | S | |
| 77 | several, [SF3](#shared-faults) | 10 | The organization is missing, is only the word "Organization", or is plain text instead of a link. | B | M | |
| 78 | several, [SF5](#shared-faults) | 6 | Filters are controls made for one page, and some lists have none. | B | M | |
| 79 | [`/ai-agents/fix-memory`](ai-agents-fix-memory.md) F3 | 2 | The name of a fix is plain text; to see the script or playbook behind it the technician searches for it. | B | M | |
| 80 | [`/ai-agents/fix-memory`](ai-agents-fix-memory.md) F4 | 13 | No column can be sorted, so the fixes that fail most cannot be brought to the top. | B | M | |
| 81 | [`/ai-agents/fleet-design`](ai-agents-fleet-design.md) F10 | 5 | The number of devices for a role cannot be opened. | B | M | |
| 82 | [`/ai-agents/impact`](ai-agents-impact.md) F1 | 5 | The figures at the top cannot be opened: alerts judged, noise, triaged, drafts and fixes lead nowhere. | B | M | |
| 83 | [`/ai-agents/runs`](ai-agents-runs.md) F4 | 6 | Runs cannot be filtered by organization, trigger, verdict, device or date. | B | M | |
| 84 | [`/ai-agents/runs/[id]`](ai-agents-runs-id.md) F5 | 3 | A failed run cannot be started again from its page. | B | M | |
| 85 | [`/ai-risk`](ai-risk.md) F6 | 2 | The conversation behind an action is eight characters of its id and cannot be opened. | B | M | |
| 86 | [`/fleet`](fleet.md) F4 | 13 | A figure does not open what it counts: a click sends a question to Breeze AI, and without the right to use AI it does nothing. | B | M | |
| 87 | [`/fleet`](fleet.md) F7 | 4 | The evidence of a finding is raw program text, cut at 4,000 characters. | B | M | |
| 88 | [`/fleet`](fleet.md) F8 | 5 | Findings cannot be selected, so ten of them are dismissed one drawer at a time. | B | M | |
| 89 | [`/operator`](operator.md) F2 | 6 | Tasks cannot be filtered or searched, not even for those that wait for a person. | B | M | |
| 90 | [`/settings/ai-usage`](settings-ai-usage.md) F5 | 2 | A conversation does not say whose it is and cannot be opened, not even when it is flagged. | B | M | |
| 91 | [`/settings/tool-sources/[id]`](settings-tool-sources-id.md) F3 | 5 | Tools cannot be selected: all reading tools are enabled at once, or each one by hand. | B | M | |
| 92 | [`/settings/wisp-memory`](settings-wisp-memory.md) F1 | 4 | What Wisp remembers is shown as raw program text, with the subject's internal key. | B | M | |
| 93 | [`/settings/wisp-memory`](settings-wisp-memory.md) F2 | 2 | The device or person a memory is about is not a link. | B | M | |
| 94 | [`/operator/tasks/[taskId]`](operator-tasks-taskId.md) F3 | 3 | A running task cannot be stopped or paused, though the page has words for both states. | B | L | |
| 95 | several, [SF2](#shared-faults) | 15 | While it loads, a page or panel is one line of text, a bare spinner, or a table with no rows. | C | S | |
| 96 | several, [SF7](#shared-faults) | 13 | The page header or the tabs are written by hand instead of with the shared parts. | C | S | |
| 97 | several, [SF9](#shared-faults) | 4 | Fixed English words, names from the code, and dates or sizes in the page's own format are shown. | C | S | |
| 98 | [`/ai-agents/fix-memory`](ai-agents-fix-memory.md) F5 | 4 | The dialog that retires reviewed steps asks "Retire this fix?". | C | S | |
| 99 | [`/ai-agents/fleet-design`](ai-agents-fleet-design.md) F11 | 12 | A design opens only by a click on its row, not by keyboard or in a new tab. | C | S | |
| 100 | [`/ai-agents/fleet-design`](ai-agents-fleet-design.md) F12 | 13 | The list ends at the newest 100 designs and does not say so. | C | S | |
| 101 | [`/ai-agents/impact`](ai-agents-impact.md) F3 | 15 | When the main report cannot be read, the measured, helpdesk and Wisp parts go away too, though each has its own read. | C | S | |
| 102 | [`/ai-agents/impact`](ai-agents-impact.md) F4 | 14 | The menu of the page is made by hand. | C | S | |
| 103 | [`/ai-agents/impact`](ai-agents-impact.md) F5 | 13 | The tiles are not the shared ones that open what they count. | C | S | |
| 104 | [`/ai-agents/runs`](ai-agents-runs.md) F5 | 15 | When a live update fails, the page goes on saying it is updating live. | C | S | |
| 105 | [`/ai-agents/runs`](ai-agents-runs.md) F6 | 15 | When the agents cannot be read, the filter offers only "All agents". | C | S | |
| 106 | [`/ai-agents/runs`](ai-agents-runs.md) F7 | 2 | The trigger does not say which alert or ticket started the run. | C | S | |
| 107 | [`/ai-agents/runs`](ai-agents-runs.md) F8 | 4 | "Duration" also counts the time the run waited in the queue. | C | S | |
| 108 | [`/ai-agents/runs/[id]`](ai-agents-runs-id.md) F6 | 2 | Changes that wait for approval open Action approvals in general, not the request. | C | S | |
| 109 | [`/ai-agents/runs/[id]`](ai-agents-runs-id.md) F7 | 15 | A suggested category is shown as "name not available". | C | S | |
| 110 | [`/ai-for-office`](ai-for-office.md) F7 | 6 | The day filter of the sessions uses UTC days, while the times in the table are local. | C | S | |
| 111 | [`/ai-for-office`](ai-for-office.md) F8 | 2 | A session opens only by a click on its row, not by keyboard or in a new tab. | C | S | |
| 112 | [`/ai-for-office`](ai-for-office.md) F9 | 4 | "Active" on an organization means only that consent was given; it is shown also where AI is off. | C | S | |
| 113 | [`/ai-risk`](ai-risk.md) F7 | 4 | Failed and still running actions wear the badge of a waiting one. | C | S | |
| 114 | [`/ai/wisp/thread/[threadId]`](ai-wisp-thread-threadId.md) F3 | 15 | When the live activity cannot be read, Wisp looks idle. | C | S | |
| 115 | [`/approvals`](approvals.md) F3 | 15 | Search, the organization filter and its number look only at the loaded rows, and the text for no matches does not say so. | C | S | |
| 116 | [`/approvals`](approvals.md) F4 | 10 | The list does not follow the organization in the header, and does not say so. | C | S | |
| 117 | [`/approvals`](approvals.md) F5 | 15 | When a refresh in the background fails, the old rows stay and nothing says how old they are. | C | S | |
| 118 | [`/approvals`](approvals.md) F6 | 15 | Recent holds the newest 20 without saying so, and what was approved is not linked. | C | S | |
| 119 | [`/fleet`](fleet.md) F10 | 14 | The progress of a fix is an overlay made by hand. | C | S | |
| 120 | [`/operator`](operator.md) F4 | 9 | A recipe that starts from a device or an alert says so, but does not lead there. | C | S | |
| 121 | [`/settings/ai-agents`](settings-ai-agents.md) F3 | 9 | "Run now" says the run is queued but does not lead to it. | C | S | |
| 122 | [`/settings/tool-sources`](settings-tool-sources.md) F2 | 3 | A row has no actions; to rediscover, edit or delete, the source is opened first. | C | S | |
| 123 | [`/settings/wisp-memory`](settings-wisp-memory.md) F6 | 15 | The list stops at 500 memories and does not say so. | C | S | |

## Scenarios

No scenario of `docs/agents/ui-coherence.md` §4 touches this area.
