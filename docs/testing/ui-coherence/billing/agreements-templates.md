# `/agreements/templates`: Agreement templates

- Component: `components/agreements/TemplatesPage.tsx`. Type: List.
- Marked in code at `613231353701d6a004dae27bce65611850a3dca5`, 2026-12-22. In the app: not run.
- Not looked at: what each role sees; the live behaviour of creating a template.

Includes the create dialog that `/agreements/templates/new` opens. Paths are under `apps/web/src/` unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | n/a: the rule covers devices, assets, tickets and alerts | code |
| 4 | One name per thing | Pass | code |
| 5 | Act on the set you see | n/a: the list has no bulk action | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Fail | code |

## Shared faults

Described once in the [area's inventory](README.md#shared-faults).

- SF1, page headers are written by hand (rule 13): `components/agreements/TemplatesPage.tsx:169-193` and `components/agreements/AgreementsShell.tsx:32-35`.
- SF2, lists, their search box and their filters are written by hand (rules 6 and 13): `components/agreements/TemplatesPage.tsx:216-226`; there is no search, no sort and no filter by owner or status.
- SF3, loading and error states are written by hand, and several have no Retry (rule 15): no Retry at `components/agreements/TemplatesPage.tsx:199-205`.
- SF4, the organization of a row is plain text (rule 2): `components/agreements/TemplatesPage.tsx:252`.
- SF5, when the organization names cannot be read, the Organization column shows something that is not a name (rule 15): `components/agreements/TemplatesPage.tsx:86-89` and `:162-165`.
- SF9, the tab strip is written by hand (rule 13): `components/agreements/AgreementsShell.tsx:36-55`.

## Findings

### F1. Archive takes a template out of use on one click, without asking or saying what uses it, and the app has no way to bring it back.
- Rule: 9. Mark: Fail.
- Evidence: `components/agreements/TemplatesPage.tsx:270-279` and `:148-160`; the template's own page asks and shows the use (`components/agreements/AgreementTemplateEditor.tsx:494-510`); a search for `unarchive` in `lib/api/contractTemplates.ts` finds nothing, and the server only ever sets "archived" (`apps/api/src/services/contractTemplateService.ts:367-370`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: the same question as on the template's page. Filed: . Fixed: .

### F2. When the organizations cannot be read, the create dialog offers an empty choice without an error, so a template for one organization cannot be made.
- Rule: 15. Mark: Fail.
- Evidence: `components/agreements/TemplatesPage.tsx:86-89` and `:367-372`, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: say that the organizations could not be read, with Retry. Filed: . Fixed: .

### F3. The empty list tells the user to add a first template but has no button for it.
- Rule: 15. Mark: Fail.
- Evidence: `components/agreements/TemplatesPage.tsx:206-214`, verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `EmptyState` with "New agreement template". Filed: . Fixed: .

### F4. The create dialog is written by hand; Escape does not close it and the focus stays on the page behind it.
- Rule: 14. Mark: Fail.
- Evidence: `components/agreements/TemplatesPage.tsx:288-295`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: use `Dialog`. Filed: . Fixed: .

### F5. "Show archived" is not in the URL and is off again after a reload or after opening a template and going back.
- Rule: 12. Mark: Fail.
- Evidence: `components/agreements/TemplatesPage.tsx:46` and `:173-182`, verified in code.
- Cost: B. Size: S.
- Belongs to: F4.
- Fix: keep it in the hash. Filed: . Fixed: .
