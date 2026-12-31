# `/settings/users`: Users

- Component: `components/settings/UsersPage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the read-only role, `RoleSelector` (not used here), other languages than English, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no counts and no action on several rows) | code |
| 6 | One filter language | n/a (one search field, no filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). `components/settings/UsersPage.tsx:433-445`.
- 2, hand-written overlays (rule 14). Invite, edit, remove and reset of the second factor. `components/settings/UserInviteForm.tsx:107`; `components/settings/UsersPage.tsx:494,584,614`.
- 4, dates in the browser's format (rule 4). Last login shows a date without a time. `components/settings/UsersPage.tsx:120-123`.
- 7, a failed read drawn as empty (rule 15). When the roles cannot be read, Invite and Edit open with an empty role list and no message. `components/settings/UsersPage.tsx:142-157`.
- 9, state that is not in the address (rule 12). The search is lost; only a linked user is in the address. `components/settings/UserList.tsx:163-176`; `components/settings/UsersPage.tsx:66-79`.
- 11, names that are plain text (rule 2). The user name. `components/settings/UserList.tsx:206`.
- 12, no sorting, no pages (rule 13). `components/settings/UserList.tsx:182-200`.
- 14, not found by common words (rule 11). "team member" or "technician" is not a search word for this page. `lib/settingsCatalog.ts:83`; `lib/settingsSearch.ts:35-38`.

## Findings

### F1. With a customer selected, the page still lists the MSP's own staff and calls them users of "your organization"; nothing says whose users these are.

- Rule: 10. Mark: Fail.
- Evidence: `components/settings/UserList.tsx:149-152`; `apps/api/src/routes/users.ts:1352-1364`; `apps/api/src/services/userDirectory.ts:231-253`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: name the owner in the heading ("Partner staff") and drop "your organization". Filed: . Fixed: .

### F2. In Edit on your own row you can choose another role, and the server always refuses it.

- Rule: 9. Mark: Partial.
- Evidence: `components/settings/UsersPage.tsx:528-545`; `apps/api/src/routes/users.ts:2454`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: disable the field and give the reason. Filed: . Fixed: .

### F3. The list does not show which organizations a person can reach; Edit has to be opened for each one, though the list already has the data.

- Rule: 10. Mark: Fail.
- Evidence: `components/settings/UsersPage.tsx:131-132`; `apps/api/src/services/userDirectory.ts:247-248`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a column with "All organizations" or the number. Filed: . Fixed: .

### F4. A disabled user shows the raw word "disabled" without a colour; the page has colours for two states the server does not know.

- Rule: 4. Mark: Partial.
- Evidence: `components/settings/UserList.tsx:72-83`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: map the states the server has. Filed: . Fixed: .

### F5. "Devices" on a user's row means that person's phones, not managed devices.

- Rule: 4. Mark: Partial.
- Evidence: `components/settings/UserList.tsx:260-266`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: "Mobile devices". Filed: . Fixed: .
