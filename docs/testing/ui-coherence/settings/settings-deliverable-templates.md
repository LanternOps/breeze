# `/settings/deliverable-templates`: Deliverable templates

- Component: `components/settings/DeliverableTemplatesPage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, applying a set to a contract, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no counts and no action on several rows) | code |
| 6 | One filter language | n/a (no search and no filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). `components/settings/DeliverableTemplatesPage.tsx:399-415`.
- 2, hand-written overlays (rule 14). Create and edit, and delete. `components/settings/DeliverableTemplatesPage.tsx:712-718,803-815`.
- 6, an error without Retry (rule 15). `components/settings/DeliverableTemplatesPage.tsx:417-420`.
- 8, no access shown as a failed load (rule 15). `components/settings/DeliverableTemplatesPage.tsx:417-420`.
- 9, state that is not in the address (rule 12). An open set. `components/settings/DeliverableTemplatesPage.tsx:427-431`.
- 10, rows without their organization (rule 10). `components/settings/DeliverableTemplatesPage.tsx:431-441`.
- 12, no sorting, no pages (rule 13). No search either. `components/settings/DeliverableTemplatesPage.tsx:427-431`.
- 13, buttons the server refuses (rule 9). The deliverables inside a partner-wide set; the buttons of the set itself are hidden correctly. `components/settings/DeliverableTemplatesPage.tsx:443,479-498`; `apps/api/src/services/deliverableTemplateService.ts:273,308,544`.
- 15, "This organization only" without a picker (rule 10). `components/settings/DeliverableTemplatesPage.tsx:238-250`; `apps/api/src/services/deliverableTemplateService.ts:186-196`.

## Findings

### F1. A deliverable's checklist template shows "None" when that template was switched off or the list failed to load (shared fault 7).

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/DeliverableTemplatesPage.tsx:170-188,645-664`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: keep the stored template as an option, marked inactive, and show the error. Filed: . Fixed: .

### F2. Emptying "lead days" or "grace days" saves 7 and 14, and says the deliverable was saved.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/DeliverableTemplatesPage.tsx:104-110,342-363`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: ask for a number. Filed: . Fixed: .

### F3. A deliverable is deleted from a set on one click.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/DeliverableTemplatesPage.tsx:379-392,489-497`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog`. Filed: . Fixed: .

### F4. An empty page has a sentence but no button.

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/DeliverableTemplatesPage.tsx:421-425`. Verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `EmptyState` with "New set". Filed: . Fixed: .

### F5. The same switch is called "Artifact required" here and "Evidence required before marking delivered" on the deliverable itself.

- Rule: 4. Mark: Partial.
- Evidence: `locales/en/deliverables.json:65,215`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: one label. Filed: . Fixed: .
