# Dashboard and reports

Marked in code at: not yet. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| `/analytics`<br>`pages/analytics/index.astro` | `AnalyticsPage` | Overview | todo | not run | – |
| `/audit`<br>`pages/audit/index.astro` | `AuditLogViewer` | List | todo | not run | – |
| `/devices/posture`<br>`pages/devices/posture.astro` | `FleetPostureReport` | Overview | todo | not run | – |
| `/devices/time`<br>`pages/devices/time.astro` | `FleetTimeSyncReport` | List | todo | not run | – |
| `/`<br>`pages/index.astro` | `DashboardPage` | Overview | todo | not run | – |
| `/logs`<br>`pages/logs/index.astro` | `LogSearch` | List | todo | not run | – |
| `/partner`<br>`pages/partner/index.astro` | `PartnerDashboard` | Overview | todo | not run | – |
| `/reports/[id]/edit`<br>`pages/reports/[id]/edit.astro` | `ReportEditPage` | Editor | todo | not run | – |
| `/reports/adhoc`<br>`pages/reports/adhoc.astro` | `ReportBuilderPage` | Editor | todo | not run | – |
| `/reports/builder`<br>`pages/reports/builder.astro` | `ReportBuilder` | Editor | todo | not run | – |
| `/reports`<br>`pages/reports/index.astro` | `ReportsPage` | List | todo | not run | – |
| `/reports/new`<br>`pages/reports/new.astro` | `ReportBuilder` | Editor | same as `reports-builder.md` | not run | – |
| `/reports/series/[id]`<br>`pages/reports/series/[id].astro` | `SeriesEditPage` | Editor | todo | not run | – |
| `/reports/templates`<br>`pages/reports/templates.astro` | `ReportTemplates` | List | todo | not run | – |

## Notes for the reviewer

- On an overview, rule 13 asks that each tile opens the list it counts.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/devices/time`: List, not Overview. Reason: device rows with filters and pages; a second view groups them by domain.

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|

## Scenarios

From `docs/agents/ui-coherence.md` §4.

- S6, pin that group to the dashboard as a count that opens the list: todo
- S12, build an all-in-one status view (patch compliance, pending reboots, backup status) from groups and counts, without asking for a new page: todo
