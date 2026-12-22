# `/audit-baselines/[id]`: one audit baseline

- Component: `components/auditBaselines/BaselineDetailPage.tsx`. Type: Record.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the read-only role, the agent side of an apply. `BaselineFormModal` and the approvals table are shared with `/audit-baselines` and are marked there.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `agent/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Fail | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | n/a (no list to filter; the device picker is the shared `DeviceOptionPicker`) | code |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | n/a (a baseline is applied through one form; its approvals table is shared) | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Overview | Name, system, profile, status and settings, with the only Edit button. Marks as the page. |
| Compliance | Device results are missing: F1, F2. |
| Apply | Select, preview and request an approval, then the approvals table of `/audit-baselines`: F4, F5. For macOS and Linux it says that applying works on Windows only. |

## Findings

### F1. The Compliance tab says how many devices fail but never which: under "Device Results" there is one sentence and no list.

- Rule: 1. Mark: Fail.
- Evidence: `components/auditBaselines/BaselineComplianceTab.tsx:131-159`. The sentence sends the user to the Devices page for the details, and no device page shows them: a search for `audit-baselines` in `apps/web/src` finds, outside this feature, only the sidebar, the palette, the scope table and a style rule of the layout. The API has the answer per device (`GET /audit-baselines/devices/:deviceId`). Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: list the failing devices with `DeviceListView`, plus a score column. Filed: . Fixed: .

### F2. The All, Compliant and Non-Compliant buttons change nothing.

- Rule: 9. Mark: Fail.
- Evidence: `components/auditBaselines/BaselineComplianceTab.tsx:41,135-149`: `filter` is read only to colour the button. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: filter the list of F1, or remove the buttons until it exists. Filed: . Fixed: .

### F3. The compliant and non-compliant numbers do not open the devices they count (shared fault 5).

- Rule: 5. Mark: Fail.
- Evidence: `components/auditBaselines/BaselineComplianceTab.tsx:125-158`, plain text. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: link each number to the filtered list of F1. Filed: . Fixed: .

### F4. The steps "Preview" and "Requested" look like buttons, but a click on them does nothing; earlier requests of this baseline cannot be opened from its record.

- Rule: 9. Mark: Fail.
- Evidence: `components/auditBaselines/BaselineApplyTab.tsx:262-286`: only `select` has an effect. The approvals of the baseline are read on every visit (:96-118) and drawn only after a new request (:399). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: draw the steps as text, and show the requests of this baseline on the tab. Filed: . Fixed: .

### F5. Approve, reject and execute give no message when they work.

- Rule: 9. Mark: Fail.
- Evidence: `components/auditBaselines/BaselineApplyTab.tsx:178-228`: plain requests, not `runAction`; see F3 of `/audit-baselines`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `runAction` with a success message. Filed: . Fixed: .

### F6. The open tab is lost on reload and is not in a shared link.

- Rule: 12. Mark: Fail.
- Evidence: `components/auditBaselines/BaselineDetailPage.tsx:29,131`: `useState`. Verified in code.
- Cost: B. Size: S.
- Belongs to: C1 to C4.
- Fix: `useHashTab`, as `components/auditBaselines/AuditBaselinesPage.tsx:23` does. Filed: . Fixed: .

### F7. The record does not say whose baseline it is, and with another organization selected in the header it reads "not found".

- Rule: 10. Mark: Fail.
- Evidence: `components/auditBaselines/BaselineDetailPage.tsx:101-122` shows no organization; :39-44 reads the list for the organization in the header and searches in it. Verified in code.
- Cost: B. Size: M.
- Belongs to: C1 to C4.
- Fix: read the one baseline by its id, and show its organization with `ScopeBadge`. Filed: . Fixed: .

### F8. The header has no actions; Edit, which also holds Active, is inside the Overview tab.

- Rule: 3. Mark: Partial.
- Evidence: `components/auditBaselines/BaselineDetailPage.tsx:101-122`; `components/auditBaselines/BaselineOverviewTab.tsx:27-37`; `components/auditBaselines/BaselineFormModal.tsx:188-202`. Verified in code.
- Cost: B. Size: S.
- Belongs to: C1 to C4.
- Fix: the record header with Edit as the primary action. Filed: . Fixed: .

### F9. No access and a server fault look the same, and a baseline that does not exist also offers "Try again"; the approvals on the Apply tab have shared fault 3.

- Rule: 15. Mark: Partial.
- Evidence: `components/auditBaselines/BaselineDetailPage.tsx:40,44,70-91`; `components/auditBaselines/BaselineApplyTab.tsx:109-112,399,412-422`. Verified in code.
- Cost: C. Size: S.
- Belongs to: C1 to C4.
- Fix: the record states of the shared shell. Filed: . Fixed: .

### F10. "Which devices drift from this baseline" cannot be asked on the Devices list or saved as a device group.

- Rule: 7. Mark: Partial.
- Evidence: searched `auditBaseline` and `audit_baseline` in `components/filters/`: nothing found. Verified in code.
- Cost: B. Size: L.
- Belongs to: needs a spec.
- Fix: a device filter on the baseline result. Filed: . Fixed: .

### F11. The tabs of the record cannot be found by search.

- Rule: 11. Mark: Partial.
- Evidence: `lib/paletteIndex.ts:67` knows only the list page. Verified in code.
- Cost: C. Size: M.
- Belongs to: C1 to C4.
- Fix: register record tabs with the palette. Filed: . Fixed: .

### F12. The header shows the stored codes for system and profile, while the tab below shows their names.

- Rule: 4. Mark: Partial.
- Evidence: `components/auditBaselines/BaselineDetailPage.tsx:117-119`; `components/auditBaselines/BaselineOverviewTab.tsx:46-56`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: use the names of the Overview tab. Filed: . Fixed: .

### F13. The record header is written by hand (shared fault 1).

- Rule: 13. Mark: Partial.
- Evidence: `components/auditBaselines/BaselineDetailPage.tsx:101-122`. Verified in code.
- Cost: C. Size: S.
- Belongs to: C1 to C4.
- Fix: the shared record shell. Filed: . Fixed: .
