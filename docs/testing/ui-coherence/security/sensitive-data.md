# `/sensitive-data`: Sensitive Data

- Component: `components/sensitiveData/SensitiveDataPage.tsx`. Type: Overview.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: a real scan and a real removal on a device; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF3 (rule 4), SF5 (rule 12), SF6 (rule 5), SF7 (rule 10), SF8 (rule 13).

## Tabs

| Tab | Where it differs |
|---|---|
| Dashboard | Charts count closed findings too (F5). |
| Findings | Says that the search covers only the loaded page. The device is plain text (F2). |
| Scans | The newest 50, without a word (F6). A scan opens nothing (F13). |
| Policies | The only tab with a named owner. The form opens in the page. |

## Findings

### F1. After a removal the dialog says "Remediation initiated successfully." in green, also when some or all findings failed; the number that failed stands below it, without a reason.
- Rule: 9. Mark: Fail.
- Evidence: `components/sensitiveData/RemediationModal.tsx:275-306`; the server returns the failed ones with a 200 or 202 (`apps/api/src/routes/sensitiveData.ts:1105-1111`), verified in code.
- Cost: A. Size: S.
- Fix: say what was queued and what failed, by finding, and turn the box red when nothing went through. Filed: . Fixed: .
- Belongs to: this area.

### F2. The device of a finding is plain text, and so is the device of a scan.
- Rule: 2. Mark: Fail.
- Evidence: `components/sensitiveData/FindingsTab.tsx:299`; `components/sensitiveData/ScansTab.tsx:146`, verified in code.
- Cost: A. Size: S.
- Fix: `DeviceCell`. Filed: . Fixed: .
- Belongs to: this area.

### F3. An organization that was never scanned reads "No findings match the current filters.", the same as a clean one.
- Rule: 15. Mark: Fail.
- Evidence: `components/sensitiveData/FindingsTab.tsx:256-262`, verified in code.
- Cost: A. Size: S.
- Fix: separate texts for never scanned, clean and filtered; the CVE page has them. Filed: . Fixed: .
- Belongs to: S1.

### F4. Secure delete asks for an approval token and does not say where to get one.
- Rule: 9. Mark: Fail.
- Evidence: `components/sensitiveData/RemediationModal.tsx:226-251`, verified in code.
- Cost: A. Size: M.
- Fix: say who gives it, or ask for the approval in the dialog. Filed: . Fixed: .
- Belongs to: needs a spec.

### F5. The charts count every finding there ever was, closed ones too, beside a tile that counts open ones.
- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/sensitiveData.ts:857-859`; the titles at `components/sensitiveData/DashboardTab.tsx:201-202`, verified in code.
- Cost: B. Size: S.
- Fix: count open findings, or say "all time". Filed: . Fixed: .
- Belongs to: this area.

### F6. The Scans tab shows the newest 50 and does not say so.
- Rule: 15. Mark: Fail.
- Evidence: `components/sensitiveData/ScansTab.tsx:41`; the server's limit is at `apps/api/src/routes/sensitiveData.ts:583`, verified in code.
- Cost: B. Size: S.
- Fix: pages or load more. Filed: . Fixed: .
- Belongs to: this area.

### F7. The "Found" column shows when a file was last seen.
- Rule: 4. Mark: Partial.
- Evidence: `components/sensitiveData/FindingsTab.tsx:244` and `:301`, verified in code.
- Cost: B. Size: S.
- Fix: name it "Last seen". Filed: . Fixed: .
- Belongs to: this area.

### F8. Any scan without an end time reads "Running...", also one that failed.
- Rule: 15. Mark: Fail.
- Evidence: `components/sensitiveData/ScansTab.tsx:77`, verified in code.
- Cost: B. Size: S.
- Fix: go by the status. Filed: . Fixed: .
- Belongs to: this area.

### F9. Closing the dialog with its cross after a removal leaves the old list.
- Rule: 9. Mark: Fail.
- Evidence: `components/sensitiveData/RemediationModal.tsx:94-113`, verified in code.
- Cost: B. Size: S.
- Fix: reload after any close. Filed: . Fixed: .
- Belongs to: this area.

### F10. Starting a scan gives no message.
- Rule: 9. Mark: Fail.
- Evidence: `components/sensitiveData/CreateScanModal.tsx:88-104` and `components/sensitiveData/ScansTab.tsx:70-73`, verified in code.
- Cost: B. Size: S.
- Fix: `runAction` with a success message. Filed: . Fixed: .
- Belongs to: this area.

### F11. When policies cannot be read, the scan dialog shows an empty choice.
- Rule: 15. Mark: Fail.
- Evidence: `components/sensitiveData/CreateScanModal.tsx:34-43`, verified in code.
- Cost: B. Size: S.
- Fix: the error with Retry in the dialog. Filed: . Fixed: .
- Belongs to: S1.

### F12. A finding's device has no menu, so Connect or Run script means finding the device again.
- Rule: 3. Mark: Partial.
- Evidence: `components/sensitiveData/FindingsTab.tsx:299`, verified in code.
- Cost: B. Size: S.
- Fix: comes with `DeviceCell`. Filed: . Fixed: .
- Belongs to: this area.

### F13. A scan cannot be opened: not its findings, not the reason it failed.
- Rule: 2. Mark: Fail.
- Evidence: `components/sensitiveData/ScansTab.tsx:146-152`; the server has a scan's detail (`apps/api/src/routes/sensitiveData.ts:632`), verified in code.
- Cost: B. Size: M.
- Fix: open the findings of the scan. Filed: . Fixed: .
- Belongs to: this area.

### F14. The search on Findings looks only through the loaded page.
- Rule: 6. Mark: Partial.
- Evidence: `components/sensitiveData/FindingsTab.tsx:114-124`; the page says so at `:339-347`, verified in code.
- Cost: B. Size: M.
- Fix: search on the server. Filed: . Fixed: .
- Belongs to: this area.

### F15. Scan policies are made here, while the page itself points to configuration policies for the same subject.
- Rule: 11. Mark: Partial.
- Evidence: `components/sensitiveData/PoliciesTab.tsx:285-293`, verified in code.
- Cost: B. Size: M.
- Fix: one home for the setting. Filed: . Fixed: .
- Belongs to: needs a spec.

### F16. Switching a policy on or off gives no message.
- Rule: 9. Mark: Fail.
- Evidence: `components/sensitiveData/PoliciesTab.tsx:252-270`, verified in code.
- Cost: C. Size: S.
- Fix: a success message. Filed: . Fixed: .
- Belongs to: this area.
