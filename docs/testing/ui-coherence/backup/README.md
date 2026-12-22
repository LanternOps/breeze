# Backup

Marked in code at: not yet. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| `/backup`<br>`pages/backup/index.astro` | `BackupDashboard` | Overview | todo | not run | – |
| `/c2c`<br>`pages/c2c/index.astro` | `C2CDashboard` | List | todo | not run | – |
| `/dr`<br>`pages/dr/index.astro` | `DRDashboard` | List | todo | not run | – |

## Notes for the reviewer

- Three hubs with several tabs each. Write one line per tab.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/c2c`: List, not Overview. Reason: opens on the connections table and has no tiles.
- `/dr`: List, not Overview. Reason: opens on the recovery plans table and has no tiles.

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|

## Scenarios

From `docs/agents/ui-coherence.md` §4.

- S12, build an all-in-one status view (patch compliance, pending reboots, backup status) from groups and counts, without asking for a new page: todo
