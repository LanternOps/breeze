# `/settings/custom-fields`: Custom fields

- Component: `components/settings/CustomFieldsPage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the steps of the import wizard, how a script writes a field, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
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

- 1, a hand-written page header (rule 13). `components/settings/CustomFieldsPage.tsx:398-424`.
- 2, hand-written overlays (rule 14). Create and edit, delete, and the import. `components/settings/CustomFieldsPage.tsx:588,906`; `components/devices/RmmCustomFieldImport.tsx:44-49`.
- 5, english text or stored codes (rule 4). The table shows stored words such as "Boolean" and "Macos"; the translated names exist. `components/settings/CustomFieldsPage.tsx:22-34,514-516,541-548`.
- 6, an error without Retry (rule 15). `components/settings/CustomFieldsPage.tsx:426-431`.
- 8, no access shown as a failed load (rule 15). `components/settings/CustomFieldsPage.tsx:426-431`.
- 9, state that is not in the address (rule 12). Search, type and open field. `components/settings/CustomFieldsPage.tsx:92-117`.
- 11, names that are plain text (rule 2). The organization of a field. `components/settings/CustomFieldsPage.tsx:501-507`.
- 12, no sorting, no pages (rule 13). `components/settings/CustomFieldsPage.tsx:480-492`.
- 14, not found by common words (rule 11). "UDF" finds nothing (scenario S10). `lib/settingsCatalog.ts:106`; `lib/settingsSearch.ts:35-38`.

## Findings

### F1. With all organizations open, choosing "This organization only" creates the field for every organization, and says it was created.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/CustomFieldsPage.tsx:315-322,344-346,652-668`; `apps/api/src/routes/customFields.ts:190-210`; `stores/orgStore.ts:210`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: ask for the organization when none is open. Filed: . Fixed: .

### F2. When the fields cannot be read, the page shows the error and also "No custom fields defined yet." (shared fault 7).

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/CustomFieldsPage.tsx:104-110,426-431,459-477`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: only the error, with Retry. Filed: . Fixed: .

### F3. Minimum length and pattern are saved but never checked, and "Required" only adds a mark; a value that breaks them is accepted.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/CustomFieldsPage.tsx:297-301,328`; `components/devices/DeviceInfoTab.tsx:904-930,1698-1703`; `apps/api/src/services/customFields/validateValue.ts:58-104`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: check them in the shared value check, or remove the fields. Filed: . Fixed: .

### F4. Every letter typed in the search replaces the whole page with a spinner, and the search box loses the cursor.

- Rule: 6. Mark: Partial.
- Evidence: `components/settings/CustomFieldsPage.tsx:92-117,388-394`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: filter what is already loaded. Filed: . Fixed: .

### F5. Choices of a dropdown with an empty label or value are dropped without a word, and two empty rows pass the check for "at least 2 choices".

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/CustomFieldsPage.tsx:278-292`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: count the filled rows. Filed: . Fixed: .

### F6. The page calls the same thing "custom attributes" and "custom fields".

- Rule: 4. Mark: Partial.
- Evidence: `locales/en/settings.json:7800`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: "Custom field" throughout. Filed: . Fixed: .
