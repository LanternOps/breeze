# `/pam`: Privileged Access

- Component: `components/pam/PamPage.tsx`. Type: Overview.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the second half of the rule form (`PamRuleModal.tsx` from line 420) and the approval form in full; a real elevation on a device; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF3 (rule 4), SF5 (rule 12), SF6 (rule 5), SF7 (rule 10), SF8 (rule 13).

## Tabs

| Tab | Where it differs |
|---|---|
| Overview | Tiles count from the last ten requests (F4). |
| Requests | Opens on Pending; actions answer well. Its filters are not in the address. |
| Rules | Shows a default that was not read (F1). |
| Audit | The end date leaves out the chosen day (F2), and the file is cut (F3). |
| Signer groups | Does not say which rules use a group (F9). |

## Findings

### F1. The Rules tab shows "Require approval" as the default when the setting was not read, which is always so with all organizations in view when there is more than one.
- Rule: 15. Mark: Fail.
- Evidence: the starting value is at `components/pam/PamRulesTab.tsx:72` and a failed read is ignored (`:94-104`); without one organization the server refuses the read (`apps/api/src/routes/pam.ts:1472-1477`), verified in code.
- Cost: A. Size: S.
- Fix: show the setting only after it was read; ask for an organization otherwise. Filed: . Fixed: .
- Belongs to: S1.

### F2. The "To" date of the audit leaves out that whole day.
- Rule: 15. Mark: Fail.
- Evidence: `components/pam/PamAuditTab.tsx:145-146` sends its first moment, and the server stops there (`apps/api/src/routes/pam.ts:305-306`), verified in code.
- Cost: A. Size: S.
- Fix: send the end of the day, as the peripheral log does. Filed: . Fixed: .
- Belongs to: this area.

### F3. The exported audit file stops at 1,000 rows and does not say so.
- Rule: 15. Mark: Fail.
- Evidence: `components/pam/PamAuditTab.tsx:55-56`, `:226` and `:229`, verified in code.
- Cost: A. Size: S.
- Fix: say it in the message and the file, or export on the server. Filed: . Fixed: .
- Belongs to: this area.

### F4. "Recent decisions" counts only among the last ten requests, and "No decided requests yet." appears when those ten are all pending.
- Rule: 15. Mark: Fail.
- Evidence: `components/pam/PamOverviewTab.tsx:50`, `:72-74` and `:242-246`, verified in code.
- Cost: A. Size: S.
- Fix: ask the server for decided requests. Filed: . Fixed: .
- Belongs to: this area.

### F5. When the Overview cannot be read, it shows an error and, below it, zeros and "No active elevations".
- Rule: 15. Mark: Fail.
- Evidence: `components/pam/PamOverviewTab.tsx:118` and `:163-199`, verified in code.
- Cost: A. Size: S.
- Fix: a dash for a number that was not read. Filed: . Fixed: .
- Belongs to: S1.

### F6. An active elevation on the Overview cannot be revoked there.
- Rule: 3. Mark: Partial.
- Evidence: the table at `components/pam/PamOverviewTab.tsx:202-230` has no action, verified in code.
- Cost: B. Size: S.
- Fix: Revoke on the row, with the dialog of the Requests tab. Filed: . Fixed: .
- Belongs to: this area.

### F7. The device of a recent request is plain text, while the table above it links the device.
- Rule: 2. Mark: Partial.
- Evidence: `components/pam/PamOverviewTab.tsx:257`, against `:217`, verified in code.
- Cost: B. Size: S.
- Fix: `DeviceCell`. Filed: . Fixed: .
- Belongs to: this area.

### F8. When organizations or sites cannot be read, their choices in the rule form are empty and nothing says so.
- Rule: 15. Mark: Fail.
- Evidence: `components/pam/PamRuleModal.tsx:224`, `:254` and `:270`, verified in code.
- Cost: B. Size: S.
- Fix: the error with Retry in the form. Filed: . Fixed: #15224.
- Belongs to: S1.

### F9. Deleting a signer group says that rules must be changed first, and does not name them.
- Rule: 9. Mark: Partial.
- Evidence: `components/pam/PamSignerGroupsTab.tsx:246-250`, verified in code.
- Cost: B. Size: M.
- Fix: list the rules, as links. Filed: . Fixed: .
- Belongs to: this area.

### F10. Requests cannot be searched, nor filtered by device, user or organization.
- Rule: 6. Mark: Partial.
- Evidence: `components/pam/PamRequestsTab.tsx:136-138`, verified in code.
- Cost: B. Size: M.
- Fix: the shared filter bar. Filed: . Fixed: .
- Belongs to: this area.

### F11. What a rule looks at is shown as codes, "key=value".
- Rule: 4. Mark: Partial.
- Evidence: `components/pam/PamRulesTab.tsx:40-49`, verified in code.
- Cost: B. Size: M.
- Fix: a sentence per rule. Filed: . Fixed: .
- Belongs to: this area.

### F12. The page says "Offline" when only the live connection is down, though it still refreshes every ten seconds.
- Rule: 4. Mark: Partial.
- Evidence: `components/pam/PamPage.tsx:28`, `:74` and `:113-115`, verified in code.
- Cost: C. Size: S.
- Fix: "Live updates off". Filed: . Fixed: .
- Belongs to: this area.

### F13. A rule shows a site or a signer group as an id when its name could not be read.
- Rule: 4. Mark: Partial.
- Evidence: `components/pam/PamRulesTab.tsx:402`, verified in code.
- Cost: C. Size: S.
- Fix: "Name not available". Filed: . Fixed: .
- Belongs to: this area.
