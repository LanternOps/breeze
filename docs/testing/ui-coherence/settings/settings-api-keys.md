# `/settings/api-keys`: API keys

- Component: `components/settings/ApiKeysPage.tsx`, `components/settings/ApiKeyList.tsx`, `components/settings/ApiKeyForm.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a call with a real key, the read-only role, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no counts to follow and no action on several rows) | code |
| 6 | One filter language | n/a (one search field and one status filter) | code |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). `components/settings/ApiKeysPage.tsx:258-273`.
- 2, hand-written overlays (rule 14). Create, new key, details, rotate and revoke. `components/settings/ApiKeyForm.tsx:285`; `components/settings/ApiKeysPage.tsx:315,423,455`.
- 4, dates in the browser's format (rule 4). `components/settings/ApiKeyList.tsx:70-81`.
- 5, english text or stored codes (rule 4). "Never", "None", the messages of the form and the status in the details. `components/settings/ApiKeyList.tsx:70-81`; `components/settings/ApiKeysPage.tsx:326-368`.
- 8, no access shown as a failed load (rule 15). `components/settings/ApiKeysPage.tsx:51-57,242-254`.
- 9, state that is not in the address (rule 12). Page, search, status and open key. `components/settings/ApiKeyList.tsx:86-104`.
- 11, names that are plain text (rule 2). `components/settings/ApiKeyList.tsx:176-200`.
- 14, not found by common words (rule 11). The entry has no description; "token" finds nothing here. `lib/settingsCatalog.ts:88`; `lib/settingsSearch.ts:35-38`.

## Findings

### F1. Most of the scopes that can be given to a key open nothing: "Run scripts on devices", "View and download reports", alerts and users have no address that takes a key, and "Create, update and delete devices" only writes custom fields.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/ApiKeyForm.tsx:15-32`; `apps/api/src/routes/mcpServer.ts:388-393,504-508`; `apps/api/src/routes/devices/customFieldValues.ts:98-118`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: offer only the scopes that work and say what they do. Filed: . Fixed: .

### F2. Search, status filter and "50 of 50 keys" cover only the page on screen; a key on page 2 gives "No API keys found".

- Rule: 13. Mark: Partial.
- Evidence: `components/settings/ApiKeyList.tsx:86-112,152-174`; `components/settings/ApiKeysPage.tsx:48-64`; `apps/api/src/routes/apiKeys.ts:276-296,355-372`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: search on the server and show the real total. Filed: . Fixed: .

### F3. With all organizations selected, neither the list nor the details say which customer a key belongs to, though the API sends it; the wrong customer's key can be revoked (shared fault 10).

- Rule: 10. Mark: Partial.
- Evidence: `components/settings/ApiKeyList.tsx:10-30,137-150`; `apps/api/src/routes/apiKeys.ts:376-390`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: an Organization column with `EntityLink`. Filed: . Fixed: .

### F4. An expired key keeps reading "Active" until somebody tries to use it.

- Rule: 15. Mark: Partial.
- Evidence: `components/settings/ApiKeyList.tsx:214-222`; `apps/api/src/middleware/apiKeyAuth.ts:191-201`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: derive the status from the expiry date. Filed: . Fixed: .

### F5. When copying a new key fails, nothing is said, though the key is shown only once.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/ApiKeyForm.tsx:70-80`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a message, and keep the key selectable. Filed: . Fixed: .

### F6. Who created a key is not shown, though the API sends it.

- Rule: 7. Mark: Partial.
- Evidence: `apps/api/src/routes/apiKeys.ts:376-390`; `components/settings/ApiKeysPage.tsx:326-368`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a line in the details. Filed: . Fixed: .

### F7. Leaving the rate limit empty means 1000 an hour, and the form does not say so.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/ApiKeyForm.tsx:366-390`; `apps/api/src/routes/apiKeys.ts:290-296`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: show the default in the field. Filed: . Fixed: .

### F8. After a rotate the window says "Your new API key has been created".

- Rule: 4. Mark: Partial.
- Evidence: `components/settings/ApiKeysPage.tsx:188-192,484-488`; `components/settings/ApiKeyForm.tsx:98-101`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a sentence for rotate. Filed: . Fixed: .
