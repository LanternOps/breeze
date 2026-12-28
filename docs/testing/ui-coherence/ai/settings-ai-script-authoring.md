# `/settings/ai-script-authoring`: Script authoring

- Component: `components/settings/ScriptAuthoringPage.tsx`. Type: Editor.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the step that confirms who you are, and the card for proposals from outside tools.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a, no list | code |
| 2 | Everything named is a link | n/a, no object is named | code |
| 3 | An object carries its actions | n/a, settings | code |
| 4 | One name per thing | Pass | code |
| 5 | Act on the set you see | n/a, no list | code |
| 6 | One filter language | n/a, no list | code |
| 7 | A view before a page | n/a, no list | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | n/a, no view state | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: `components/settings/ScriptAuthoringPage.tsx:542-546`; no Retry.
- SF2 (rule 15), while it loads, a page or panel is one line of text, a bare spinner, or a table with no rows. Here: `components/settings/ScriptAuthoringPage.tsx:517-523`.
- SF7 (rule 13), the page header or the tabs are written by hand instead of with the shared parts. Here: `components/settings/ScriptAuthoringPage.tsx:532-540`.

## Findings

### F1. When the organization's settings cannot be read, the page asks to select an organization, though one is selected.
- Rule: 15. Mark: Fail.
- Evidence: a failed read leaves the form empty `components/settings/ScriptAuthoringPage.tsx:254-256`; the card then draws the same text as without an organization `components/settings/ScriptAuthoringPage.tsx:665-666`. An error line stands above the cards `components/settings/ScriptAuthoringPage.tsx:542-546`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: an error with Retry in the card. Filed: . Fixed: .

### F2. When the partner's limit cannot be read, the page says only a partner administrator can change it, also to one.
- Rule: 15. Mark: Fail.
- Evidence: the failure takes the right to edit away `components/settings/ScriptAuthoringPage.tsx:269-275`, and the text about rights is then shown `components/settings/ScriptAuthoringPage.tsx:594-600`; no error is shown. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: an error with Retry, and the text about rights only when the server said so. Filed: . Fixed: .

### F3. The card does not say which organization it changes.
- Rule: 10. Mark: Partial.
- Evidence: `components/settings/ScriptAuthoringPage.tsx:655-666`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the organization's name in the title of the card. Filed: . Fixed: .

### F4. Leaving with unsaved edits loses them without a warning.
- Rule: 9. Mark: Partial.
- Evidence: a search for `dirty` and `beforeunload` in `components/settings/ScriptAuthoringPage.tsx` finds nothing. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: ask first, as other settings forms do. Filed: . Fixed: .
