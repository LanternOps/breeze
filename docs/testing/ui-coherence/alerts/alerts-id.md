# `/alerts/[id]`: Alert

- Component: `components/alerts/AlertDetailPage.tsx`. Type: Record.
- Marked in code at `059e574d53`, 2026-12-22. In the app: not run.
- Not looked at: `RemediationSuggestionsPanel` and `DelegateToOperatorButton` internals; the external ticket system with a live connection; phone width. Roles: read in code only.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a: one object, no list to select from | code |
| 6 | One filter language | n/a: no list to filter | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Findings

### F1. When Acknowledge or Resolve is refused, the whole alert disappears and only "Go back" is left.
- Rule: 9 and 15. Mark: 9: Fail; 15: Partial.
- Evidence: The action writes the page's load error (`components/alerts/AlertDetailPage.tsx:257`, `components/alerts/AlertDetailPage.tsx:297`), and `components/alerts/AlertDetailPage.tsx:317` then draws the error card in place of the record. The toast has already said why. Only a Resolve that somebody else has done first (409) keeps the record. Verified in code.
- Cost: A. Size: S.
- Fix: Keep the record on screen; the toast is the answer. Filed: . Fixed: .

### F2. An alert cannot be suppressed or dismissed from its own page; the user has to find it again in the list.
- Rule: 3. Mark: Partial.
- Evidence: `components/alerts/AlertDetailPage.tsx:411` to `components/alerts/AlertDetailPage.tsx:472` hold the actions; a search for `suppress` and `dismiss` in the file finds no handler. Verified in code.
- Cost: A. Size: S.
- Fix: `SuppressAlertDialog` and `useAlertActions`, which the list uses. Filed: . Fixed: .

### F3. Choosing an alert in the palette opens the alert list, not that alert.
- Rule: 11. Mark: Partial.
- Evidence: `components/layout/CommandPalette.tsx:121`, `components/layout/CommandPalette.tsx:281`. Verified in code.
- Cost: A. Size: S.
- Fix: Add `detailHref` for alerts. Filed: . Fixed: .

### F4. After a successful action the whole view turns into a spinner and is drawn again.
- Rule: 15. Mark: Partial.
- Evidence: Acknowledge and Resolve load the record again (`components/alerts/AlertDetailPage.tsx:253`, `components/alerts/AlertDetailPage.tsx:279`), which sets the page to loading (`components/alerts/AlertDetailPage.tsx:137`). Verified in code.
- Cost: B. Size: S.
- Fix: Load in the background and keep what is on screen. Filed: . Fixed: .

### F5. The page names neither the organization nor the site of the alert.
- Rule: 10. Mark: Fail.
- Evidence: `components/alerts/AlertDetailPage.tsx:353` to `components/alerts/AlertDetailPage.tsx:474` (header) and `components/alerts/AlertDetailPage.tsx:585` to `components/alerts/AlertDetailPage.tsx:598` (device information). `alert.orgId` is loaded and only passed on (`components/alerts/AlertDetailPage.tsx:482`). Verified in code.
- Cost: B. Size: S.
- Fix: `EntityLink` for the organization and the site. Filed: . Fixed: .

### F6. The link of a linked ticket without a number opens the ticket queue, not the ticket.
- Rule: 2. Mark: Partial.
- Evidence: `components/alerts/AlertDetailPage.tsx:571` writes an empty hash; the drawer falls back to the id (`components/alerts/AlertDetails.tsx:421`). Verified in code.
- Cost: B. Size: S.
- Fix: The same fallback, or `EntityLink` with kind `ticket`. Filed: . Fixed: .

### F7. A failed load offers no Retry, only "Go back".
- Rule: 15. Mark: Partial.
- Evidence: `components/alerts/AlertDetailPage.tsx:317` to `components/alerts/AlertDetailPage.tsx:340`. Not found has its own text (`components/alerts/AlertDetailPage.tsx:142`). Verified in code.
- Cost: B. Size: S.
- Fix: The error state with a retry and the not-found state. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: a fault offers Retry and an alert that is not found has its own state (`RecordState`).

### F8. A person without access sees a general load error, not the no-permission state.
- Rule: 15. Mark: Partial.
- Evidence: `components/alerts/AlertDetailPage.tsx:141`: only 404 differs. Verified in code.
- Cost: B. Size: S.
- Fix: The forbidden state of S1 (`shared/list/ListStates.tsx` has one, `shared/AccessDenied.tsx`). Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: a refused alert shows the no-access state with a link to the list and no Retry.

### F9. Resolve asks for a note in one place, asks for a confirmation in a second and asks nothing in a third.
- Rule: 8 and 9. Mark: 8: Partial; 9: Fail.
- Evidence: Here it runs at once with an empty note (`components/alerts/AlertDetailPage.tsx:273`); the drawer asks for one (`components/alerts/AlertDetails.tsx:379`). Verified in code.
- Cost: B. Size: M.
- Fix: One resolve dialog with an optional note, for one or many alerts, beside `SuppressAlertDialog`. Filed: . Fixed: .

### F10. The record lacks the notification history and the group of related alerts, which the list and its drawer have.
- Rule: 13. Mark: Partial.
- Evidence: The drawer loads the notifications (`components/alerts/AlertsPage.tsx:466`), the list has the group (`components/alerts/AlertList.tsx:708`). A search for `notification` and `correlation` in `components/alerts/AlertDetailPage.tsx` found no section. Verified in code.
- Cost: B. Size: M.
- Fix: Two sections on the record; the detail request already returns the notifications. Filed: . Fixed: .

### F11. "Back to alerts" and the breadcrumb open the list without the filter the user came from.
- Rule: 12. Mark: Partial.
- Evidence: `components/alerts/AlertDetailPage.tsx:239`, `components/alerts/AlertDetailPage.tsx:348`. Verified in code.
- Cost: B. Size: M.
- Fix: Return to the list link with its hash, once the filters are in it. Filed: . Fixed: .

### F12. Linked tickets are drawn by hand, with the status as the raw value in English.
- Rule: 1 and 4. Mark: Partial.
- Evidence: `components/alerts/AlertDetailPage.tsx:568` to `components/alerts/AlertDetailPage.tsx:579`. Verified in code.
- Cost: C. Size: S.
- Fix: The ticket status label that the ticket pages use. Filed: . Fixed: .

### F13. The ticket dialog is written by hand.
- Rule: 14. Mark: Partial.
- Evidence: `components/alerts/CreateTicketFromAlertDialog.tsx:121`, `lib/__tests__/baselines/no-fixed-inset-overlay.txt:12`. Verified in code.
- Cost: C. Size: S.
- Fix: `Dialog`. Filed: . Fixed: .

### F14. The section for external tickets offers no Retry after a failed load, while the one for linked tickets does.
- Rule: 15. Mark: Partial.
- Evidence: `components/alerts/AlertDetailPage.tsx:529`, `components/alerts/AlertDetailPage.tsx:565`. Verified in code.
- Cost: C. Size: S.
- Fix: The error state with a retry. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: a failed read offers Retry in the section, a refused one says that access is missing.

### F15. The rule and the users are plain text, and the monitor link does not say the monitor's name.
- Rule: 2. Mark: Partial.
- Evidence: `components/alerts/AlertDetailPage.tsx:624`, `components/alerts/AlertDetailPage.tsx:644`, `components/alerts/AlertDeviceInfo.tsx:41`, `components/alerts/AlertDeviceInfo.tsx:52`. Verified in code.
- Cost: C. Size: M.
- Fix: `EntityLink` has no kind for a monitor or a user. Filed: . Fixed: .

### F16. Header and sections are drawn by hand, not with the record layout.
- Rule: 13. Mark: Partial.
- Evidence: `components/alerts/AlertDetailPage.tsx:353`, `components/alerts/AlertDetailPage.tsx:585`. Verified in code.
- Cost: C. Size: M.
- Fix: The record shell of C1. No wave moves this page yet. Filed: . Fixed: .
