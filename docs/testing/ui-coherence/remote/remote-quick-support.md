# `/remote/quick-support`: Quick support

- Component: `components/remote/QuickSupportPage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the Connect button's own states (`components/remote/ConnectDesktopButton.tsx`); the client the user runs.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a: no bulk action on support sessions | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF3 (rule 14), SF6 (rule 10), SF8 (rule 11).

## Findings

### F1. While the list loads, the page says "No support sessions yet."
- Rule: 15. Mark: Fail.
- Evidence: the list starts empty (`components/remote/QuickSupportPage.tsx:115`) and the empty text needs only no error and no rows (`:741-745`); there is no loading state. Verified in code.
- Cost: A. Size: S.
- Fix: a loading state. Filed: . Fixed: .
- Belongs to: S1.

### F2. A session opened from a link is shown as waiting for the user until it has been read, or for as long as it cannot be read.
- Rule: 15. Mark: Fail.
- Evidence: a session that is neither read nor among the loaded rows (`components/remote/QuickSupportPage.tsx:400-403`) gets the status `pending` (`:428`) and is drawn as such (`:695-716`); a failed read is repeated without a word (`:197-206`). Verified in code.
- Cost: A. Size: S.
- Fix: a loading and an error state in the panel. Filed: . Fixed: .
- Belongs to: S1.

### F3. Only the newest 50 sessions are listed, and the page does not say so.
- Rule: 15. Mark: Fail.
- Evidence: `components/remote/QuickSupportPage.tsx:139`; the rows end without a note (`:746-784`). Verified in code.
- Cost: A. Size: S.
- Fix: "load more", or a line that says the newest 50 are shown. Filed: . Fixed: .
- Belongs to: this area.

### F4. End stops a live session at once, without a question.
- Rule: 9. Mark: Partial.
- Evidence: `components/remote/QuickSupportPage.tsx:718-729`. Verified in code.
- Cost: B. Size: S.
- Fix: `ConfirmDialog` when a device is connected. Filed: . Fixed: .
- Belongs to: this area.

### F5. The next session keeps the organization of the last one.
- Rule: 10. Mark: Fail.
- Evidence: after creating, only the label is cleared (`components/remote/QuickSupportPage.tsx:274`); the field does not start from the selected organization either (`:118`). Verified in code.
- Cost: B. Size: S.
- Fix: reset it, and start from the organization in the header. Filed: . Fixed: .
- Belongs to: this area.

### F6. The list has no search and no filter by status.
- Rule: 6. Mark: Fail.
- Evidence: `components/remote/QuickSupportPage.tsx:735-785`. Verified in code.
- Cost: B. Size: M.
- Fix: the shared filter bar. Filed: . Fixed: .
- Belongs to: F1.

### F7. Who started a session and why it ended are not shown.
- Rule: 2. Mark: Partial.
- Evidence: both are in the data (`components/remote/QuickSupportPage.tsx:47-48`); the row and the panel leave them out (`:669-692`, `:759-769`). Verified in code.
- Cost: B. Size: S.
- Fix: show both in the panel, the name in the row. Filed: . Fixed: .
- Belongs to: this area.

### F8. The form says "Attribute to customer" where the product says organization.
- Rule: 4. Mark: Partial.
- Evidence: `locales/en/remote.json:851`. Verified in code.
- Cost: C. Size: S.
- Fix: "Organization (optional)". Filed: . Fixed: .
- Belongs to: this area.
