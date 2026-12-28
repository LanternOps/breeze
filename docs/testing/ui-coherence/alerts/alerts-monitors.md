# `/alerts/monitors`: Monitors

- Component: `components/monitoring/MonitorsListPage.tsx`. Type: List.
- Marked in code at `059e574d53`, 2026-12-22. In the app: not run.
- Not looked at: `ObjectList` internals (shared part); a conversion with real legacy rows; phone width. Roles: read in code only.

Tabs: **All monitors** and **Needs conversion**. Both are Partial in rules 13 and 15. On All monitors the table itself is `ObjectList` and has all its states; the legacy rules under Needs conversion are a hand-drawn table without them.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | n/a: no device, network asset, ticket or alert rows | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Findings

### F1. Legacy alert rules after the first 100 never appear under "Needs conversion", and nothing says so.
- Rule: 13. Mark: Partial.
- Evidence: `components/monitoring/LegacyRulesTable.tsx:44` asks for 200, the API gives at most 100 (`apps/api/src/utils/pagination.ts:1`, `apps/api/src/routes/alerts/rules.ts:101`), and the table has neither paging nor a total (`components/monitoring/LegacyRulesTable.tsx:109`). Verified in code.
- Cost: A. Size: S.
- Fix: Load all pages, as `lib/fetchAllSites.ts` does for sites, or page the table. Filed: . Fixed: .

### F2. The name of a monitor and "New monitor" are buttons, so they cannot be opened in a new tab.
- Rule: 2. Mark: Partial.
- Evidence: `components/monitoring/MonitorsListPage.tsx:104`, `components/monitoring/MonitorsListPage.tsx:187`. Verified in code.
- Cost: B. Size: S.
- Fix: A link. Filed: . Fixed: .

### F3. With all organizations selected, the Owner column says "Organization", not which one.
- Rule: 10. Mark: Partial.
- Evidence: `components/monitoring/MonitorsListPage.tsx:163` and `components/monitoring/LegacyRulesTable.tsx:129` pass no `orgName`; `components/shared/ScopeBadge.tsx:27` then shows the general word. Verified in code.
- Cost: B. Size: S.
- Fix: Pass `orgName` to `ScopeBadge`. Filed: . Fixed: .

### F4. Legacy rules, built-in alerts and pending policies show a load error without Retry; the conversion history shows Retry without an error.
- Rule: 15. Mark: Partial.
- Evidence: `components/monitoring/LegacyRulesTable.tsx:97`, `components/monitoring/BuiltInAlertRules.tsx:126`, `components/monitoring/conversion/PendingPoliciesList.tsx:22`, `components/monitoring/conversion/ConversionLedger.tsx:45`. Verified in code.
- Cost: B. Size: S.
- Fix: The error state with a retry. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: built-in alerts, pending policies and the conversion history each say what failed, with Retry.

### F5. The monitors cannot be searched or filtered.
- Rule: 6. Mark: Fail.
- Evidence: `components/monitoring/MonitorsListPage.tsx:234` mounts `ObjectList` without a `toolbar`. Verified in code.
- Cost: B. Size: M.
- Fix: The shared filter bar: severity, kind, owner, enabled and search. Filed: . Fixed: .

### F6. "Deployed to 3 policies" does not open those policies or say which they are.
- Rule: 5. Mark: Partial.
- Evidence: `components/monitoring/MonitorsListPage.tsx:98`, `components/monitoring/MonitorsListPage.tsx:151`. The list has only a count (`attachmentCount`). Verified in code.
- Cost: B. Size: M.
- Fix: Link the count to the monitor's attachments; the names need the API. Filed: . Fixed: .

### F7. Monitors cannot be attached to a configuration policy from the list, not one and not a selection.
- Rule: 5. Mark: Partial.
- Evidence: `components/monitoring/monitorListActions.tsx:103` to `components/monitoring/monitorListActions.tsx:116`: enable, disable, delete. Verified in code.
- Cost: B. Size: M.
- Fix: `DeployMonitorDialog` from the row menu; for a selection it needs to take several monitors. Filed: . Fixed: .

### F8. The palette does not find this page by its name.
- Rule: 11. Mark: Fail.
- Evidence: `components/layout/Sidebar.tsx:308` has only `/alerts`; `lib/__tests__/baselines/no-orphan-pages.txt:17`. A search for `alerts/monitors` in `lib/paletteIndex.ts` found nothing. Verified in code.
- Cost: B. Size: M.
- Fix: `lib/paletteIndex.ts` lists sidebar pages and Partner Settings tabs only; it needs entries for the tabs of a page. Filed: . Fixed: .

### F9. Attaching the recommended monitors uses a picker of its own, not the dialog that a monitor uses.
- Rule: 8. Mark: Partial.
- Evidence: `components/monitoring/RecommendedMonitors.tsx:154`; the dialog: `components/monitoring/DeployMonitorDialog.tsx:194`, which can also create a policy. Verified in code.
- Cost: B. Size: M.
- Fix: `DeployMonitorDialog` with several monitors. Filed: . Fixed: .

### F10. Changing between the two views drops the sort and the page of the list.
- Rule: 12. Mark: Partial.
- Evidence: `components/monitoring/MonitorsListPage.tsx:49` replaces the whole hash. Verified in code.
- Cost: C. Size: S.
- Fix: `lib/hashParams.ts`; keep the list's keys. Filed: . Fixed: .

### F11. Switching one monitor on or off, or deleting one, gives no message when it worked; the same on a selection does.
- Rule: 9. Mark: Partial.
- Evidence: `components/monitoring/MonitorsListPage.tsx:83`, `components/monitoring/monitorListActions.tsx:70` pass no `successMessage`; the editor does (`components/monitoring/MonitorEditor.tsx:729`). Verified in code.
- Cost: C. Size: S.
- Fix: `successMessage` in both. Filed: . Fixed: .

### F12. The target of a legacy rule is the raw value from the database, and "policies" stands alone for configuration policies.
- Rule: 4. Mark: Partial.
- Evidence: `components/monitoring/LegacyRulesTable.tsx:127`, `locales/en/monitoring.json:30`. Verified in code.
- Cost: C. Size: S.
- Fix: Translated labels; "configuration policies". Filed: . Fixed: .

### F13. The heading and the view switch are drawn by hand, not with `PageHeader` and the shared tabs.
- Rule: 13. Mark: Partial.
- Evidence: `components/monitoring/MonitorsListPage.tsx:182`, `components/monitoring/MonitorsListPage.tsx:203`, `lib/__tests__/baselines/no-handwritten-tablist.txt:13`. Verified in code.
- Cost: C. Size: S.
- Fix: `shared/PageHeader.tsx` and `OverflowTabs`. Filed: . Fixed: .

### F14. "Convert everything" is confirmed in a panel inside the banner.
- Rule: 14. Mark: Partial.
- Evidence: `components/monitoring/conversion/ConversionPendingBanner.tsx:147`. Verified in code.
- Cost: C. Size: S.
- Fix: `ConfirmDialog`. Filed: . Fixed: .

### F15. The empty list of monitors does not say what to do next.
- Rule: 15. Mark: Partial.
- Evidence: `components/monitoring/MonitorsListPage.tsx:244`. Verified in code.
- Cost: C. Size: S.
- Fix: `EmptyState` with "New monitor". Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: the empty list says what a monitor is for and offers "New monitor".
