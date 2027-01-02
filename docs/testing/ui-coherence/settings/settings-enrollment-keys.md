# `/settings/enrollment-keys`: Enrollment keys

- Component: `components/settings/EnrollmentKeyManager.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a real enrollment, the public routes for installers and short links, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | n/a (one switch, no search and no filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). `components/settings/EnrollmentKeyManager.tsx:649-684`.
- 2, hand-written overlays (rule 14). Create, delete and the installer window. `components/settings/EnrollmentKeyManager.tsx:988,1141`; `components/settings/InstallerDownloadDialog.tsx:69`.
- 9, state that is not in the address (rule 12). The page and "Hide expired". `components/settings/EnrollmentKeyManager.tsx:717-726,960-984`.
- 10, rows without their organization (rule 10). Keys with the same name can be told apart only by a site name. `components/settings/EnrollmentKeyManager.tsx:741-770`; `apps/api/src/routes/enrollmentKeys.ts:1128-1144`.
- 11, names that are plain text (rule 2). The site of a key. `components/settings/EnrollmentKeyManager.tsx:764-770`.
- 12, no sorting, no pages (rule 13). No search and no total either. `components/settings/EnrollmentKeyManager.tsx:741-753`.
- 13, buttons the server refuses (rule 9). Create, Rotate, Delete, Delete expired and Download. `components/settings/EnrollmentKeyManager.tsx:670,727,894-948`; `apps/api/src/routes/enrollmentKeys.ts:1384-1390,1684-1692`.
- 14, not found by common words (rule 11). The entry has no description; "installer" finds nothing. `lib/settingsCatalog.ts:103`; `lib/settingsSearch.ts:35-38`.

## Findings

### F1. "Delete expired" deletes the expired keys of every customer the person can reach, also when one customer is selected and only its keys are listed; the question does not say so, and it cannot be undone. Only keys behind a working installer link are kept.

- Rule: 5. Mark: Fail.
- Evidence: `components/settings/EnrollmentKeyManager.tsx:470-482,1185-1200`; `apps/api/src/routes/enrollmentKeys.ts:1128-1134,1712-1719,1740-1755`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: follow the selected customer, and name the customer or their number in the question. Filed: . Fixed: .

### F2. Rotating an expired key hands out a new key that has already expired; the page then says "Save this enrollment key now".

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/EnrollmentKeyManager.tsx:440-455,688-700,934-941`; `apps/api/src/routes/enrollmentKeys.ts:1876-1884`; `apps/api/src/routes/agents/enrollment.ts:156-160,204-208`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: ask for a new expiry date. Filed: . Fixed: .

### F3. The question before a rotate does not say that installers already made but not used stop working, that the short link changes and that the use count returns to 0.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/EnrollmentKeyManager.tsx:1178-1190`; `apps/api/src/routes/enrollmentKeys.ts:1885-1902,1910-1939`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: name the three effects. Filed: . Fixed: .

### F4. Deleting the last key on the last page shows "No enrollment keys found. Create one to get started." while earlier pages still hold keys.

- Rule: 15. Mark: Partial.
- Evidence: `components/settings/EnrollmentKeyManager.tsx:193-200,410-425,755-760`; `apps/api/src/routes/enrollmentKeys.ts:1255-1287`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: go back one page. Filed: . Fixed: .

### F5. The form shows product defaults as "(org default)" when the defaults of that organization were not read.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/EnrollmentKeyManager.tsx:126-133,1085-1112`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "the organization's default", without a number. Filed: . Fixed: .

### F6. When copying a key fails, nothing is said, though the key is shown only once.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/EnrollmentKeyManager.tsx:281-289`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a message, and keep the key selectable. Filed: . Fixed: .

### F7. "Expires" shows only a date, although a key can last an hour.

- Rule: 4. Mark: Partial.
- Evidence: `components/settings/EnrollmentKeyManager.tsx:876-884`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the shared date and time. Filed: . Fixed: .

### F8. "Create a site" opens the list of organizations, not the organization or its sites.

- Rule: 2. Mark: Partial.
- Evidence: `components/settings/EnrollmentKeyManager.tsx:1049-1057`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: link to the sites of the chosen organization. Filed: . Fixed: .
