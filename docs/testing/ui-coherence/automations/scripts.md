# `/scripts`: Scripts

- Component: `components/scripts/ScriptsPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the device group side of the run dialog beyond its fields; an import with scripts that need a decision; which roles see which button.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Pass | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | n/a, this is the home list | code |
| 8 | One action, one dialog | Fail | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Pass | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 8), "Advanced filters" in the script run dialog does not narrow the device list, and its match count stops at 10. Here: see the area page.
- SF2 (rule 8), a script cannot be scheduled from the dialog that runs it; the technician starts over in Automations. Here: see the area page.
- SF3 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/scripts/ScriptsPage.tsx:335-347`; Retry is there.
- SF6 (rule 4), fixed English words, and names from the code, are shown in every language. Here: a refused device reads as the code's own word (`components/scripts/ScriptExecutionModal.tsx:692`), beside a translated reason.

## Findings

### F1. When the script library cannot be read, it says "No system scripts available".
- Rule: 15. Mark: Partial.
- Evidence: the failure is dropped (`components/scripts/ScriptsPage.tsx:262-272`) and the empty text drawn (`:558-561`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: an error with Retry in the window. Filed: . Fixed: .

### F2. When the scripts to export cannot be read, the export window says there are none, or offers a part of them as if it were all.
- Rule: 15. Mark: Partial.
- Evidence: a failed page ends the read (`components/scripts/ScriptBundleImport.tsx:92-104`); the empty text is at `:186-189`, and Select all takes what was read (`:168-174`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `fetchAllScripts`, which the page itself uses, and an error with Retry. Filed: . Fixed: .

### F3. The site filter of the run dialog offers only the first 50 sites, and is missing when the read fails.
- Rule: 15. Mark: Partial.
- Evidence: `components/scripts/ScriptsPage.tsx:118-128`; the default is 50 (`apps/api/src/routes/orgs.ts:509`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `fetchAllSites`. The execution history has the same read (`components/scripts/ScriptExecutionsPage.tsx:108-118`). Filed: . Fixed: .

### F4. The run dialog starts with online devices only, and tells how many offline ones it leaves out only when no device is left in the list.
- Rule: 9. Mark: Partial.
- Evidence: `components/scripts/ScriptExecutionModal.tsx:87`; the hint is at `:624-641`. An offline device can take a script, which then waits, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: start with all devices, or show how many the filter hides. Filed: . Fixed: .

### F5. A script's runs cannot be opened from its row, and "Last run" is plain text.
- Rule: 3. Mark: Partial.
- Evidence: `components/scripts/scriptListActions.tsx:109-114` and `components/scripts/ScriptList.tsx:343`; the history is reached through the editor, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Execution history in the row menu, and a link on Last run. Filed: . Fixed: .

### F6. The list cannot be filtered by status, organization or last run, and its filters are written by hand.
- Rule: 6. Mark: Partial.
- Evidence: `components/scripts/ScriptList.tsx:115-118` and `:401-474`, verified in code.
- Cost: B. Size: M.
- Belongs to: F4a.
- Fix: the shared filter bar. Filed: . Fixed: .

### F7. Choosing "System" in the origin filter opens the library window instead of filtering.
- Rule: 6. Mark: Partial.
- Evidence: `components/scripts/ScriptList.tsx:458-464`, verified in code.
- Cost: C. Size: S.
- Belongs to: F4a.
- Fix: a button for the library, and no such choice in the filter. Filed: . Fixed: .

### F8. The script name is a button, so it cannot be opened in a new tab.
- Rule: 2. Mark: Partial.
- Evidence: `components/scripts/ScriptList.tsx:231-239`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a link. Filed: . Fixed: .

### F9. The organization has no column of its own; it is a badge beside the name and cannot be sorted.
- Rule: 10. Mark: Partial.
- Evidence: `components/scripts/ScriptList.tsx:240-247`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: an Organization column when all organizations are in view. Filed: . Fixed: .

### F10. A delete waits five seconds in the page; a reload or a closed tab in that time drops it, though the message said "Deleting".
- Rule: 9. Mark: Partial.
- Evidence: `components/scripts/ScriptsPage.tsx:228-253`, verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: send the delete at once and offer to restore, or drop the undo and rely on the confirmation. Filed: . Fixed: .

### F11. An import that wrote nothing, or had errors, ends in a green box with a check mark.
- Rule: 9. Mark: Partial.
- Evidence: `components/scripts/ScriptBundleImport.tsx:570-590`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the warning look when nothing was written or something failed. Filed: . Fixed: .

### F12. The library, export, import and run windows are not in the address.
- Rule: 12. Mark: Partial.
- Evidence: `components/scripts/ScriptsPage.tsx:63`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: keep the open window in the hash. Filed: . Fixed: .

### F13. Three windows are written by hand: library, export and import.
- Rule: 14. Mark: Partial.
- Evidence: `components/scripts/ScriptsPage.tsx:483`, `components/scripts/ScriptBundleImport.tsx:149` and `:382`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `Dialog`. Filed: . Fixed: .

### F14. When the list cannot be read again after a delete, an import or a bulk action, the old list stays without a word.
- Rule: 15. Mark: Partial.
- Evidence: `components/scripts/ScriptsPage.tsx:107-112`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: say that the list may be out of date, with Retry. Filed: . Fixed: .
