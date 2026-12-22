# `/admin/quarantined`: Quarantined Devices

- Component: `components/admin/QuarantinedDevices.tsx`. Type: List.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the shared device list itself (marked on `/devices`).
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
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | not reviewed (OD-R2) | – |
| 11 | One home, reachable by search | not reviewed (OD-R2) | – |
| 12 | State lives in the URL | not reviewed (OD-R2) | – |
| 13 | One skeleton per page type | not reviewed (OD-R2) | – |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. The table that is shown while the new device list is not switched on stops at 100 devices and gives "100 quarantined devices" as the total.

- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/agents/mtls.ts:1541`; `components/admin/QuarantinedDevicesTable.tsx:171-175`; which of the two is shown: `components/admin/QuarantinedDevices.tsx:86-94`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say "first 100", or retire the old table. Filed: . Fixed: .

### F2. The reason is the stored code, such as `mtls_cert_expired`.

- Rule: 4. Mark: Partial.
- Evidence: `components/admin/quarantineActions.tsx:15-22`; `apps/api/src/routes/agents/mtls.ts:869`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a translated label for each reason. Filed: . Fixed: .

### F3. With the new list, Refresh gives no sign that it is working.

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/QuarantinedDevices.tsx:59-63`, `:81`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: pass the loading state of the list to the button. Filed: . Fixed: .
