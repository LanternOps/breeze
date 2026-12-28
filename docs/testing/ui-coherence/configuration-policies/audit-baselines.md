# `/audit-baselines`: Audit Baselines

- Component: `components/auditBaselines/AuditBaselinesPage.tsx`. Type: Overview.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the read-only role, the agent side of an evaluation.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `agent/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Fail | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | n/a (baselines and approvals are a workflow, not one row per device) | code |
| 8 | One action, one dialog | n/a (applying is started on the record) | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Dashboard | Four numbers and a table per baseline: F6, F7, F8. |
| Baselines | The list, with the form in a dialog: F1, F2, F4, F10, F11. |
| Approvals | The approvals table that the record also uses: F3, F5, F9. |

## Findings

### F1. Deleting a baseline never works: the page asks to confirm, and the server has no such action.

- Rule: 9. Mark: Fail.
- Evidence: `components/auditBaselines/BaselineList.tsx:54-73,233-240` sends `DELETE /audit-baselines/:id`; `apps/api/src/routes/auditBaselines.ts` registers only `get` and `post` routes (:154, :194, :360, :460, :533, :658, :758, :924), verified in code. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: add the delete route, or remove the button until it exists. Filed: . Fixed: .

### F2. The Active switch changes more than it says: it puts a changed template baseline back to the template settings, and for a custom baseline it is always refused.

- Rule: 9. Mark: Fail.
- Evidence: `components/auditBaselines/BaselineList.tsx:75-98` sends no `settings`; `apps/api/src/routes/auditBaselines.ts:213-220,254-264` fills in the template for a named profile and answers "settings are required for custom profile" for a custom one. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: send the stored settings with the switch, or let the API keep them when the field is absent. Filed: . Fixed: .

### F3. Execute, Approve and Reject say nothing when they work, and Execute does not report devices that were skipped or failed.

- Rule: 9. Mark: Fail.
- Evidence: `components/auditBaselines/BaselineApplyTab.tsx:178-228`: no `runAction`, no message, the answer is not read; the API returns `queued`, `failed` and `skipped` (`apps/api/src/routes/auditBaselines.ts:1143-1150`). Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `runAction` with the three counts; `ConfirmDialog` before Execute. Filed: . Fixed: .

### F4. Making one baseline active switches off the other active baseline of the same system without saying so.

- Rule: 9. Mark: Fail.
- Evidence: `apps/api/src/routes/auditBaselines.ts:239-252`; the switch says only Active or Inactive (`components/auditBaselines/BaselineList.tsx:199-218`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say it in a confirmation, and name the baseline that goes off. Filed: . Fixed: .

### F5. When the approvals cannot be read, the tab shows an error and, below it, that there are no requests (shared fault 3).

- Rule: 15. Mark: Fail.
- Evidence: `components/auditBaselines/BaselineApplyTab.tsx:109-112,233-239,412-422`; no Retry. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` instead of the empty text. Filed: . Fixed: #15225.

### F6. "Devices Evaluated" counts each device once per baseline, so a device with two baselines is two devices.

- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/auditBaselines.ts:396-408,447-448`; `components/auditBaselines/ComplianceDashboard.tsx:125-126,155`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: count distinct devices, or name the number "Results". Filed: . Fixed: .

### F7. None of the numbers opens the devices it counts, and there is no list of failing devices anywhere (shared fault 5).

- Rule: 5. Mark: Fail.
- Evidence: `components/auditBaselines/ComplianceDashboard.tsx:126,138-143,155,209`; `components/auditBaselines/BaselineApplyTab.tsx:510`; see F1 of `/audit-baselines/[id]`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: link each number to the list of the record's Compliance tab. Filed: . Fixed: .

### F8. With no results the dashboard says so, but offers nothing to click, and an empty baselines list is one line of text.

- Rule: 15. Mark: Fail.
- Evidence: `components/auditBaselines/ComplianceDashboard.tsx:100-109`; `components/auditBaselines/BaselineList.tsx:166-171`. Verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `EmptyState` with "New baseline". Filed: . Fixed: #15225.

### F9. With all organizations in view, no table says whose baseline or request it is (shared fault 7).

- Rule: 10. Mark: Fail.
- Evidence: `components/auditBaselines/BaselineList.tsx:155-163`; `components/auditBaselines/ComplianceDashboard.tsx:179-187`; `components/auditBaselines/BaselineApplyTab.tsx:428-438`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: an Organization column while `useOrgScope` is on all organizations. Filed: . Fixed: .

### F10. With all organizations in view, a new baseline is refused only after the form is filled in.

- Rule: 10. Mark: Fail.
- Evidence: `components/auditBaselines/BaselineFormModal.tsx:89-90` sends no organization; `apps/api/src/routes/auditBaselines.ts:209-211` needs one. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: an organization field in the form, or `OrgRequiredGate` before it. Filed: . Fixed: .

### F11. The form keeps old settings: after a change of system or profile, the JSON typed for the previous choice is still sent.

- Rule: 9. Mark: Fail.
- Evidence: `components/auditBaselines/BaselineFormModal.tsx:60-74,91`; the settings are one text box of raw JSON (:204-225). Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: clear the settings on a change, and offer fields for the known settings. Filed: . Fixed: .

### F12. Baselines and approvals cannot be searched, filtered or sorted.

- Rule: 6. Mark: Fail.
- Evidence: `components/auditBaselines/BaselineList.tsx:154-247`; `components/auditBaselines/BaselineApplyTab.tsx:425-440`. Verified in code.
- Cost: B. Size: M.
- Belongs to: F1 to F4.
- Fix: `FilterBar` and `SortableTh`. Filed: . Fixed: .

### F13. The page has two names: "Compliance Baselines" in the sidebar, "Audit Baselines" as its title.

- Rule: 4. Mark: Fail.
- Evidence: `components/layout/Sidebar.tsx:448`; `components/auditBaselines/AuditBaselinesPage.tsx:33`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: one name in both places, added to the glossary. Filed: . Fixed: .

### F14. The date column uses a format written in the component (shared fault 6).

- Rule: 4. Mark: Fail.
- Evidence: `components/auditBaselines/BaselineList.tsx:221`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `formatDateTime`. Filed: . Fixed: .

### F15. The tabs, such as Approvals, cannot be found by search.

- Rule: 11. Mark: Partial.
- Evidence: `lib/paletteIndex.ts:67` knows only the page. Verified in code.
- Cost: C. Size: M.
- Belongs to: needs a spec.
- Fix: page tabs in the palette. Filed: . Fixed: .

### F16. The header and the tables are written by hand (shared faults 1 and 4).

- Rule: 13. Mark: Partial.
- Evidence: `components/auditBaselines/AuditBaselinesPage.tsx:32-37`; `components/auditBaselines/BaselineList.tsx:154-247`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `PageHeader`, `ObjectList`. Filed: . Fixed: .

### F17. The delete question is an overlay written by hand (shared fault 4).

- Rule: 14. Mark: Partial.
- Evidence: `components/auditBaselines/BaselineList.tsx:261-296`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog`. Filed: . Fixed: .
