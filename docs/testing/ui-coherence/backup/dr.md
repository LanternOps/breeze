# `/dr`: Disaster Recovery

- Component: `components/dr/DRDashboard.tsx`. Type: List.
- Marked in code at `613231353701d6a004dae27bce65611850a3dca5`, 2026-12-22. In the app: not run.
- Not looked at: a real execution; what each role sees; the page in use, which is behind a feature switch.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a: no action on many plans or runs, no tiles | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF2 (rule 15), SF3 (rule 4), SF4 (rule 13), SF5 (rule 13), SF6 (rule 9), SF7 (rule 12), SF9 (rule 2).

## Tabs

| Tab | Where it differs |
|---|---|
| Plans (opens first) | Create, edit and execute. F1, F2, F6 to F10, F15, F19, F20. |
| Executions | Refreshes itself while something runs, and opens the execution view. F3 to F5, F11 to F14, F17, F18. |

## Findings

### F1. When saving a new plan fails half-way, the form is gone and saving again makes a second plan.
- Rule: 15. Mark: Fail.
- Evidence: `components/dr/DRPlanEditor.tsx:441-443` reports the partial save, the dashboard reads everything again (`components/dr/DRDashboard.tsx:411-413`), its loading return (`:212-221`) removes the editor (`:400-414`), and it comes back empty for a new plan (`components/dr/DRPlanEditor.tsx:205-213`). The message about the partial save is lost with it. The tests cover the editor without the dashboard, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: Refresh the list without the full-page spinner, and let the editor go on with the plan that was created. Filed: . Fixed: .

### F2. Emptying a description, an RPO or RTO target, a dependency or a duration is not saved, though the message says "Recovery plan saved."
- Rule: 9. Mark: Fail.
- Evidence: The form sends nothing for an empty field (`components/dr/DRPlanEditor.tsx:331-333`, `:375-379`), the API changes only what is sent (`apps/api/src/routes/dr.ts:381-384`, `:529-532`), and the message follows at `components/dr/DRPlanEditor.tsx:434-437`. The plan's schema accepts no empty value for the targets (`apps/api/src/routes/backup/schemas.ts:773-779`); the group's does, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: Send null for an emptied field, and accept null for the plan's targets. Filed: . Fixed: .

### F3. An execution shows groups and devices that were not part of it, with the status of the run: a group added later reads "completed" in an old one.
- Rule: 15. Mark: Fail.
- Evidence: The groups come from the plan as it is now (`apps/api/src/routes/dr.ts:736-742`); a group without a result takes the status of the run (`components/dr/DRExecutionView.tsx:232-238`), a device that of its group (`:262`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: Draw the groups that were stored with the execution, and "not part of this run" for anything else. Filed: . Fixed: .

### F4. After an abort, the group that was under way goes on with a spinner and "running".
- Rule: 15. Mark: Fail.
- Evidence: Only the status of the run is changed (`apps/api/src/routes/dr.ts:792-796`), and a finished run is not worked on again (`apps/api/src/services/drExecutionService.ts:1623`); the view draws the group's stored status (`components/dr/DRExecutionView.tsx:229-230`, `:505`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: Draw a group that is unfinished in an aborted run as stopped, and say that work already sent to a device may go on. Filed: . Fixed: .

### F5. Opening a second execution shows the first one until the new one is read, and keeps it when that read fails.
- Rule: 15. Mark: Fail.
- Evidence: `components/dr/DRExecutionView.tsx:176-195` does not clear the one before; `:436-441` shows loading only when there is none, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: Clear it when another one is opened. Filed: . Fixed: .

### F6. When a plan cannot be read, the editor shows the plan that was opened before it, under an error, and Save can be on.
- Rule: 15. Mark: Fail.
- Evidence: `components/dr/DRPlanEditor.tsx:188-219` leaves the old values; the error is at `:489-496`, the form below it at `:503`, the button at `:651`. Saving then writes the first plan's name and targets to the second (`:337-345`), verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: The error state with Retry in place of the form. Filed: . Fixed: .

### F7. After a failed read the page says "No recovery plans yet" and "No DR executions have been launched yet".
- Rule: 15. Mark: Fail.
- Evidence: `components/dr/DRDashboard.tsx:258-262` with `:300-304` and `:363-367`, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: The error state with Retry in place of the table. Filed: . Fixed: .

### F8. A plan whose details could not be read shows 0 groups.
- Rule: 15. Mark: Fail.
- Evidence: `components/dr/DRDashboard.tsx:143` and `:315`, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: A dash; better, the count in the list's own answer. Filed: . Fixed: .

### F9. A failover starts with the same single click as a rehearsal.
- Rule: 9. Mark: Fail.
- Evidence: `components/dr/DRDashboard.tsx:451-528`: the type is one of three cards and the button always reads "Start execution", verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: For a failover or failback, a second step that names the plan and the number of devices, and the type on the button. Filed: . Fixed: .

### F10. Execute is offered on an archived plan and then refused.
- Rule: 9. Mark: Fail.
- Evidence: `components/dr/DRDashboard.tsx:329-338`, `apps/api/src/routes/dr.ts:601-603`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Disable it and say why, or leave it out. Filed: . Fixed: .

### F11. Cancelling the recovery of one device asks nothing, while aborting the run does.
- Rule: 9. Mark: Fail.
- Evidence: `components/dr/DRExecutionView.tsx:597-607`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` that names the device. Filed: . Fixed: .

### F12. Only the newest 100 executions are listed, and the page does not say so.
- Rule: 15. Mark: Fail.
- Evidence: `components/dr/DRDashboard.tsx:162`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Say "newest 100" until there are pages. Filed: . Fixed: .

### F13. When the automatic refresh of an execution list fails, nothing says that the page has stopped updating.
- Rule: 15. Mark: Fail.
- Evidence: `components/dr/DRDashboard.tsx:190-196`: the failure is not caught, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "Last updated" with a warning after a failed read. Filed: . Fixed: .

### F14. "Initiated by" shows 8 characters of an id.
- Rule: 2. Mark: Partial.
- Evidence: `components/dr/DRDashboard.tsx:378`, `components/dr/DRExecutionView.tsx:471`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: The person's name. Filed: . Fixed: .

### F15. A plan cannot be deleted, and archiving it is hidden in the status field of the edit form.
- Rule: 3. Mark: Partial.
- Evidence: The row has Edit and Execute (`components/dr/DRDashboard.tsx:317-340`); status at `components/dr/DRPlanEditor.tsx:566-580`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Archive as an action on the row; decide whether Delete is wanted. Filed: . Fixed: .

### F16. "bare metal" and "bmr" lead here, but the tools for it are on the Recovery Bootstrap tab of Backup.
- Rule: 11. Mark: Partial.
- Evidence: `lib/paletteIndex.ts:70`; this page only has a rebuild step inside a plan group (`components/dr/DRPlanGroupCard.tsx:303-307`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Send the words to both places. Filed: . Fixed: .

### F17. The open execution is not in the address, so a run cannot be shared or found again after a reload.
- Rule: 12. Mark: Partial.
- Evidence: `components/dr/DRDashboard.tsx:126-129`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: The id of the execution in the hash. Filed: . Fixed: .

### F18. Neither list can be searched or filtered, not even executions by plan or by status.
- Rule: 6. Mark: Partial.
- Evidence: `components/dr/DRDashboard.tsx:286-398`; the API takes both (`apps/api/src/routes/backup/schemas.ts:803-807`), verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: `ObjectList` with status and plan as filters. Filed: . Fixed: .

### F19. The plan editor, with a list of groups that each have several fields, is in a dialog.
- Rule: 14. Mark: Partial.
- Evidence: `components/dr/DRPlanEditor.tsx:467`; the group's fields at `components/dr/DRPlanGroupCard.tsx:203-301`, verified in code.
- Cost: B. Size: L.
- Belongs to: needs a spec.
- Fix: A page of its own, by the rule for forms of more than about ten fields. Filed: . Fixed: .

### F20. When an execution cannot be started, the reason that stays is drawn on the page behind the open dialog.
- Rule: 9. Mark: Fail.
- Evidence: `components/dr/DRDashboard.tsx:516` and `:258`; it is also a short message on top, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: Draw it in the dialog. Filed: . Fixed: .

### F21. A status is shown as the server's word, and an archived plan is drawn in red.
- Rule: 4. Mark: Partial.
- Evidence: `components/dr/DRDashboard.tsx:80-97`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: Translated labels, and a neutral look for archived. Filed: . Fixed: .
