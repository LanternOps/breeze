# Scripts and automations

Marked in code at: not yet. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| `/ai-script-proposals/[proposalId]`<br>`pages/ai-script-proposals/[proposalId].astro` | `ScriptProposalDetail` | Record | todo | not run | – |
| `/flows/[id]`<br>`pages/flows/[id].astro` | `FlowDetailPage` | Record | todo | not run | – |
| `/flows/[id]/edit`<br>`pages/flows/[id]/edit.astro` | `FlowEditorPage` | Editor | todo | not run | – |
| `/flows`<br>`pages/flows/index.astro` | `FlowsPage` | List | todo | not run | – |
| `/flows/new`<br>`pages/flows/new.astro` | `FlowEditorPage` | Editor | same as `flows-id-edit.md` | not run | – |
| `/flows/runs/[runId]`<br>`pages/flows/runs/[runId].astro` | `FlowRunPage` | Record | todo | not run | – |
| `/jobs/[id]`<br>`pages/jobs/[id].astro` | `AutomationEditPage` | Editor | todo | not run | – |
| `/jobs`<br>`pages/jobs/index.astro` | `AutomationsPage` | List | todo | not run | – |
| `/jobs/new`<br>`pages/jobs/new.astro` | `AutomationEditPage` | Editor | same as `jobs-id.md` | not run | – |
| `/scripts/[id]`<br>`pages/scripts/[id].astro` | `ScriptEditPage` | Editor | todo | not run | – |
| `/scripts/[id]/executions`<br>`pages/scripts/[id]/executions.astro` | `ScriptExecutionsPage` | List | todo | not run | – |
| `/scripts`<br>`pages/scripts/index.astro` | `ScriptsPage` | List | todo | not run | – |
| `/scripts/new`<br>`pages/scripts/new.astro` | `ScriptEditPage` | Editor | same as `scripts-id.md` | not run | – |

## Notes for the reviewer

- Jobs are being retired into Flows (#12433). Record Jobs findings only at cost A.

## Types

Read from each component at `345ef930c0`. They match the types the plan inferred.

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|

## Scenarios

From `docs/agents/ui-coherence.md` §4.

- S3, see ten devices with an unwanted application in Software Inventory, select them, and remove it or run a script, on that page: todo
- S7, queue a script for an offline device from the device's own page and see it waiting: todo
- S8, schedule the same script weekly from the dialog that runs it now: todo
- S10, find custom fields by typing "UDF", and Automations by typing "jobs": todo
