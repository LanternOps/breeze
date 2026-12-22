# `/settings/roles`: Roles

- Component: `components/settings/RolesPage.tsx`, `components/settings/RoleManager.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the read-only role, where the labels of the permission grid come from, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no counts to follow and no action on several rows) | code |
| 6 | One filter language | n/a (one search field and one type filter) | code |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). `components/settings/RolesPage.tsx:412-416`.
- 2, hand-written overlays (rule 14). Edit, delete and the users of a role. `components/settings/RoleManager.tsx:876,1057,1109`.
- 4, dates in the browser's format (rule 4). `components/settings/RoleManager.tsx:216-219`.
- 5, english text or stored codes (rule 4). The no-permission sentence, " (System)" and the status of a user. `components/settings/RolesPage.tsx:393`; `components/settings/RoleManager.tsx:953,1164`.
- 9, state that is not in the address (rule 12). Search and type filter. `components/settings/RoleManager.tsx:230-246`.
- 11, names that are plain text (rule 2). The people in the window with the users of a role. `components/settings/RoleManager.tsx:1151`.
- 12, no sorting, no pages (rule 13). `components/settings/RoleManager.tsx:256-266`.
- 14, not found by common words (rule 11). The entry has no description; "permissions" finds Users. `lib/settingsCatalog.ts:84`; `lib/settingsSearch.ts:35-38`.

## Findings

### F1. Cloning a role that inherits from another, with nothing changed but the name, says "Role cloned", but the copy has no parent and lacks the inherited permissions the window showed.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/RolesPage.tsx:318-332`; `apps/api/src/routes/roles.ts:980-993,1027-1050`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: the server copies the parent. Filed: . Fixed: .

### F2. When the users of a role cannot be read, the window says "No users are assigned to this role"; the error is only in a banner behind it (shared fault 7).

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/RolesPage.tsx:94-109`; `components/settings/RoleManager.tsx:1135-1137`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry in the window. Filed: . Fixed: .

### F3. When the inherited permissions cannot be read, their boxes are drawn as not granted, without a message (shared fault 7).

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/RolesPage.tsx:111-122,138-153`; `components/settings/RoleManager.tsx:654-658`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: an error with Retry in place of the inherited part. Filed: . Fixed: .

### F4. Clone on Partner Admin is offered and always refused, after the form has been filled in.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/RoleManager.tsx:374-380`; `apps/api/src/routes/roles.ts:235-237,1021-1023`; `apps/api/src/db/seed.ts:351-357`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: disable it and give the reason. Filed: . Fixed: .

### F5. When the second step of a clone fails, the copy already exists, but the window stays open and the list is not refreshed; pressing the button again makes a second copy.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/RolesPage.tsx:287-295,318-347`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: one request for the whole clone. Filed: . Fixed: .

### F6. While editing, the parent list also offers roles of the other kind, which the server refuses.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/RoleManager.tsx:861-863`; `apps/api/src/routes/roles.ts:660-663`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: filter the list in edit as in create. Filed: . Fixed: .

### F7. With a customer selected, the list mixes MSP roles and that customer's roles and does not say which is which.

- Rule: 10. Mark: Partial.
- Evidence: `components/settings/RoleManager.tsx:256-266`; `apps/api/src/services/roleDirectory.ts:195-205`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a column with the owner. Filed: . Fixed: .

### F8. The permissions of a custom role can be seen only by opening Edit; only system rows expand.

- Rule: 7. Mark: Partial.
- Evidence: `components/settings/RoleManager.tsx:283-285,405-412`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: let every row expand. Filed: . Fixed: .
