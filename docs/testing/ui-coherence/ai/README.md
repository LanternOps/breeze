# AI and Wisp

Marked in code at: not yet. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| `/ai-agents/fix-memory`<br>`pages/ai-agents/fix-memory.astro` | `FixMemoryPage` | List | todo | not run | – |
| `/ai-agents/fleet-design`<br>`pages/ai-agents/fleet-design.astro` | `FleetDesignPage` | List | todo | not run | – |
| `/ai-agents/impact`<br>`pages/ai-agents/impact.astro` | `ImpactPage` | Overview | todo | not run | – |
| `/ai-agents/runs/[id]`<br>`pages/ai-agents/runs/[id].astro` | `RunDetailPage` | Record | todo | not run | – |
| `/ai-agents/runs`<br>`pages/ai-agents/runs/index.astro` | `RunsListPage` | List | todo | not run | – |
| `/ai-for-office`<br>`pages/ai-for-office.astro` | `AiForOfficePage` | List | todo | not run | – |
| `/ai-risk`<br>`pages/ai-risk.astro` | `AiRiskDashboard` | List | todo | not run | – |
| `/ai/chat`<br>`pages/ai/chat.astro` | `WorkspacePage` | None of the four | todo | not run | – |
| `/ai/wisp/thread/[threadId]`<br>`pages/ai/wisp/thread/[threadId].astro` | `WispThreadPage` | None of the four | todo | not run | – |
| `/approvals`<br>`pages/approvals.astro` | `ApprovalsInbox` | List | todo | not run | – |
| `/fleet`<br>`pages/fleet/index.astro` | `FleetOrchestrationPage` | Overview | todo | not run | – |
| `/operator`<br>`pages/operator/index.astro` | `OperatorWorkspace` | List | todo | not run | – |
| `/operator/tasks/[taskId]`<br>`pages/operator/tasks/[taskId].astro` | `OperatorTaskDetail` | Record | todo | not run | – |
| `/settings/ai-agents`<br>`pages/settings/ai-agents.astro` | `AiAgentsPage` | List | todo | not run | – |
| `/settings/ai-script-authoring`<br>`pages/settings/ai-script-authoring.astro` | `ScriptAuthoringPage` | Editor | todo | not run | – |
| `/settings/ai-usage`<br>`pages/settings/ai-usage.astro` | `AiUsagePage` | Overview | todo | not run | – |
| `/settings/ai`<br>`pages/settings/ai.astro` | `SettingsCatalog` | Overview | same as `../settings/settings.md` | not run | – |
| `/settings/tool-sources`<br>`pages/settings/tool-sources.astro` | `ToolSourcesPage` | List | todo | not run | – |
| `/settings/tool-sources/[id]`<br>`pages/settings/tool-sources/[id].astro` | `ToolSourceDetail` | Record | todo | not run | – |
| `/settings/wisp-memory`<br>`pages/settings/wisp-memory.astro` | `WispMemoryPage` | List | todo | not run | – |
| `/wisp`<br>`pages/wisp/index.astro` | `WispHomePage` | None of the four | todo | not run | – |

## Notes for the reviewer

- Read `docs/agents/wisp-experience.md` first.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/ai-agents/fleet-design`: List, not Overview. Reason: the designs generated so far, with a form that starts a new one.
- `/ai-for-office`: List, not Overview. Reason: opens on the organizations table.
- `/ai-risk`: List, not Overview. Reason: opens on the searchable list of tools by tier and has no tiles; other tabs are reports.
- `/fleet`: Overview, not List. Reason: counts, the findings feed and status bars.
- `/wisp`: None of the four, not Overview. Reason: the conversation is the page, beside a rail.

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|

## Scenarios

No scenario of `docs/agents/ui-coherence.md` §4 touches this area.
