# `/security/vulnerabilities`: Threats

- Component: `components/security/VulnerabilitiesPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: a real quarantine on a device; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Fail | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a: no overlay | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF3 (rule 4), SF4 (rule 11), SF5 (rule 12), SF6 (rule 5), SF7 (rule 10).

## Findings

### F1. Quarantine and Remove give no message when they succeed; the rows stay Active, because the action only waits for the device.
- Rule: 9. Mark: Fail.
- Evidence: `components/security/VulnerabilitiesPage.tsx:153-173`; the server only queues (`apps/api/src/routes/security/helpers.ts:1054-1102`), verified in code.
- Cost: A. Size: S.
- Fix: `runAction` with "queued", as the Threats tab of IOC Scans already says. Filed: . Fixed: .
- Belongs to: this area.

### F2. Rows stay selected after a filter or a page change, so an action also hits threats that are no longer in view.
- Rule: 5. Mark: Fail.
- Evidence: `components/security/VulnerabilitiesPage.tsx:97` and `:177-185`; the filters change the list without clearing it (`:314-318`), verified in code.
- Cost: A. Size: S.
- Fix: the shared list selection. Filed: . Fixed: .
- Belongs to: F4g.

### F3. A threat cannot be opened: its name is plain text, though a threat view exists under IOC Scans.
- Rule: 2. Mark: Fail.
- Evidence: `components/security/VulnerabilitiesPage.tsx:477`; the view is `components/security/ThreatDetail.tsx`, verified in code.
- Cost: A. Size: M.
- Fix: link to one threat view with an address of its own. Filed: . Fixed: #15224.
- Belongs to: this area.

### F4. When one of several actions fails, the rest are not tried, and the message does not say which went through.
- Rule: 9. Mark: Fail.
- Evidence: `components/security/VulnerabilitiesPage.tsx:156-171`, verified in code.
- Cost: B. Size: S.
- Fix: try all, and report done and failed. Filed: . Fixed: .
- Belongs to: this area.

### F5. Critical, Active and Quarantined count only what the filters leave, so with "Active" chosen Quarantined reads 0.
- Rule: 5. Mark: Fail.
- Evidence: `apps/api/src/routes/security/threats.ts:85-90`, drawn at `components/security/VulnerabilitiesPage.tsx:257-281`, verified in code.
- Cost: B. Size: S.
- Fix: count before the status filter. Filed: . Fixed: .
- Belongs to: this area.

### F6. Choosing a severity drops the status that a link had put in the address.
- Rule: 12. Mark: Fail.
- Evidence: `components/security/VulnerabilitiesPage.tsx:314-318`, verified in code.
- Cost: B. Size: S.
- Fix: one hash for all filters. Filed: . Fixed: .
- Belongs to: F4g.

### F7. Remove runs without a confirmation, while other destructive actions ask.
- Rule: 8. Mark: Partial.
- Evidence: `components/security/VulnerabilitiesPage.tsx:153-173`, verified in code.
- Cost: B. Size: S.
- Fix: `ConfirmDialog` with the number of threats. Filed: . Fixed: .
- Belongs to: this area.

### F8. The Threats tab of IOC Scans shows the same threats from the same request.
- Rule: 7. Mark: Fail.
- Evidence: both read `/security/threats` (`components/security/VulnerabilitiesPage.tsx:117`, `components/security/ThreatList.tsx:89-94`), verified in code.
- Cost: B. Size: M.
- Fix: one home for the list; the tab becomes a link. Filed: . Fixed: .
- Belongs to: needs a spec.

### F9. The list cannot be sorted.
- Rule: 13. Mark: Partial.
- Evidence: `components/security/VulnerabilitiesPage.tsx:416-449`, verified in code.
- Cost: B. Size: M.
- Fix: `SortableTh`, sorted on the server. Filed: . Fixed: .
- Belongs to: F4g.

### F10. The device column links to the device, and the row has no menu for the threat or the device.
- Rule: 3. Mark: Partial.
- Evidence: `components/security/VulnerabilitiesPage.tsx:473-490` ends without an action cell, verified in code.
- Cost: B. Size: M.
- Fix: the actions of the threat on the row. Filed: . Fixed: .
- Belongs to: this area.

### F11. The filters are drawn on the page and cannot find threats by date; that the search also takes a device name is not said.
- Rule: 6. Mark: Partial.
- Evidence: `components/security/VulnerabilitiesPage.tsx:303-360`; the search at `apps/api/src/routes/security/threats.ts:69-78`, verified in code.
- Cost: B. Size: M.
- Fix: the shared filter bar. Filed: . Fixed: .
- Belongs to: F4g.

### F12. Threats are listed by three pages, each with its own columns and actions.
- Rule: 1. Mark: Partial.
- Evidence: `components/security/VulnerabilitiesPage.tsx:416-449`, `components/security/ThreatList.tsx:407-432` and `components/security/S1ThreatList.tsx:344-365`, verified in code.
- Cost: B. Size: L.
- Fix: one threat list with a source filter. Filed: . Fixed: .
- Belongs to: needs a spec.

### F13. The address says vulnerabilities and the page says Threats; Vulnerabilities is another page.
- Rule: 4. Mark: Partial.
- Evidence: the route `/security/vulnerabilities` against `/vulnerabilities`; the glossary names both, verified in code.
- Cost: C. Size: M.
- Fix: move it to `/security/threats` and redirect. Filed: . Fixed: .
- Belongs to: this area.
