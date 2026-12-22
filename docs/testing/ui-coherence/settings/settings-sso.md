# `/settings/sso`: Single sign-on

- Component: `components/settings/SsoProvidersPage.tsx`, `components/settings/SsoProviderList.tsx`, `components/settings/SsoProviderForm.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: a sign-in with a provider, the page in a browser, the sign-in part of the API in full, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no counts to follow and no action on several rows) | code |
| 6 | One filter language | n/a (one search field and one status filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). `components/settings/SsoProvidersPage.tsx:550-565`.
- 2, hand-written overlays (rule 14). Add and edit, delete, the test result and the lock-out question. `components/settings/SsoProvidersPage.tsx:606,678,714,823`.
- 4, dates in the browser's format (rule 4). `components/settings/SsoProviderList.tsx:62-65`.
- 5, english text or stored codes (rule 4). "Must be a valid URL". `components/settings/SsoProviderForm.tsx:20-24`.
- 6, an error without Retry (rule 15). When only a part of the list fails. `components/settings/SsoProvidersPage.tsx:567-571`.
- 7, a failed read drawn as empty (rule 15). When the roles or the presets cannot be read, the stored default role reads "Select a role..." and the presets are missing. `components/settings/SsoProvidersPage.tsx:153-175`; `components/settings/SsoProviderForm.tsx:601-607`.
- 8, no access shown as a failed load (rule 15). `components/settings/SsoProvidersPage.tsx:534-546`.
- 9, state that is not in the address (rule 12). `components/settings/SsoProviderList.tsx:88-104`.
- 10, rows without their organization (rule 10). The API list does not return the organization either. `components/settings/SsoProviderList.tsx:116-206`; `apps/api/src/routes/sso.ts:1054-1068`.
- 11, names that are plain text (rule 2). `components/settings/SsoProviderList.tsx:180-206`.
- 12, no sorting, no pages (rule 13). `components/settings/SsoProviderList.tsx:116-140`.
- 14, not found by common words (rule 11). The entry is named "SSO"; "single sign-on" does not find it. `lib/settingsCatalog.ts:85`; `lib/settingsSearch.ts:35-38`.

## Findings

### F1. With all organizations selected, the providers of customers are not read, and the page says "No SSO providers configured" or lists only the partner-wide ones, without a word.

- Rule: 10. Mark: Fail.
- Evidence: `components/settings/SsoProvidersPage.tsx:100-116`; `apps/api/src/routes/sso.ts:1049-1070`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: say that one organization must be chosen to see its providers. Filed: . Fixed: .

### F2. A partner-wide provider offers "Auto-provision users", ticked, and a default role, but neither has any effect: a person without an account is told an invitation is needed.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/SsoProviderForm.tsx:575-612`; `apps/api/src/routes/sso.ts:4035-4040,4230-4236`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: hide both for a partner-wide provider and say that people must be invited. Filed: . Fixed: .

### F3. When the details of a provider cannot be read, Edit still opens, as an empty form with default values, and Save writes them over the stored settings.

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/SsoProvidersPage.tsx:177-188,209-214`; `components/settings/SsoProviderForm.tsx:200-222`; `apps/api/src/routes/sso.ts:1488-1496`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: do not open the form; an error with Retry. Filed: . Fixed: .

### F4. "Test Connection" while editing tests the saved provider, not what was typed, and closing the result throws the unsaved changes away.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/SsoProvidersPage.tsx:338-367,785-800`; `apps/api/src/routes/sso.ts:2025-2064`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: show the result inside the form and say what was tested. Filed: . Fixed: .

### F5. The test answers "Connection successful. Provider configuration is valid" though it only reads the issuer's public document; client id, secret and callback address are not tried.

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/SsoProvidersPage.tsx:739-743`; `apps/api/src/routes/sso.ts:2045-2082`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: "Issuer reached; sign-in not tested". Filed: . Fixed: .

### F6. While editing a partner-wide provider, its stored default role is missing from the list, which offers a customer's roles instead; the server refuses those.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/SsoProvidersPage.tsx:639-660`; `components/settings/SsoProviderForm.tsx:238-243`; `apps/api/src/routes/sso.ts:1371-1381`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: pass the owner to the form. Filed: . Fixed: .

### F7. "Test Connection" while adding a provider does nothing when clicked.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/SsoProvidersPage.tsx:636`; `components/settings/SsoProviderForm.tsx:700-710`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: hide it, or disable it with "save first". Filed: . Fixed: .

### F8. "Groups attribute", explained as "Used for group-based role mapping", is saved, but no sign-in uses it.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/SsoProviderForm.tsx:558-571`; `apps/api/src/services/sso.ts:893-896`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: remove the field. Filed: . Fixed: .
