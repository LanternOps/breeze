# Alerts

Marked in code at: not yet. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| `/alerts/[id]`<br>`pages/alerts/[id].astro` | `AlertDetailPage` | Record | todo | not run | – |
| `/alerts/correlations`<br>`pages/alerts/correlations.astro` | `CorrelatedAlertGroups` | List | todo | not run | – |
| `/alerts/delivery`<br>`pages/alerts/delivery.astro` | `DeliveryPage` | List | todo | not run | – |
| `/alerts`<br>`pages/alerts/index.astro` | `AlertsPage` | List | todo | not run | – |
| `/alerts/monitors/[id]`<br>`pages/alerts/monitors/[id].astro` | `MonitorEditor` | Editor | todo | not run | – |
| `/alerts/monitors`<br>`pages/alerts/monitors/index.astro` | `MonitorsListPage` | List | todo | not run | – |
| `/alerts/monitors/new`<br>`pages/alerts/monitors/new.astro` | `MonitorEditor` | Editor | same as `alerts-monitors-id.md` | not run | – |

## Notes for the reviewer

- Alert rules now live as monitors: the `/alerts/rules` routes only redirect.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/alerts/delivery`: List, not Editor. Reason: three lists on one page: channels, routing rules, escalation policies.

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|

## Scenarios

From `docs/agents/ui-coherence.md` §4.

- S2, from a site, open its policies, networks, software, alerts and custom fields without using the sidebar: todo
- S4, filter devices to "has application X at version Y, on Windows", run a script on the result, and save the filter as a group from that page: todo
