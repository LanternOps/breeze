# `/flows/[id]/edit`: Flow editor

- Component: `components/flows/editor/FlowEditorPage.tsx`. Type: Editor.
- Also covers `/flows/new`, which mounts the same component.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: what each validation message says; how the editor behaves for a flow that is being compared with its job; the trigger fields beyond their mount.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a, one object is edited | code |
| 2 | Everything named is a link | n/a, names appear only in choices | code |
| 3 | An object carries its actions | n/a, an editor | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, no set | code |
| 6 | One filter language | Pass | code |
| 7 | A view before a page | n/a, an editor | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | n/a, opened from the list and the record | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Tabs

One line per tab. The marks above are for the shell and the tabs together.

| Tab | Where it differs |
|---|---|
| Form | Unsaved edits, the owner choice, parameters and choices: F1 to F6. |
| Document | Unsaved edits (F1). A text that is not valid says so and holds Save. |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF3 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/flows/editor/FlowEditorPage.tsx:203-206` and `:232`; no Retry, and nothing is drawn while it loads (`:233`).
- SF4 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: the owner choice does not name the organization (`components/flows/editor/FlowEditorPage.tsx:484`).
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/flows/editor/FlowEditorPage.tsx:466-471`.

## Findings

### F1. Leaving the page with unsaved edits loses them without a warning.
- Rule: 9. Mark: Partial.
- Evidence: the page knows that it has edits (`components/flows/editor/FlowEditorPage.tsx:248`) and its back link leaves at once (`:462-464`); a search for `beforeunload`, `useUnsaved` and `useRegisterDirtyForm` in `components/flows` finds nothing, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `useUnsavedGuard` (`components/settings/partnerSettings/useUnsavedGuard.ts:12`), fed by `edited` (`components/flows/editor/FlowEditorPage.tsx:160`), because a new flow always counts as changed. The guard asks in a browser window; see F6 of [`/scripts/[id]`](scripts-id.md). Filed: . Fixed: .

### F2. With all organizations in view, a new flow for one organization cannot be saved: the page has no choice of organization.
- Rule: 10. Mark: Partial.
- Evidence: this concerns people with more than one organization; the owner choice says "This organization only" (`components/flows/editor/FlowEditorPage.tsx:479-490`), and without a selected organization none is sent (`:221-225`); the server then refuses it (`apps/api/src/services/aiToolWriteOrg.ts:89-91`) and the page shows the server's own words (`components/flows/editor/FlowEditorPage.tsx:602-603`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: an organization choice beside the owner, or `OrgRequiredGate`. Filed: . Fixed: .

### F3. The parameters of a script are typed by hand as names and values; the form does not show which ones the script has.
- Rule: 9. Mark: Partial.
- Evidence: `components/flows/editor/ActionsSection.tsx:224-256`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: list the parameters of the chosen script, as the run dialog does. Filed: . Fixed: .

### F4. Giving a parameter the name of another one removes a row, and Add can empty a parameter that is already there.
- Rule: 9. Mark: Partial.
- Evidence: the rows are kept by name (`components/flows/editor/ActionsSection.tsx:237-238`); Add names the new row by the number of rows (`:250`), so after PARAM1 is removed it writes an empty PARAM2 over the old one, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: keep the rows as a list and mark the double name. Filed: . Fixed: .

### F5. When the channels cannot be read, the form also says to add a notification channel, as if there were none.
- Rule: 15. Mark: Partial.
- Evidence: `components/flows/editor/OnFailureSection.tsx:77`, beside the error at `components/flows/editor/FlowFormView.tsx:106`, which has no Retry, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: show the "no channels" line only after a good read, and add Retry to the error. Filed: . Fixed: .

### F6. On an enabled flow, the chosen devices are shown as program text.
- Rule: 4. Mark: Partial.
- Evidence: `components/flows/editor/TargetSection.tsx:141-142`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: show the target in words, or the selector in its disabled state. Filed: . Fixed: .

### F7. The page to create a flow is titled "New automation"; the page it then opens calls it a flow.
- Rule: 4. Mark: Partial.
- Evidence: `components/flows/editor/FlowEditorPage.tsx:467-468`; the text is in `locales/en/flows.json:817`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: "New flow", from the glossary. Filed: . Fixed: .

### F8. The tabs are written by hand.
- Rule: 13. Mark: Partial.
- Evidence: `components/flows/editor/FlowEditorPage.tsx:511-525`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `OverflowTabs`. Filed: . Fixed: .
