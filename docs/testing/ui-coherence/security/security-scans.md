# `/security/scans`: IOC Scans

- Component: `components/security/SecurityScansPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: a running scan or sweep on a device; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF3 (rule 4), SF5 (rule 12), SF7 (rule 10), SF8 (rule 13).

## Tabs

| Tab | Where it differs |
|---|---|
| Scans | Shows the scans of all devices by pages (F3, fixed). Its device picker is its own (F5). |
| Threats | The same data as the Threats page (F15). Its filters are not in the address. A device links to its record. |
| Sweeps | Refreshes itself, has Retry and the shared dialog. It reads the newest 50 and does not say so (F6). |

## Findings

### F1. The Threats tab says "N threats match your filters" and counts the rows it loaded, at most 100.
- Rule: 15. Mark: Fail.
- Evidence: `components/security/ThreatList.tsx:89` and `:281-283`, verified in code.
- Cost: A. Size: S.
- Fix: the total from the server, and pages. Filed: . Fixed: .
- Belongs to: F4g.

### F2. A threat can say "No related threats." when there are some: it looks only among 100 threats of all devices.
- Rule: 15. Mark: Fail.
- Evidence: `components/security/ThreatDetail.tsx:93-116` and `:431-434`, verified in code.
- Cost: A. Size: S.
- Fix: ask the server for the threats of this device. Filed: . Fixed: .
- Belongs to: this area.

### F3. The scan history and the running scans come from the first 25 devices only; a scan on any other device never shows.
- Rule: 15. Mark: Fail.
- Evidence: `components/security/SecurityScanManager.tsx:146-151`, ten per device (`:107`); the footer says it shows the latest scans (`:703-708`), verified in code.
- Cost: A. Size: M.
- Fix: one request for the newest scans of all devices. Filed: . Fixed: `GET /security/scans`, by pages, with the running scans complete.
- Belongs to: this area.

### F4. The filter on device in the Threats tab looks only through the loaded rows.
- Rule: 6. Mark: Partial.
- Evidence: `components/security/ThreatList.tsx:131-143`, verified in code.
- Cost: A. Size: M.
- Fix: filter on the server. Filed: . Fixed: .
- Belongs to: F4g.

### F5. On this page a scan can be started only on the first 100 devices; the picker has no search and does not say so.
- Rule: 8. Mark: Partial.
- Evidence: `components/security/SecurityScanManager.tsx:129` and `:453-471`, verified in code.
- Cost: A. Size: M.
- Fix: the shared device picker. Filed: . Fixed: #15224.
- Belongs to: this area.

### F6. The Sweeps tab shows the newest 50 and does not say that there are more.
- Rule: 15. Mark: Fail.
- Evidence: `components/security/sweeps/SweepsPanel.tsx:51`; the total the server sends is not used, verified in code.
- Cost: B. Size: S.
- Fix: load more, with the total. Filed: . Fixed: .
- Belongs to: this area.

### F7. A scan that still waits cannot be cancelled here, though the server and the device's Security tab can do it.
- Rule: 3. Mark: Partial.
- Evidence: `apps/api/src/routes/security/scans.ts:85-107`; a search for `/cancel` in `components/security/SecurityScanManager.tsx` finds nothing, against `components/devices/DeviceSecurityTab.tsx:174-178`, verified in code.
- Cost: B. Size: S.
- Fix: Cancel on a waiting scan. Filed: . Fixed: .
- Belongs to: this area.

### F8. The Scans tab does not refresh itself, and has no Refresh button.
- Rule: 9. Mark: Partial.
- Evidence: `components/security/SecurityScanManager.tsx:146-151` loads once, verified in code.
- Cost: B. Size: S.
- Fix: refresh while a scan runs, as the Sweeps tab does. Filed: . Fixed: .
- Belongs to: this area.

### F9. An open threat is not in the address, so it cannot be shared or reloaded.
- Rule: 12. Mark: Partial.
- Evidence: `components/security/SecurityScansPage.tsx:28-30`, verified in code.
- Cost: B. Size: S.
- Fix: the threat in the hash, or a route of its own. Filed: . Fixed: .
- Belongs to: F4g.

### F10. The device of an active scan and of a threat's detail is plain text.
- Rule: 2. Mark: Fail.
- Evidence: `components/security/SecurityScanManager.tsx:597`; `components/security/ThreatDetail.tsx:398`, verified in code.
- Cost: B. Size: S.
- Fix: `EntityLink`. Filed: . Fixed: .
- Belongs to: this area.

### F11. A related threat cannot be opened.
- Rule: 2. Mark: Fail.
- Evidence: `components/security/ThreatDetail.tsx:436-453`, verified in code.
- Cost: B. Size: S.
- Fix: open it in the same view. Filed: . Fixed: .
- Belongs to: this area.

### F12. Every threat offers Quarantine, Restore and Remove, whatever its state.
- Rule: 9. Mark: Partial.
- Evidence: `components/security/ThreatDetail.tsx:317-349`, verified in code.
- Cost: B. Size: S.
- Fix: offer only what fits the state. Filed: . Fixed: .
- Belongs to: this area.

### F13. Sweeps are cancelled, one or all, without a confirmation.
- Rule: 9. Mark: Partial.
- Evidence: `components/security/sweeps/SweepsPanel.tsx:169-179` and `:269-278`, verified in code.
- Cost: B. Size: S.
- Fix: `ConfirmDialog` for Cancel all. Filed: . Fixed: .
- Belongs to: this area.

### F14. Why a device was skipped in a sweep shows only on hover, as a code.
- Rule: 4. Mark: Partial.
- Evidence: `components/security/sweeps/SweepsPanel.tsx:256`, verified in code.
- Cost: B. Size: S.
- Fix: translated reasons in the row. Filed: . Fixed: .
- Belongs to: this area.

### F15. The Threats tab is the Threats page a second time.
- Rule: 7. Mark: Partial.
- Evidence: both read `/security/threats` (`components/security/ThreatList.tsx:89-94`, `components/security/VulnerabilitiesPage.tsx:117`), verified in code.
- Cost: B. Size: M.
- Fix: one home for the list; the tab becomes a link. Filed: . Fixed: .
- Belongs to: needs a spec.

### F16. The number of threats a sweep found, and its rule sets, are plain text.
- Rule: 5. Mark: Fail.
- Evidence: `components/security/sweeps/SweepsPanel.tsx:215-223` and `:260`, verified in code.
- Cost: B. Size: M.
- Fix: link the count to those threats, the name to the rule set. Filed: . Fixed: .
- Belongs to: this area.

### F17. Threats are listed by three pages, each with its own columns and actions.
- Rule: 1. Mark: Partial.
- Evidence: `components/security/ThreatList.tsx:407-432`, `components/security/VulnerabilitiesPage.tsx:416-449` and `components/security/S1ThreatList.tsx:344-365`, verified in code.
- Cost: B. Size: L.
- Fix: one threat list with a source filter. Filed: . Fixed: .
- Belongs to: needs a spec.
