# Patches and software

Marked in code at: not yet. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| `/patches`<br>`pages/patches/index.astro` | `PatchesPage` | List | todo | not run | – |
| `/software-inventory`<br>`pages/software-inventory/index.astro` | `SoftwarePage` | List | todo | not run | – |
| `/software-policies`<br>`pages/software-policies/index.astro` | `SoftwarePage` | List | same as `software-inventory.md` | not run | – |
| `/software`<br>`pages/software/index.astro` | `SoftwareCatalog` | List | todo | not run | – |

## Notes for the reviewer

- Give a page with tabs one line per tab where the marks differ.
- `SoftwarePage` serves two routes that open on different tabs, inventory and policies. Its one page file covers both tabs.

## Types

Read from each component at `345ef930c0`. They match the types the plan inferred.

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|

## Scenarios

From `docs/agents/ui-coherence.md` §4.

- S3, see ten devices with an unwanted application in Software Inventory, select them, and remove it or run a script, on that page: todo
- S12, build an all-in-one status view (patch compliance, pending reboots, backup status) from groups and counts, without asking for a new page: todo
