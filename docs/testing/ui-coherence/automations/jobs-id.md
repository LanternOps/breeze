# `/jobs/[id]`: Job editor

- Component: `components/automations/AutomationEditPage.tsx`. Type: Editor.
- Also covers `/jobs/new`, which mounts the same component.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: findings below cost A; the page after a save with warnings; the software and device group choices beyond their read.
- Partial and Fail marks without a finding are below cost A. They are not listed, because Jobs are being retired into Flows (#12433).

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a, one object is edited | code |
| 2 | Everything named is a link | n/a, names appear only in choices | code |
| 3 | An object carries its actions | n/a, an editor | code |
| 4 | One name per thing | Pass | code |
| 5 | Act on the set you see | n/a, no set | code |
| 6 | One filter language | Pass | code |
| 7 | A view before a page | n/a, an editor | code |
| 8 | One action, one dialog | n/a, an editor | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | n/a, opened from the list | code |
| 12 | State lives in the URL | n/a, one form without tabs | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Findings

### F1. Saving a scheduled job from another time zone moves the time it runs, whatever was changed.
- Rule: 9. Mark: Fail.
- Evidence: the stored zone is not read (`components/automations/AutomationEditPage.tsx:270`), the save sends the browser's (`:361-369`), and the server runs the job by that zone (`apps/api/src/jobs/automationWorker.ts:239`). The form shows no zone (`components/automations/AutomationForm.tsx:461-516`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: keep the stored zone, and show it beside the schedule. Filed: . Fixed: .

### F2. The script and channel choices offer only the first 50 and are silently empty when the read fails; a script already chosen beyond the first 50 is shown as none.
- Rule: 15. Mark: Partial.
- Evidence: `components/automations/AutomationEditPage.tsx:311-333`; the default is 50 (`apps/api/src/routes/scripts.ts:96`); the choice has no option for a stored script that is missing (`components/automations/ActionsEditor.tsx:134-145`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `loadFlowLookup`, which reads every page and reports a failure. Filed: . Fixed: .

### F3. Leaving the page with unsaved edits loses them without a warning.
- Rule: 9. Mark: Fail.
- Evidence: Cancel and the back link leave at once (`components/automations/AutomationEditPage.tsx:453-455` and `:490-496`); a search for `beforeunload`, `useUnsaved` and `useRegisterDirtyForm` in `components/automations` finds nothing, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `useUnsavedGuard`, as for the [flow editor](flows-id-edit.md). Filed: . Fixed: .

### F4. Saving drops settings that the form does not show: script parameters, the title and text of a notification, the title of an alert, the shell of a command, and every failure channel but the first.
- Rule: 9. Mark: Fail.
- Evidence: the form rebuilds each action from a few fields (`components/automations/AutomationEditPage.tsx:72-116` and `:118-165`) and keeps one channel (`:252-253` and `:396-398`); the server stores the rest (`apps/api/src/services/automationRuntime.ts:684-690`, `:701-707`, `:716-721` and `:731-739`) and replaces the actions as a whole (`apps/api/src/routes/automations.ts:1666`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: carry the fields that the form does not know through the save. Filed: . Fixed: .
