# `/admin/ai-models`: AI Models

- Component: `components/admin/AiModels.tsx`. Type: List.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a real discovery, how the numbers of the prompt variants are made.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | not reviewed (OD-R2) | – |
| 2 | Everything named is a link | not reviewed (OD-R2) | – |
| 3 | An object carries its actions | not reviewed (OD-R2) | – |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | not reviewed (OD-R2) | – |
| 6 | One filter language | not reviewed (OD-R2) | – |
| 7 | A view before a page | not reviewed (OD-R2) | – |
| 8 | One action, one dialog | not reviewed (OD-R2) | – |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | not reviewed (OD-R2) | – |
| 11 | One home, reachable by search | not reviewed (OD-R2) | – |
| 12 | State lives in the URL | not reviewed (OD-R2) | – |
| 13 | One skeleton per page type | not reviewed (OD-R2) | – |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. When the models cannot be read, the page shows an error and, below it, that there are no models yet (shared fault 3). The only button starts a new discovery; it does not read the list again.

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/AiModels.tsx:188-192`, `:218-233`, `:316-329`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry instead of the empty text. Filed: . Fixed: .

### F2. The hint on "Platform default" says that the choice is only recorded for later; it is already in use.

- Rule: 9. Mark: Fail.
- Evidence: `locales/en/admin.json:855`, drawn at `components/admin/AiModels.tsx:562-564`; `apps/api/src/services/aiModels/registryBootstrap.ts:128-150` picks this row, and on a self-hosted system after `ANTHROPIC_MODEL`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say what the default does today. Filed: . Fixed: .

### F3. "Model refresh queued." is the last the user hears: the list does not update, and no button reads it again; new models appear after a reload of the browser or after saving a model.

- Rule: 9. Mark: Partial.
- Evidence: `components/admin/AiModels.tsx:218-233`; `fetchModels` runs at opening (`:195-197`) and after a save (`:275`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: read the list again when the refresh ends, or offer a button that does. Filed: . Fixed: .

### F4. A failed read of the prompt variants has no Retry (shared fault 3).

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/PromptVariantsCard.tsx:50-51`. Verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry. Filed: . Fixed: .

### F5. Prices have a format of their own, and the effort levels are raw codes (shared fault 6).

- Rule: 4. Mark: Partial.
- Evidence: `components/admin/AiModels.tsx:145-149`, `:472`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `lib/i18n/format.ts` and translation keys. Filed: . Fixed: .

### F6. "Offered" is switched off for the default model without saying why; the "default" box beside it does say.

- Rule: 9. Mark: Partial.
- Evidence: `components/admin/AiModels.tsx:538-549`, `:562-564`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the same hint on both. Filed: . Fixed: .

### F7. A large price change is confirmed in a panel inside the drawer, not in `ConfirmDialog`.

- Rule: 14. Mark: Partial.
- Evidence: `components/admin/AiModels.tsx:568-594`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` with the list of changes. Filed: . Fixed: .

### F8. The "platform administrator" text is written by hand and has no title (shared fault 5).

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/AiModels.tsx:284-290`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `AccessDenied`. Filed: . Fixed: .
