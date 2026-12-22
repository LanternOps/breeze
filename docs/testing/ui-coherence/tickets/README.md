# Tickets

Marked in code at: not yet. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| `/tickets/[id]`<br>`pages/tickets/[id].astro` | `TicketsPage` | Record, inside the queue | todo | not run | – |
| `/tickets/import`<br>`pages/tickets/import.astro` | `TicketImportPage` | Editor | todo | not run | – |
| `/tickets`<br>`pages/tickets/index.astro` | `TicketsPage` | List | todo | not run | – |
| `/tickets/new`<br>`pages/tickets/new.astro` | `CreateTicketPage` | Editor | todo | not run | – |
| `/timesheet`<br>`pages/timesheet.astro` | `TimesheetPage` | List | todo | not run | – |

## Notes for the reviewer

- One component serves the queue and the open ticket. They keep two page files, because one is a list and the other a record inside it.

## Types

Read from each component at `345ef930c0`. They match the types the plan inferred.

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|

## Scenarios

From `docs/agents/ui-coherence.md` §4.

- S2, from a site, open its policies, networks, software, alerts and custom fields without using the sidebar: todo
