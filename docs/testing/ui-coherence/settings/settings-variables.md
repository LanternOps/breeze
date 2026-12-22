# `/settings/variables`: Variables

- Component: `components/settings/TenantVariablesPage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, how a script resolves a variable when it runs, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Pass | code |
| 5 | Act on the set you see | n/a (no counts and no action on several rows) | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). `components/settings/TenantVariablesPage.tsx:280-294`.
- 6, an error without Retry (rule 15). `components/settings/TenantVariablesPage.tsx:302-306`.
- 8, no access shown as a failed load (rule 15). `components/settings/TenantVariablesPage.tsx:120-132,302-306`.
- 9, state that is not in the address (rule 12). Search and scope. `components/settings/TenantVariablesPage.tsx:256-278`.
- 11, names that are plain text (rule 2). The organization. `components/settings/TenantVariablesPage.tsx:519-521`.
- 12, no sorting, no pages (rule 13). `components/settings/TenantVariablesPage.tsx:486-496`.
- 13, buttons the server refuses (rule 9). New, Edit and Delete. `components/settings/TenantVariablesPage.tsx:285-294,526-553`; `apps/api/src/routes/tenantVariables.ts:88-92,119-123,154-158`.
- 14, not found by common words (rule 11). The entry has no description. `lib/settingsCatalog.ts:107`; `lib/settingsSearch.ts:35-38`.

## Findings

### F1. When the variables cannot be read, the page shows the error and also "No variables yet"; after changing customer it keeps showing the previous customer's variables (shared fault 7).

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/TenantVariablesPage.tsx:120-132,302-306,470-478`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: clear the rows and show `ErrorState` with Retry. Filed: . Fixed: .

### F2. Delete does not say that scripts use the variable; neither the page nor the server checks it, and the question is only a second click on the same button.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/TenantVariablesPage.tsx:227-250,535-553`; `apps/api/src/services/tenantVariables.ts:423-441`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: `ConfirmDialog` with the scripts that use it. Filed: . Fixed: .

### F3. A variable whose stored value cannot be read shows an empty value, as if it were empty.

- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/services/tenantVariables.ts:89-100`; `components/settings/TenantVariablesPage.tsx:500-510`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "Cannot be read, enter it again". Filed: . Fixed: .

### F4. A customer's value and the value for all organizations with the same key are both listed, and nothing says which one applies.

- Rule: 6. Mark: Partial.
- Evidence: `apps/api/src/services/tenantVariables.ts:264-276`; `components/settings/TenantVariablesPage.tsx:495-523`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a mark "replaced by the organization's value". Filed: . Fixed: .

### F5. Edit opens above the table, out of sight in a long list.

- Rule: 14. Mark: Partial.
- Evidence: `components/settings/TenantVariablesPage.tsx:308-312,526-534`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: `Drawer`. Filed: . Fixed: .

### F6. Editing a plain variable shows an empty Value field although the value is in the list.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/TenantVariablesPage.tsx:32-42,373-389`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: fill it in; keep it empty for secrets. Filed: . Fixed: .
