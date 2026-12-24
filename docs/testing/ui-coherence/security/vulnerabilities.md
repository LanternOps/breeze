# `/vulnerabilities`: Vulnerabilities

- Component: `components/vulnerabilities/VulnerabilityLandingPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the dialogs for risk and tickets beyond how they open; a real remediation; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF8 (rule 13).

## Tabs

| Tab | Where it differs |
|---|---|
| By software | One row per product. Says when it shows only the top 500. |
| By CVE | One row per CVE. Its search takes CVE ids only, and the field says so. Shows the status as a code (F10). |

## Findings

### F1. The device in both drawers is plain text; to work on it, the technician searches for it again.
- Rule: 2. Mark: Fail.
- Evidence: `components/vulnerabilities/CveDrawer.tsx:265` and `components/vulnerabilities/SoftwareGroupDrawer.tsx:324`, verified in code.
- Cost: A. Size: S.
- Fix: `EntityLink`, or the shared device list. Filed: . Fixed: .
- Belongs to: this area.

### F2. "Select all" in the drawer of a CVE also takes findings that are accepted or already patched, and the actions are then sent for those too.
- Rule: 5. Mark: Partial.
- Evidence: `components/vulnerabilities/CveDrawer.tsx:111-114`; the start selection takes open ones only (`:84`), as does the other drawer (`components/vulnerabilities/SoftwareGroupDrawer.tsx:151-153`), verified in code.
- Cost: B. Size: S.
- Fix: select open findings only. Filed: . Fixed: .
- Belongs to: this area.

### F3. When the numbers in the tiles cannot be read, they show a dash, with no error and no Retry.
- Rule: 15. Mark: Partial.
- Evidence: `components/vulnerabilities/VulnerabilityFleetPage.tsx:82-95`, verified in code.
- Cost: B. Size: S.
- Fix: the error state with Retry. Filed: . Fixed: #15224.
- Belongs to: S1.

### F4. Filters are read from the address and never written to it, so a reload or a link loses them.
- Rule: 12. Mark: Fail.
- Evidence: `components/vulnerabilities/VulnerabilityFleetPage.tsx:70-75` reads; `:101-116` writes the tab and the row only, verified in code.
- Cost: B. Size: M.
- Fix: write the filters to the hash. Filed: . Fixed: .
- Belongs to: F4h.

### F5. The affected devices are drawn as a list of their own, without the shared list's columns or menu.
- Rule: 1. Mark: Partial.
- Evidence: `components/vulnerabilities/CveDrawer.tsx:253-292` and `components/vulnerabilities/SoftwareGroupDrawer.tsx:307-406`, verified in code.
- Cost: B. Size: M.
- Fix: `DeviceListView` in the drawer. Filed: . Fixed: .
- Belongs to: this area.

### F6. From a device in the drawer neither Connect nor Run script can be started.
- Rule: 3. Mark: Partial.
- Evidence: `components/vulnerabilities/SoftwareGroupDrawer.tsx:311-355`, verified in code.
- Cost: B. Size: M.
- Fix: comes with the shared device list. Filed: . Fixed: .
- Belongs to: this area.

### F7. The lists cannot be sorted; they are always by risk.
- Rule: 13. Mark: Partial.
- Evidence: `components/vulnerabilities/SoftwareGroupTable.tsx:118-138` and `components/vulnerabilities/VulnerabilityTable.tsx:111-150`, verified in code.
- Cost: B. Size: M.
- Fix: `SortableTh`, sorted on the server. Filed: . Fixed: .
- Belongs to: F4h.

### F8. The search field has no label, and the list cannot be filtered by organization, site or device group.
- Rule: 6. Mark: Partial.
- Evidence: `components/vulnerabilities/VulnFilterBar.tsx:71-78` and `:79-128`, verified in code.
- Cost: B. Size: M.
- Fix: the shared filter bar. Filed: . Fixed: .
- Belongs to: F4h.

### F9. With all organizations in view, a row does not say how many of them are affected.
- Rule: 10. Mark: Partial.
- Evidence: `components/vulnerabilities/SoftwareGroupTable.tsx:119-137`; the drawer names the organization per device (`components/vulnerabilities/CveDrawer.tsx:266`), verified in code.
- Cost: B. Size: M.
- Fix: a column with the organization, or their number. Filed: . Fixed: .
- Belongs to: this area.

### F10. The status on "By CVE" is shown as a code, in English.
- Rule: 4. Mark: Partial.
- Evidence: `components/vulnerabilities/VulnerabilityTable.tsx:202`, verified in code.
- Cost: C. Size: S.
- Fix: the labels the drawers use (`FindingStatus.tsx`). Filed: . Fixed: .
- Belongs to: this area.

### F11. The message after remediation is English in every language.
- Rule: 4. Mark: Partial.
- Evidence: `lib/api/vulnerabilities.ts:343` and `:352-359`, verified in code.
- Cost: C. Size: S.
- Fix: translated text with the same numbers. Filed: . Fixed: .
- Belongs to: this area.

### F12. The message after remediation does not lead to where the installs wait.
- Rule: 9. Mark: Partial.
- Evidence: `lib/api/vulnerabilities.ts:368-376`, verified in code.
- Cost: C. Size: S.
- Fix: a link to the queued installs. Filed: . Fixed: .
- Belongs to: this area.
