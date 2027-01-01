# `/admin/connected-apps`: Connected apps of an organization

- Component: `components/admin/OrgConnectedAppsPage.tsx`. Type: List.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, what an app notices when it is blocked.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | n/a (an app has no record to open) | code |
| 3 | An object carries its actions | n/a (no device, network asset, ticket or alert on the page) | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | n/a (a few apps of one organization, nothing to filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | n/a (blocking for an organization starts only here) | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | n/a (no tab, filter, sort or page to keep) | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. "Active users" also counts users whose authorization has ended.

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/OrgConnectedAppsPage.tsx:244`; the count looks only at `revokedAt` (`apps/api/src/routes/lifecycle.ts:859-860`, `:887`). The block dialog repeats the number (`components/admin/OrgConnectedAppsPage.tsx:372-380`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: count only authorizations that still hold. Filed: . Fixed: .

### F2. The numbers of users do not open the users they count.

- Rule: 5. Mark: Partial.
- Evidence: `components/admin/OrgConnectedAppsPage.tsx:243-251`. Verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: link each number to the users. Filed: . Fixed: .

### F3. A block with an end reads "until in 3 hr", in English in every language (shared fault 2).

- Rule: 4. Mark: Partial.
- Evidence: `components/admin/OrgConnectedAppsPage.tsx:266-268`; `components/account/relativeTime.ts:7-22`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: show the date with `formatDateTime`. Filed: . Fixed: .

### F4. Access stops within 15 minutes here, within 10 on `/account/connected-apps` (F2 there).

- Rule: 4. Mark: Partial.
- Evidence: `locales/en/admin.json:139`, `:175`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: one sentence for both pages. Filed: . Fixed: .

### F5. Block and Unblock do not go through `runAction` (shared fault 7).

- Rule: 9. Mark: Partial.
- Evidence: `components/admin/OrgConnectedAppsPage.tsx:87-144`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `runAction`. Filed: . Fixed: .

### F6. The Block button is off until there is a reason, and only a star on the label says so.

- Rule: 9. Mark: Partial.
- Evidence: `components/admin/OrgConnectedAppsPage.tsx:383-385`, `:407-411`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the hint that `/admin/users/[id]/devices` has. Filed: . Fixed: .

### F7. The page works on the organization chosen in the switcher, but only platform administrators have it in the sidebar and in search.

- Rule: 11. Mark: Partial.
- Evidence: `components/layout/Sidebar.tsx:551`; `components/admin/OrgConnectedAppsPage.tsx:148-156`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: place it with the organization's settings. Filed: . Fixed: .

### F8. The page header is written by hand (shared fault 1).

- Rule: 13. Mark: Partial.
- Evidence: `components/admin/OrgConnectedAppsPage.tsx:148-166`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `PageHeader`. Filed: . Fixed: .

### F9. Both dialogs are written by hand (shared fault 4).

- Rule: 14. Mark: Fail.
- Evidence: `components/admin/OrgConnectedAppsPage.tsx:344`, `:441`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` with a reason field. Filed: . Fixed: .

### F10. "Pick an organization", "not allowed" and the empty state are written by hand, and one shows the raw name `users:write` (shared fault 5).

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/OrgConnectedAppsPage.tsx:168-172`, `:180-188`, `:209-217`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `OrgRequiredState`, `AccessDenied` and `EmptyState`. Filed: . Fixed: .
