# `/scripts/[id]/executions`: Execution history

- Component: `components/scripts/ScriptExecutionsPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the run dialog, which is marked on [`/scripts`](scripts.md); how long a run may wait for a device before it expires.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Fail | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | n/a, a list inside the script, opened from the editor | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Fail | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 8), "Advanced filters" in the script run dialog does not narrow the device list, and its match count stops at 10. Here: the dialog behind Run script (`components/scripts/ScriptExecutionsPage.tsx:361-371`).
- SF2 (rule 8), a script cannot be scheduled from the dialog that runs it; the technician starts over in Automations. Here: the same dialog.
- SF3 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/scripts/ScriptExecutionsPage.tsx:247-268`; Retry is there only when the script and the runs are both missing. When only the script fails, the title stays on the loading text (`:292`) and Run script is gone (`:296-305`).
- SF4 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: the table hides it (`components/scripts/ExecutionHistory.tsx:425`), though a script for all organizations runs on devices of many.
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/scripts/ScriptExecutionsPage.tsx:280-306`.
- SF6 (rule 4), fixed English words, and names from the code, are shown in every language. Here: the category (`components/scripts/ScriptExecutionsPage.tsx:323`).

## Findings

### F1. The details window says "No output" for a run that has output: when the read fails, while it loads, and when the run was still going as the window opened.
- Rule: 15. Mark: Fail.
- Evidence: the output is read once, on opening, and a failed read is dropped (`components/scripts/ScriptExecutionsPage.tsx:157-176`); the later reads of the list bring the new status without output (`:96-100`); the empty text is at `components/scripts/ExecutionDetails.tsx:157-158`, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: read the details again when the run ends, with a loading state and an error with Retry in the output area. Filed: . Fixed: .

### F2. The page holds the newest 50 runs and counts them as all; search, filters and sorting look only in those.
- Rule: 13. Mark: Fail.
- Evidence: the request names no page (`components/scripts/ScriptExecutionsPage.tsx:80-90`); the default is 50 (`apps/api/src/routes/scripts.ts:96`) and the total comes back unused (`:1633-1638`); the count is of the loaded rows (`components/scripts/ExecutionHistory.tsx:353-355`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: `ObjectList` with pages, status and search on the server. Filed: . Fixed: .

### F3. When the runs cannot be read, the page shows an error line and, below it, a table that says no executions were found. There is no Retry.
- Rule: 15. Mark: Fail.
- Evidence: `components/scripts/ScriptExecutionsPage.tsx:308-312` and `:340-346`; the empty text is at `components/scripts/ExecutionHistory.tsx:404-409`, verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: the shared error state in place of the table. Filed: . Fixed: .

### F4. The reason a run failed is not shown, though the server sends it.
- Rule: 15. Mark: Fail.
- Evidence: a search for `errorMessage` in `components/scripts/ExecutionDetails.tsx` finds nothing; the list answer has it (`apps/api/src/routes/scripts.ts:1653`), and the test run shows it (`components/scripts/ScriptTestRunner.tsx:667-668`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: show it above the output. Filed: . Fixed: .

### F5. A date filter hides the runs that still wait for their device.
- Rule: 6. Mark: Partial.
- Evidence: `components/scripts/ExecutionHistory.tsx:240-247`; a waiting run has no start time, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: filter by the time the run was created. Filed: . Fixed: .

### F6. A run that waits for its device does not update by itself; the page reads again only while one is running or stopping.
- Rule: 9. Mark: Partial.
- Evidence: `components/scripts/ScriptExecutionsPage.tsx:130-140`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: count waiting runs too. Filed: . Fixed: .

### F7. Run again is only inside the details window, not on the row.
- Rule: 3. Mark: Partial.
- Evidence: the row has Stop and Details (`components/scripts/ExecutionHistory.tsx:471-504`); Run again is at `components/scripts/ExecutionDetails.tsx:442-452`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the row menu with Run again, Stop and Details. Filed: . Fixed: .

### F8. Runs cannot be selected, so a run started on many devices by mistake is stopped one row at a time.
- Rule: 5. Mark: Partial.
- Evidence: the table has no selection (`components/scripts/ExecutionHistory.tsx:359-402`), verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: `ObjectList` with Stop as a bulk action. Filed: . Fixed: .

### F9. Search, filters, sorting, page and the open run are lost on reload and are not in a shared link.
- Rule: 12. Mark: Fail.
- Evidence: `components/scripts/ExecutionHistory.tsx:182-187` and `components/scripts/ScriptExecutionsPage.tsx:48`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: `ObjectList`, with the open run in the hash. Filed: . Fixed: .

### F10. A run without an exit code can show an empty red mark.
- Rule: 15. Mark: Fail.
- Evidence: the test lets an empty value through (`components/scripts/ExecutionHistory.tsx:458-466`, `components/scripts/ExecutionDetails.tsx:384-392`); the column can be empty (`apps/api/src/db/schema/scripts.ts:258`), verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: treat empty as missing and show the dash. Filed: . Fixed: .

### F11. The runs of a script and the runs of a device are drawn by two different tables.
- Rule: 1. Mark: Partial.
- Evidence: `components/scripts/ExecutionHistory.tsx:359` and `components/devices/DeviceScriptHistory.tsx:743` and `:831`, verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: one list of runs, with the device or the script as the first column. Filed: . Fixed: .

### F12. The device in the details window is plain text and its hostname; in the list it is a link with its display name.
- Rule: 2. Mark: Partial.
- Evidence: `components/scripts/ExecutionDetails.tsx:358` against `components/scripts/ExecutionHistory.tsx:423-426`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `EntityLink`. Filed: . Fixed: .

### F13. The details window is written by hand.
- Rule: 14. Mark: Partial.
- Evidence: `components/scripts/ExecutionDetails.tsx:296`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `Drawer`. Filed: . Fixed: .

### F14. After a run that some devices refused, the page moves on at once, so the refusals may go unread; on `/scripts` the dialog stays for that.
- Rule: 9. Mark: Partial.
- Evidence: `components/scripts/ScriptExecutionsPage.tsx:214-230` against `components/scripts/ScriptsPage.tsx:212`. That the dialog closes was not seen in the app, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the check that `/scripts` uses. Filed: . Fixed: .
