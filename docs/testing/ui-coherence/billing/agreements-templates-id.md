# `/agreements/templates/[id]`: Agreement template

- Component: `components/agreements/AgreementTemplateEditor.tsx`. Type: Editor.
- Marked in code at `613231353701d6a004dae27bce65611850a3dca5`, 2026-12-22. In the app: not run.
- Not looked at: the inside of the shared text editor; how an uploaded PDF looks in a quote; what each role sees.

Paths are under `apps/web/src/` unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a: the page shows one object | code |
| 2 | Everything named is a link | n/a: the page names no other object | code |
| 3 | An object carries its actions | n/a: the rule covers devices, assets, tickets and alerts | code |
| 4 | One name per thing | Pass | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | n/a: no list to filter | code |
| 7 | A view before a page | n/a: it is an editor | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Fail | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Shared faults

Described once in the [area's inventory](README.md#shared-faults).

- SF1, page headers are written by hand (rule 13): `components/agreements/AgreementTemplateEditor.tsx:273-293`.
- SF3, loading and error states are written by hand, and several have no Retry (rule 15): no Retry at `components/agreements/AgreementTemplateEditor.tsx:260-269`; a template that does not exist, a refused read and a failure show the same text (`:89`).

## Findings

### F1. Leaving the page throws away unsaved agreement text without asking.
- Rule: 14. Mark: Partial.
- Evidence: the page knows that there are unsaved edits (`components/agreements/AgreementTemplateEditor.tsx:157`) and asks for "New version" (`:164-167`), but not for the way back (`:275-282`); a search for `beforeunload` and `useRegisterDirtyForm` in `components/agreements/` finds nothing, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: the same guard as the quote and invoice editors. Filed: . Fixed: .

### F2. The preview shows invented values, such as "Acme Corporation" and "$11,700.00", and does not say that they are examples.
- Rule: 15. Mark: Fail.
- Evidence: `components/agreements/AgreementTemplateEditor.tsx:30-43`, `:248-250` and `:410-415`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: one line above the preview: "Example values". Filed: . Fixed: .

### F3. Older versions and uploaded PDF versions cannot be opened, so nobody can read here what a customer signed under version 1.
- Rule: 13. Mark: Fail.
- Evidence: the rows of the version list are not links (`components/agreements/AgreementTemplateEditor.tsx:356-391`) and the editor shows only the newest written version (`:103-104`); the client can read both (`lib/api/contractTemplates.ts:131-138`), but a search finds no use of it, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: open a version for reading from its row. Filed: . Fixed: .

### F4. The name and the description of a template cannot be changed after it was created.
- Rule: 13. Mark: Fail.
- Evidence: `components/agreements/AgreementTemplateEditor.tsx:283` shows the name as text; `updateContractTemplate` (`lib/api/contractTemplates.ts:99`) is not used anywhere, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: edit both on this page. Filed: . Fixed: .

### F5. Publish puts a version into use for new quotes on one click, without asking.
- Rule: 9. Mark: Fail.
- Evidence: `components/agreements/AgreementTemplateEditor.tsx:374-387` and `:231-246`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: ask, and say what will use the version. Filed: . Fixed: .

### F6. "New version" creates nothing: it empties the editor, so a user who wants to change the current text loses it from view.
- Rule: 9. Mark: Fail.
- Evidence: `components/agreements/AgreementTemplateEditor.tsx:164-171`; every save already makes a new version (`:186-188`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: start from the current text, or call the button "Empty the text". Filed: . Fixed: .

### F7. After saving, publishing or uploading, the whole page turns into a spinner and the place in the text is lost.
- Rule: 15. Mark: Fail.
- Evidence: `components/agreements/AgreementTemplateEditor.tsx:85` and `:252-258`, called at `:205`, `:222` and `:240`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: keep the editor on screen while it reads again. Filed: . Fixed: .

### F8. The page does not say whether the template belongs to one organization or to all of them.
- Rule: 10. Mark: Fail.
- Evidence: `components/agreements/AgreementTemplateEditor.tsx:273-293`; a search for `ownerScope` in the file finds nothing, while the list shows the owner (`components/agreements/TemplatesPage.tsx:243-254`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `ScopeBadge` next to the name. Filed: . Fixed: .

### F9. The counts of quotes and signed agreements that use the template do not open them.
- Rule: 5. Mark: Partial.
- Evidence: `components/agreements/AgreementTemplateEditor.tsx:288-292`, verified in code.
- Cost: B. Size: M.
- Belongs to: F4.
- Fix: link each count to its filtered list; both lists need a filter by template. Filed: . Fixed: .

### F10. The preview is not in the URL: after a reload the page is back in the editor.
- Rule: 12. Mark: Partial.
- Evidence: `components/agreements/AgreementTemplateEditor.tsx:64` and `:401-408`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: keep it in the hash. Filed: . Fixed: .
