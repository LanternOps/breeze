# `/security/admin-audit`: Admin Account Audit

- Component: `components/security/AdminAuditPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the numbers a real device of each operating system sends; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Fail | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Fail | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | n/a: no action on the page | code |
| 9 | Every action answers | n/a: no action on the page | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Fail | code |
| 14 | One overlay grammar | n/a: no overlay | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF3 (rule 4), SF4 (rule 11), SF5 (rule 12), SF6 (rule 5), SF7 (rule 10).

## Findings

### F1. The device name is plain text; to act on what the audit found, the technician searches for the device again.
- Rule: 2. Mark: Fail.
- Evidence: `components/security/AdminAuditPage.tsx:326-328`, verified in code.
- Cost: A. Size: S.
- Fix: `DeviceCell`, or the shared device list. Filed: . Fixed: .
- Belongs to: this area.

### F2. A device that never sent its local admins is shown with 0 admins and no issues, and counts as "No issues".
- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/security/helpers.ts:779-789` answers empty for a missing report, `apps/api/src/routes/security/compliance.ts:349-350` counts it as clean, and the page draws it at `components/security/AdminAuditPage.tsx:332-354`, verified in code.
- Cost: A. Size: M.
- Fix: a separate "not reported" value in the row, the filter and the tiles. Filed: . Fixed: .
- Belongs to: this area.

### F3. Every account shows a password age of 0 days, because the agent does not send the age.
- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/security/helpers.ts:810-813`, drawn at `components/security/AdminAuditPage.tsx:413-415`; a search of `agent/internal/security/` for `passwordAge` finds nothing, verified in code.
- Cost: B. Size: S.
- Fix: send no value, and draw `MissingValue`. Filed: . Fixed: #15224.
- Belongs to: S1.

### F4. The page counts "weak passwords", which means a password older than 180 days; the agent sends no age, so the number stays 0.
- Rule: 4. Mark: Partial.
- Evidence: `apps/api/src/routes/security/helpers.ts:826-828`, verified in code.
- Cost: B. Size: S.
- Fix: name it "Old password", and say the limit. Filed: . Fixed: .
- Belongs to: this area.

### F5. The devices are drawn in a table of its own, not in the shared device list.
- Rule: 1. Mark: Fail.
- Evidence: `components/security/AdminAuditPage.tsx:282-450`, verified in code.
- Cost: B. Size: M.
- Fix: `DeviceListView` with an admin column and the accounts in a drawer. Filed: . Fixed: .
- Belongs to: this area.

### F6. A row has no action: no Connect, no Run script, no menu.
- Rule: 3. Mark: Fail.
- Evidence: the row at `components/security/AdminAuditPage.tsx:313-354` only opens itself, verified in code.
- Cost: B. Size: M.
- Fix: comes with the shared device list. Filed: . Fixed: .
- Belongs to: this area.

### F7. The page has two filters of its own and a search; the shared filters do not reach it.
- Rule: 6. Mark: Fail.
- Evidence: `components/security/AdminAuditPage.tsx:238`, with the state at `:80-84`, verified in code.
- Cost: B. Size: M.
- Fix: comes with the shared device list. Filed: . Fixed: .
- Belongs to: this area.

### F8. The columns cannot be sorted, so the device with most admins has to be looked for.
- Rule: 13. Mark: Fail.
- Evidence: `components/security/AdminAuditPage.tsx:284-298`, verified in code.
- Cost: B. Size: M.
- Fix: comes with the shared device list. Filed: . Fixed: .
- Belongs to: this area.

### F9. "Total devices" changes with the search and the filters.
- Rule: 5. Mark: Fail.
- Evidence: `apps/api/src/routes/security/compliance.ts:367-388` counts what is left after filtering, verified in code.
- Cost: C. Size: S.
- Fix: count before the filter, or name the tile after the filter. Filed: . Fixed: .
- Belongs to: this area.

### F10. The page could be the Devices list with an admin column.
- Rule: 7. Mark: Partial.
- Evidence: one row is one device (`apps/api/src/routes/security/compliance.ts:333-345`), verified in code.
- Cost: C. Size: M.
- Fix: as for the other posture pages. Filed: . Fixed: .
- Belongs to: needs a spec.
