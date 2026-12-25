# `/admin/llm-provider-catalog`: LLM Provider Catalog

- Component: `components/admin/LlmProviderCatalog.tsx`. Type: List.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a real verification of a model.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | not reviewed (OD-R2) | – |
| 2 | Everything named is a link | not reviewed (OD-R2) | – |
| 3 | An object carries its actions | not reviewed (OD-R2) | – |
| 4 | One name per thing | Fail | code |
| 5 | Act on the set you see | not reviewed (OD-R2) | – |
| 6 | One filter language | not reviewed (OD-R2) | – |
| 7 | A view before a page | not reviewed (OD-R2) | – |
| 8 | One action, one dialog | not reviewed (OD-R2) | – |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | not reviewed (OD-R2) | – |
| 11 | One home, reachable by search | not reviewed (OD-R2) | – |
| 12 | State lives in the URL | not reviewed (OD-R2) | – |
| 13 | One skeleton per page type | not reviewed (OD-R2) | – |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. When the catalog cannot be read, the page shows an error and, below it, "No catalog entries yet." and a total of 0 (shared fault 3).

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/LlmProviderCatalog.tsx:183-187`, `:416-419`, `:439-441`, `:504-507`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry instead of the empty text. Filed: . Fixed: .

### F2. A price that is left empty is saved as 0, and 0 is also what every price starts with, so a model can become free without a word.

- Rule: 9. Mark: Fail.
- Evidence: `components/admin/LlmProviderCatalog.tsx:103-117`, `:253-259`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: start empty and refuse to save without a price. Filed: . Fixed: .

### F3. When the server refuses the list of models, nothing says so, and the form for a revision has no model to map.

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/LlmProviderCatalog.tsx:173-182`, `:731`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: a partial-failure notice with Retry. Filed: . Fixed: .

### F4. Prices are typed in cents per million tokens here and in dollars on `/admin/ai-models`, and the price fields have no visible label.

- Rule: 4. Mark: Fail.
- Evidence: `components/admin/LlmProviderCatalog.tsx:744-790`: the names are placeholders, hidden by the 0 already in the field; `locales/en/admin.json:829`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: dollars on both pages, with a label on each field. Filed: . Fixed: .

### F5. The prices of a saved revision are not shown anywhere on the page, so they cannot be checked before Activate.

- Rule: 9. Mark: Partial.
- Evidence: `components/admin/LlmProviderCatalog.tsx:600-671`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: show the prices on the revision. Filed: . Fixed: .

### F6. Delist asks in a browser dialog, and two dialogs are written by hand (shared fault 4).

- Rule: 14. Mark: Fail.
- Evidence: `components/admin/LlmProviderCatalog.tsx:317`, `:690-692`, `:833-835`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` and `Dialog`. Filed: . Fixed: .

### F7. The "platform administrator" panel is written by hand (shared fault 5).

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/LlmProviderCatalog.tsx:382-406`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `AccessDenied`. Filed: . Fixed: .
