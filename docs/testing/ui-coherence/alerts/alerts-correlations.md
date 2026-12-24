# `/alerts/correlations`: Correlations

- Component: `components/alerts/CorrelatedAlertGroups.tsx`. Type: List.
- Marked in code at `059e574d53`, 2026-12-22. In the app: not run.
- Not looked at: The analysis text and its evidence with real data; the feature switched off for one organization only; phone width. Roles: read in code only.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Fail | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Findings

### F1. With all organizations selected, a group does not say whose it is.
- Rule: 10. Mark: Fail.
- Evidence: `components/alerts/CorrelatedAlertGroups.tsx:639` to `components/alerts/CorrelatedAlertGroups.tsx:677`. The API returns `orgId` (`apps/api/src/routes/alerts/correlations.ts:408`). A search for `orgName` in the component found nothing. Verified in code.
- Cost: B. Size: S.
- Fix: `EntityLink` for the organization. Filed: . Fixed: .

### F2. The ticket dialog opened from a group never says that a ticket is already open.
- Rule: 8. Mark: Partial.
- Evidence: `components/alerts/CorrelatedAlertGroups.tsx:959` passes `null`; the drawer and the record look it up first. Verified in code.
- Cost: B. Size: S.
- Fix: Look up the linked tickets of the first alert, as the drawer does. Filed: . Fixed: .

### F3. "Resolve group" resolves every alert of the group without asking, while the list asks from three alerts on.
- Rule: 9. Mark: Partial.
- Evidence: `components/alerts/CorrelatedAlertGroups.tsx:441`, `components/alerts/CorrelatedAlertGroups.tsx:704`; the list: `components/alerts/AlertsPage.tsx:727`. Verified in code.
- Cost: B. Size: S.
- Fix: `ConfirmDialog` with the number of alerts. Filed: . Fixed: .

### F4. After a successful action the whole view turns into a spinner and is drawn again.
- Rule: 15. Mark: Partial.
- Evidence: A group action or Refresh loads the list again (`components/alerts/CorrelatedAlertGroups.tsx:433`, `components/alerts/CorrelatedAlertGroups.tsx:618`), which sets the page to loading (`components/alerts/CorrelatedAlertGroups.tsx:366`). Verified in code.
- Cost: B. Size: S.
- Fix: Load in the background and keep what is on screen. Filed: . Fixed: .

### F5. Device names are plain text.
- Rule: 2. Mark: Partial.
- Evidence: `components/alerts/CorrelatedAlertGroups.tsx:672`, `components/alerts/CorrelatedAlertGroups.tsx:764`. Verified in code.
- Cost: B. Size: S.
- Fix: `EntityLink` with kind `device`. Filed: . Fixed: .

### F6. A person without access sees a general load error, not the no-permission state.
- Rule: 15. Mark: Partial.
- Evidence: `components/alerts/CorrelatedAlertGroups.tsx:377`. Verified in code.
- Cost: B. Size: S.
- Fix: The forbidden state of S1 (`shared/list/ListStates.tsx` has one, `shared/AccessDenied.tsx`). Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: a refused read shows the no-access state with no Retry.

### F7. Only the 50 most recent groups are loaded; the page has no paging, and its tiles count those 50 as the total.
- Rule: 13. Mark: Partial.
- Evidence: `apps/api/src/routes/alerts/correlations.ts:361` limits the list, `components/alerts/CorrelatedAlertGroups.tsx:370` asks for no page, `components/alerts/CorrelatedAlertGroups.tsx:353` counts what came back. Verified in code.
- Cost: B. Size: M.
- Fix: Paging and a total from the API, and the shared pager. Filed: . Fixed: .

### F8. A group has no link of its own: the open group is lost on reload, and "Open incident group" on an alert opens the page without that group.
- Rule: 12. Mark: Fail.
- Evidence: `components/alerts/CorrelatedAlertGroups.tsx:345` keeps the open groups in memory; the chip in the list links to the bare page (`components/alerts/AlertList.tsx:710`) although its title names the group (`components/alerts/AlertList.tsx:713`). Verified in code.
- Cost: B. Size: M.
- Fix: The open group in the hash (`lib/useHashState.ts`). Filed: . Fixed: .

### F9. The groups cannot be filtered or searched.
- Rule: 6. Mark: Fail.
- Evidence: `components/alerts/CorrelatedAlertGroups.tsx:610` to `components/alerts/CorrelatedAlertGroups.tsx:632`; a search for `filter` and `<input` found no control. Verified in code.
- Cost: B. Size: M.
- Fix: The generic filter bar (F1a): status, severity, organization, time. No wave mounts it here. Filed: . Fixed: .

### F10. The alerts of a group carry no actions: each one has to be opened first.
- Rule: 3. Mark: Fail.
- Evidence: `components/alerts/CorrelatedAlertGroups.tsx:752` to `components/alerts/CorrelatedAlertGroups.tsx:786`. Verified in code.
- Cost: B. Size: M.
- Fix: The row menu of the alert list, once it exists. Filed: . Fixed: .

### F11. After "Mark wrong group" or "Dismiss grouping" the group stays as it was.
- Rule: 9. Mark: Partial.
- Evidence: `components/alerts/CorrelatedAlertGroups.tsx:512` to `components/alerts/CorrelatedAlertGroups.tsx:543` send feedback and do not load the list again; the acknowledge and resolve handlers do (`components/alerts/CorrelatedAlertGroups.tsx:433`). Verified in code.
- Cost: B. Size: M.
- Fix: Show the recorded answer on the group, or take the group off the list. Filed: . Fixed: .

### F12. The palette does not find this page by its name.
- Rule: 11. Mark: Fail.
- Evidence: `components/layout/Sidebar.tsx:308` has only `/alerts`; `lib/__tests__/baselines/no-orphan-pages.txt:15`. A search for `correlations` in `lib/paletteIndex.ts` found nothing. Verified in code.
- Cost: B. Size: M.
- Fix: `lib/paletteIndex.ts` lists sidebar pages and Partner Settings tabs only; it needs entries for the tabs of a page. Filed: . Fixed: .

### F13. Alerts are drawn in a layout and colours of this page alone.
- Rule: 1. Mark: Partial.
- Evidence: `components/alerts/CorrelatedAlertGroups.tsx:93`, `components/alerts/CorrelatedAlertGroups.tsx:101` (no style for dismissed), `components/alerts/CorrelatedAlertGroups.tsx:752`. The shared ones are in `components/alerts/alertConfig.ts`. Verified in code.
- Cost: C. Size: S.
- Fix: `severityConfig` and `statusConfig`. Filed: . Fixed: .

### F14. Parts of the page, and the note it writes into a ticket, are in English in every language.
- Rule: 4. Mark: Partial.
- Evidence: `components/alerts/CorrelatedAlertGroups.tsx:119`, `components/alerts/CorrelatedAlertGroups.tsx:205`, `components/alerts/CorrelatedAlertGroups.tsx:327`, `components/alerts/CorrelatedAlertGroups.tsx:394`. Verified in code.
- Cost: C. Size: S.
- Fix: Move the texts to `locales/`. Filed: . Fixed: .

### F15. The page calls its groups "incidents", the word for the objects of Security Response.
- Rule: 4. Mark: Partial.
- Evidence: `components/alerts/CorrelatedAlertGroups.tsx:593`, `components/alerts/CorrelatedAlertGroups.tsx:691`. Verified in code.
- Cost: C. Size: S.
- Fix: "Alert group", and a row for it in the glossary. Filed: . Fixed: .

### F16. The page heading is drawn by hand, not with `PageHeader`.
- Rule: 13. Mark: Partial.
- Evidence: `pages/alerts/correlations.astro:16`. Verified in code.
- Cost: C. Size: S.
- Fix: `shared/PageHeader.tsx`. Filed: . Fixed: .

### F17. The ticket dialog is written by hand.
- Rule: 14. Mark: Partial.
- Evidence: `components/alerts/CreateTicketFromAlertDialog.tsx:121`, `lib/__tests__/baselines/no-fixed-inset-overlay.txt:12`. Verified in code.
- Cost: C. Size: S.
- Fix: `Dialog`. Filed: . Fixed: .

### F18. The empty states are drawn by hand and do not say what to do next, also when the feature is off.
- Rule: 15. Mark: Partial.
- Evidence: `components/alerts/CorrelatedAlertGroups.tsx:627`, `components/alerts/CorrelatedAlertGroups.tsx:555`. Verified in code.
- Cost: C. Size: S.
- Fix: `shared/EmptyState.tsx` with a next step. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: both states are `EmptyState` with a link to the alerts, and the off state names the setting that turns the feature on (the console has no switch for it).

### F19. The counts in the tiles are not links.
- Rule: 5. Mark: Partial.
- Evidence: `components/alerts/CorrelatedAlertGroups.tsx:591` to `components/alerts/CorrelatedAlertGroups.tsx:608`. Verified in code.
- Cost: C. Size: M.
- Fix: Link the count of grouped alerts to the alert list. The list has no such filter yet. Filed: . Fixed: .
