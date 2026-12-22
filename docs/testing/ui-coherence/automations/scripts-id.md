# `/scripts/[id]`: Script editor

- Component: `components/scripts/ScriptEditPage.tsx`. Type: Editor.
- Also covers `/scripts/new`, which mounts the same component.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the AI panel beside the form; the test run beyond how it starts and shows its result; what the server refuses in a script's text.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a, one object is edited | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, no set | code |
| 6 | One filter language | n/a, no list | code |
| 7 | A view before a page | n/a, an editor | code |
| 8 | One action, one dialog | n/a, the test run is a tool of the editor; the run dialog is marked on `/scripts` | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | n/a, one form without tabs | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF3 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/scripts/ScriptEditPage.tsx:225-246`; Retry is there. The origin panel has none (`components/scripts/ScriptProvenancePanel.tsx:52-60`).
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/scripts/ScriptEditPage.tsx:254-295`.
- SF6 (rule 4), fixed English words, and names from the code, are shown in every language. Here: the category names (`components/scripts/ScriptFormSchema.ts:304-314`).

## Findings

### F1. A change of only the operating systems does not count as an edit: leaving gives no warning, and Test run uses the saved script.
- Rule: 9. Mark: Partial.
- Evidence: `components/scripts/ScriptForm.tsx:465-474` changes the value without marking the form; the warning (`:373-389`) and the test run (`components/scripts/ScriptTestRunner.tsx:406-414`) both look at that mark, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: mark the form as changed, as the other fields do (`components/scripts/ScriptForm.tsx:351`). Filed: . Fixed: .

### F2. A category outside the nine built-in ones is not among the choices, though the list lets a person type any category.
- Rule: 15. Mark: Partial.
- Evidence: `components/scripts/ScriptForm.tsx:716-726` with `components/scripts/ScriptFormSchema.ts:304-314`; the free text is at `components/scripts/scriptListActions.tsx:168-182`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the same field in both places: free text with suggestions. Filed: . Fixed: .

### F3. The page of a script offers no Run on devices and no Delete; the technician goes back to the list.
- Rule: 3. Mark: Partial.
- Evidence: only Duplicate and Execution history (`components/scripts/ScriptEditPage.tsx:275-294`), verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: the actions of the list row in the header. Filed: . Fixed: .

### F4. Earlier versions of a script cannot be seen or compared.
- Rule: 13. Mark: Partial.
- Evidence: the version view exists and is mounted nowhere: a search for `ScriptVersionHistory` finds only its export (`components/scripts/index.ts:19`); the page reads the versions and shows the newest (`components/scripts/ScriptProvenancePanel.tsx:77-78`), verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: link the version view from the panel. Filed: . Fixed: .

### F5. When the tenant variables cannot be read, the list of them is empty and an unknown variable in the script is no longer pointed out.
- Rule: 15. Mark: Partial.
- Evidence: `lib/tenantVariableTokens.ts:57-65`; the check is skipped for an empty list (`components/scripts/ScriptForm.tsx:425-433`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say that the variables could not be read, with Retry. Filed: . Fixed: .

### F6. Leaving with unsaved edits asks in a browser window instead of `ConfirmDialog`.
- Rule: 14. Mark: Partial.
- Evidence: `components/scripts/ScriptForm.tsx:379`, verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: one guard for all editors, on `ConfirmDialog`. Filed: . Fixed: .

### F7. Save is not sent through `runAction`; a refused save is told in a banner above a long form.
- Rule: 9. Mark: Partial.
- Evidence: `components/scripts/ScriptEditPage.tsx:150-162` and `:297-301`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `runAction`. Filed: . Fixed: .

### F8. The person who approved the script is plain text, and an id when the name is missing.
- Rule: 2. Mark: Partial.
- Evidence: `components/scripts/ScriptProvenancePanel.tsx:131-133` and `:156-158`, verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: link the user; `EntityLink` has no kind for a user yet. Filed: . Fixed: .

### F9. When the sessions of the test device cannot be read, the choice of session offers only "any active session", with no word about the failure.
- Rule: 15. Mark: Partial.
- Evidence: `components/scripts/ScriptTestRunner.tsx:305-321`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: say that the sessions could not be read, with Retry. Filed: . Fixed: .
