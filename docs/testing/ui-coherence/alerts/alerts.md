# `/alerts`: Alerts

- Component: `components/alerts/AlertsPage.tsx`. Type: List.
- Marked in code at `059e574d53`, 2026-12-22. In the app: not run.
- Not looked at: `DeviceFilterBar` and `EntityLink` internals (shared parts); the AI verdict badge and its feedback; phone width; the mobile app. Read-only role and organization switch: read in code only.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Findings

### F1. Choosing an alert in the palette opens the alert list, not that alert.
- Rule: 11. Mark: Partial.
- Evidence: `components/layout/CommandPalette.tsx:121` has no `detailHref` for alerts, so `components/layout/CommandPalette.tsx:281` falls back to `/alerts`; the search route sends no link (`apps/api/src/routes/search.ts:361`). Verified in code.
- Cost: A. Size: S.
- Fix: Add `detailHref` for alerts. Filed: . Fixed: .

### F2. A suppressed alert cannot be made active again once the Undo message is gone, also after "Forever", and nothing shows until when it is suppressed.
- Rule: 3. Mark: Partial.
- Evidence: The only call of `/unsuppress` is that Undo (`components/alerts/useAlertActions.ts:144`). The row and the drawer offer no such action (`components/alerts/AlertList.tsx:816`, `components/alerts/AlertDetails.tsx:442`), and a search for `suppressedUntil` in `components/` and `lib/` found nothing. Verified in code.
- Cost: A. Size: M.
- Fix: An Unsuppress action beside Suppress, and the end time next to the status. Filed: . Fixed: .

### F3. "Clear all" leaves status and severity in the link, so a reload brings the cleared filter back.
- Rule: 12. Mark: Fail.
- Evidence: `components/alerts/AlertList.tsx:318` clears the component state and only the noise key of the hash; `components/alerts/AlertsPage.tsx:255` reads status and severity from the hash again on load. Verified in code.
- Cost: B. Size: S.
- Fix: Write the cleared keys with `mergeAlertsHash`. Filed: . Fixed: .

### F4. After the severity chip is removed, a click on the same tile of the summary does nothing.
- Rule: 12. Mark: Fail.
- Evidence: The chip changes only the component state (`components/alerts/AlertList.tsx:415`), the tile writes the hash value that is already there (`components/alerts/AlertsPage.tsx:742`), and the effect runs only when the hash value changes (`components/alerts/AlertsPage.tsx:255`). Verified in code.
- Cost: B. Size: S.
- Fix: One source for the filter: the hash. Filed: . Fixed: .

### F5. A tile of the summary counts open alerts, but opens a list that also holds resolved and suppressed ones.
- Rule: 5. Mark: Partial.
- Evidence: `components/alerts/AlertsPage.tsx:405` counts active and acknowledged alerts; `components/alerts/AlertsPage.tsx:742` sets the severity and no status, which means every status but dismissed (`components/alerts/AlertsPage.tsx:125`). Verified in code.
- Cost: B. Size: S.
- Fix: The tile sets status and severity, as `lib/siteLinks.ts:140` does. Filed: . Fixed: .

### F6. Cancelling the confirmation of a bulk action loses the selection.
- Rule: 5. Mark: Partial.
- Evidence: `components/alerts/AlertList.tsx:310` empties the selection when the action is chosen, before the confirmation (`components/alerts/AlertsPage.tsx:722`) is answered. Verified in code.
- Cost: B. Size: S.
- Fix: Empty the selection after the action has run. Filed: . Fixed: .

### F7. The alert title is plain text, and nothing on the list or in the drawer opens the alert's own page.
- Rule: 2. Mark: Partial.
- Evidence: `components/alerts/AlertList.tsx:692`. A search for `/alerts/${` and `kind="alert"` in `components/alerts/AlertsPage.tsx`, `components/alerts/AlertList.tsx` and `components/alerts/AlertDetails.tsx` found no link to the record. Verified in code.
- Cost: B. Size: S.
- Fix: `EntityLink` with kind `alert` (`components/shared/EntityLink.tsx:14`). Filed: . Fixed: .

### F8. With all organizations selected, the drawer does not say whose alert it shows.
- Rule: 10. Mark: Partial.
- Evidence: `components/alerts/AlertDetails.tsx:268` to `components/alerts/AlertDetails.tsx:317`: device, rule and times, no organization or site. The list column (`components/alerts/AlertsPage.tsx:950`) has it. Verified in code.
- Cost: B. Size: S.
- Fix: `EntityLink` for the organization and the site. Filed: . Fixed: .

### F9. A person without access sees a general load error, not the no-permission state.
- Rule: 15. Mark: Partial.
- Evidence: `components/alerts/AlertsPage.tsx:370`: every refusal but 401 becomes the same error with "Try again". (A refused site has its own state.). Verified in code.
- Cost: B. Size: S.
- Fix: The forbidden state of S1 (`shared/list/ListStates.tsx` has one, `shared/AccessDenied.tsx`). Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: a refused list shows the no-access state with no Retry, and the rows and counts are gone.

### F10. While the first load runs, or when it fails, the heading and the tabs of the page are gone.
- Rule: 15. Mark: Partial.
- Evidence: `components/alerts/AlertsPage.tsx:781`, `components/alerts/AlertsPage.tsx:792` return before the heading is drawn. Verified in code.
- Cost: B. Size: S.
- Fix: Loading and error states inside the page. Filed: . Fixed: .

### F11. A click on a row shows nothing until its details have answered, and a failed request hides the notification history without a word.
- Rule: 15. Mark: Partial.
- Evidence: `components/alerts/AlertsPage.tsx:567` waits for the detail, and for the tickets where Breeze keeps them, before `components/alerts/AlertsPage.tsx:568` opens the drawer; the failure goes to the console (`components/alerts/AlertsPage.tsx:473`). Verified in code.
- Cost: B. Size: S.
- Fix: Open the drawer at once, with a loading and an error state for the section. Filed: . Fixed: .

### F12. A search that matches nothing offers no "Clear filters".
- Rule: 15. Mark: Partial.
- Evidence: `components/alerts/AlertList.tsx:229` leaves the search out of the active filters, so `components/alerts/AlertList.tsx:640` draws no Clear button. Verified in code.
- Cost: B. Size: S.
- Fix: The no-match state with Clear filters. Filed: . Fixed: .

### F13. A filter set in the filter panel or the device filter is gone after a reload and cannot be sent as a link.
- Rule: 12. Mark: Fail.
- Evidence: `components/alerts/AlertsPage.tsx:196`, `components/alerts/AlertsPage.tsx:198`, `components/alerts/AlertsPage.tsx:540`, `components/alerts/AlertsPage.tsx:545`: search, status, severity, device, time range, page and device conditions live in component state. Only the severity summary (`components/alerts/AlertsPage.tsx:742`) and "hide noise" (`components/alerts/AlertsPage.tsx:554`) write the hash. The links that the site record and the dashboard write (`lib/siteLinks.ts:83`, `components/dashboard/dashboardLinks.ts:92`) do open the right filter. Verified in code.
- Cost: B. Size: M.
- Fix: The shared filter bar with its hash schema. Filed: . Fixed: .

### F14. An alert opened from its row is not in the URL, and a link to an alert cannot hold a filter as well.
- Rule: 12. Mark: Fail.
- Evidence: `components/alerts/AlertsPage.tsx:561` opens the drawer without writing the id; `components/alerts/AlertsPage.tsx:70` accepts an id only when it is the whole hash; closing such a link leaves an empty hash (`components/alerts/AlertsPage.tsx:571`). Verified in code.
- Cost: B. Size: M.
- Fix: An open-record key beside the filter keys. Filed: . Fixed: .

### F15. A row shows up to four action buttons and no row menu, and a ticket cannot be created from the row.
- Rule: 3. Mark: Partial.
- Evidence: `components/alerts/AlertList.tsx:786`, `components/alerts/AlertList.tsx:801`, `components/alerts/AlertList.tsx:816`, `components/alerts/AlertList.tsx:831`. A search for `ActionMenu` in `components/alerts/` found nothing. Verified in code.
- Cost: B. Size: M.
- Fix: `shared/ActionMenu.tsx`, with one inline action and Create ticket in the menu. Filed: . Fixed: .

### F16. Resolve asks for a note in one place, asks for a confirmation in a second and asks nothing in a third.
- Rule: 8 and 9. Mark: Partial.
- Evidence: From a row: Resolve only opens the drawer (`components/alerts/AlertsPage.tsx:943`), where Resolve has to be clicked again (`components/alerts/AlertDetails.tsx:488`) to get a note form (`components/alerts/AlertDetails.tsx:379`): three clicks. In bulk: nothing for one or two alerts, a confirmation from three (`components/alerts/AlertsPage.tsx:727`). On the record: immediate, with an empty note (`components/alerts/AlertDetailPage.tsx:264`). Verified in code.
- Cost: B. Size: M.
- Fix: One resolve dialog with an optional note, for one or many alerts, beside `SuppressAlertDialog`. Filed: . Fixed: .

### F17. Two separate filter controls stand on one page; the organization and most AI verdicts cannot be filtered, and device conditions cannot be saved as a device group.
- Rule: 6. Mark: Partial.
- Evidence: `components/alerts/AlertsPage.tsx:820`, `components/alerts/AlertList.tsx:429`, `components/alerts/AlertList.tsx:516`. A search for `saveAsGroup` and `/groups` in `components/alerts/` found nothing. Verified in code.
- Cost: B. Size: M.
- Fix: The shared filter bar with "Save as device group". Filed: . Fixed: .

### F18. "Select all" takes only the page on screen, and nothing offers the rest of the filtered set.
- Rule: 5. Mark: Partial.
- Evidence: `components/alerts/AlertList.tsx:290` selects the loaded page; the bulk bar is written by hand (`components/alerts/AlertList.tsx:532`, `lib/__tests__/baselines/no-new-handwritten-selection.txt:2`). Verified in code.
- Cost: B. Size: L.
- Fix: The selection of `shared/list/ObjectList.tsx`. Moving this list there is outside the shared-parts plan. Filed: . Fixed: .

### F19. The columns cannot be sorted, and there is no choice of page size.
- Rule: 13. Mark: Partial.
- Evidence: `components/alerts/AlertList.tsx:611` to `components/alerts/AlertList.tsx:633` are plain headers; the paging bar has only previous and next (`components/alerts/AlertList.tsx:859`). A search for `sort` in `apps/api/src/routes/alerts/schemas.ts` found nothing, so the API needs it too. Verified in code.
- Cost: B. Size: L.
- Fix: `SortableTh` and the pager of `ObjectList`, with a sort parameter in the API. Filed: . Fixed: .

### F20. The same action is "Mute" on the row and "Suppress" in the bulk menu, the drawer and the dialog.
- Rule: 4. Mark: Partial.
- Evidence: `components/alerts/AlertList.tsx:828`, `components/alerts/AlertList.tsx:580`, `locales/en/alerts.json:221`. Verified in code.
- Cost: C. Size: S.
- Fix: "Suppress" everywhere. Filed: . Fixed: .

### F21. The suppress dialog is in English in every language.
- Rule: 4. Mark: Partial.
- Evidence: `components/alerts/SuppressAlertDialog.tsx:11`, `components/alerts/SuppressAlertDialog.tsx:52`. Verified in code.
- Cost: C. Size: S.
- Fix: Move the texts to `locales/`. Filed: . Fixed: .

### F22. The empty list says "Set up alert rules" and opens Monitors.
- Rule: 4. Mark: Partial.
- Evidence: `components/alerts/AlertsPage.tsx:930`, `locales/en/alerts.json:488`. Verified in code.
- Cost: C. Size: S.
- Fix: Name the page it opens. Filed: . Fixed: .

### F23. The page heading is drawn by hand, not with `PageHeader`.
- Rule: 13. Mark: Partial.
- Evidence: `components/alerts/AlertsPage.tsx:748`. Verified in code.
- Cost: C. Size: S.
- Fix: `shared/PageHeader.tsx`. Filed: . Fixed: .

### F24. The drawer, the ticket dialog and the bulk confirmation are written by hand.
- Rule: 14. Mark: Partial.
- Evidence: `components/alerts/AlertDetails.tsx:143`, `components/alerts/CreateTicketFromAlertDialog.tsx:121`, `components/alerts/AlertsPage.tsx:844`; the first two are in `lib/__tests__/baselines/no-fixed-inset-overlay.txt:11`. The ticket dialog has no dialog role and does not close on Escape. Verified in code.
- Cost: C. Size: S.
- Fix: `Drawer`, `Dialog` and `ConfirmDialog`. Filed: . Fixed: .

### F25. The empty states are drawn by hand, not with `EmptyState`.
- Rule: 15. Mark: Partial.
- Evidence: `components/alerts/AlertsPage.tsx:883` to `components/alerts/AlertsPage.tsx:937`. Verified in code.
- Cost: C. Size: S.
- Fix: `shared/EmptyState.tsx`. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: the three empty states are `EmptyState` with the same texts and links.

### F26. In the drawer the rule and the users are plain text, and the monitor link does not say the monitor's name.
- Rule: 2. Mark: Partial.
- Evidence: `components/alerts/AlertDeviceInfo.tsx:41`, `components/alerts/AlertDeviceInfo.tsx:52`, `components/alerts/AlertDetails.tsx:291`, `components/alerts/AlertDetails.tsx:305`. Verified in code.
- Cost: C. Size: M.
- Fix: `EntityLink` has no kind for a monitor or a user. Filed: . Fixed: .
