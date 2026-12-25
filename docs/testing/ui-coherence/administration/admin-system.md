# `/admin/system`: System

- Component: `components/admin/system/SystemPage.tsx`. Type: Overview.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a deployment with a failing job.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | not reviewed (OD-R2) | – |
| 2 | Everything named is a link | not reviewed (OD-R2) | – |
| 3 | An object carries its actions | not reviewed (OD-R2) | – |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | not reviewed (OD-R2) | – |
| 6 | One filter language | not reviewed (OD-R2) | – |
| 7 | A view before a page | not reviewed (OD-R2) | – |
| 8 | One action, one dialog | not reviewed (OD-R2) | – |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | not reviewed (OD-R2) | – |
| 11 | One home, reachable by search | not reviewed (OD-R2) | – |
| 12 | State lives in the URL | not reviewed (OD-R2) | – |
| 13 | One skeleton per page type | not reviewed (OD-R2) | – |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Connections | One card per connection, and the card with the background jobs: F1, F2, F4, F5, F6. |
| Deprecations | What will be removed, and the versions seen: F2, F6. |
| Health | Queues and jobs: F1, F2, F3, F6. |

## Findings

### F1. The same two background jobs have other names and other states on Connections and on Health, for example a late job is "Stale" on one and "Unknown" on the other.

- Rule: 4. Mark: Partial.
- Evidence: `locales/en/admin.json` `systemPage.connectionHealthJobs.state` and `systemPage.health.status`, drawn at `components/admin/system/ConnectionHealthJobsCard.tsx:136`, `:148` and `components/admin/system/HealthTab.tsx:148`; `apps/api/src/services/systemHealth/backgroundWork.ts:122-129`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: show the jobs on Health only, or use the same words. Filed: . Fixed: .

### F2. The errors of the three tabs have no Retry of their own; only Refresh at the top reads again (shared fault 3).

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/system/ConnectionsTab.tsx:311-318`; `components/admin/system/DeprecationsTab.tsx:129-132`; `components/admin/system/HealthTab.tsx:171-174`. Verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry. Filed: . Fixed: .

### F3. Health shows a missing permission as "Could not load background-work status."; the other two tabs say what is missing.

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/system/HealthTab.tsx:113-121`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `AccessDenied`, as shared fault 5 asks for all three. Filed: . Fixed: .

### F4. Refresh on Connections does not refresh the jobs card at the bottom of the same tab.

- Rule: 9. Mark: Partial.
- Evidence: `components/admin/system/ConnectionsTab.tsx:283-290`, `:383`; the card reads once (`components/admin/system/ConnectionHealthJobsCard.tsx:125-127`). Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: one Refresh for the whole tab. Filed: . Fixed: .

### F5. The tab says that Breeze does not contact the services, above two cards whose "Check now" does.

- Rule: 4. Mark: Partial.
- Evidence: `locales/en/admin.json` `systemPage.connections.enabledMeaning`, drawn at `components/admin/system/ConnectionsTab.tsx:281`; `:150-162`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: "except where a card has Check now". Filed: . Fixed: .

### F6. Names and reasons of the connections are English in every language, and dates have formats of their own (shared faults 2 and 6).

- Rule: 4. Mark: Partial.
- Evidence: `components/admin/system/ConnectionsTab.tsx:95`, `:103-107`; `components/admin/system/DeprecationsTab.tsx:265`; `components/admin/system/ConnectionHealthJobsCard.tsx:82-89`, `:157`; `components/admin/system/HealthTab.tsx:88-100`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: translation keys and the shared formatters. Filed: . Fixed: .
