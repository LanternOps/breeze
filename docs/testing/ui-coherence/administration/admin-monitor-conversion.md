# `/admin/monitor-conversion`: Legacy alert conversion

- Component: `components/admin/MonitorConversionAdmin.tsx`. Type: List.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a real conversion.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | not reviewed (OD-R2) | – |
| 2 | Everything named is a link | not reviewed (OD-R2) | – |
| 3 | An object carries its actions | not reviewed (OD-R2) | – |
| 4 | One name per thing | Fail | code |
| 5 | Act on the set you see | not reviewed (OD-R2) | – |
| 6 | One filter language | not reviewed (OD-R2) | – |
| 7 | A view before a page | not reviewed (OD-R2) | – |
| 8 | One action, one dialog | not reviewed (OD-R2) | – |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | not reviewed (OD-R2) | – |
| 11 | One home, reachable by search | not reviewed (OD-R2) | – |
| 12 | State lives in the URL | not reviewed (OD-R2) | – |
| 13 | One skeleton per page type | not reviewed (OD-R2) | – |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. While the list loads, and when it is empty, the page shows only the headings of a table; after a failure they stay below the error.

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/MonitorConversionAdmin.tsx:8`, `:49-53`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: `LoadingState`, `ErrorState` and `EmptyState`. Filed: . Fixed: .

### F2. The panel to confirm a conversion does not name the partner it converts.

- Rule: 9. Mark: Fail.
- Evidence: `components/admin/MonitorConversionAdmin.tsx:54-62`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: put the partner in the title and on the button. Filed: . Fixed: .

### F3. The page asks to record the results in the release checklist, but a reload loses them.

- Rule: 9. Mark: Partial.
- Evidence: `components/admin/MonitorConversionAdmin.tsx:12`, `:38`, `:48`, `:52`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: return the last result with the list. Filed: . Fixed: .

### F4. The message is "Conversion complete" also when some sources could not be converted; the number is only in the table.

- Rule: 9. Mark: Partial.
- Evidence: `components/admin/MonitorConversionAdmin.tsx:36-38`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: put both numbers in the message. Filed: . Fixed: .

### F5. "Convert reviewed scope" is off when nothing can be converted, without a reason.

- Rule: 9. Mark: Partial.
- Evidence: `components/admin/MonitorConversionAdmin.tsx:61`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: say why in the title. Filed: . Fixed: .

### F6. The whole page is English in every language (shared fault 2).

- Rule: 4. Mark: Fail.
- Evidence: `components/admin/MonitorConversionAdmin.tsx:16`, `:47-61`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: translation keys. Filed: . Fixed: .

### F7. The confirmation is a plain block below the table, out of sight when the list is long.

- Rule: 14. Mark: Fail.
- Evidence: `components/admin/MonitorConversionAdmin.tsx:54-62`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `Dialog` with the preview. Filed: . Fixed: .

### F8. A missing permission is an error line with a Retry that cannot help (shared fault 5).

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/MonitorConversionAdmin.tsx:16`, `:49`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `AccessDenied`. Filed: . Fixed: .
