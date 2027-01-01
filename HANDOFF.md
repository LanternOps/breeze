| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | /audit, list without a search | S10, names are links only after a search | fixed | `actorAndResource` in `apps/api/src/routes/auditLogs.ts` builds `user` and `resource`, each with its id, for the list and the search |
| 2 | /audit, after a search | S10 | was fixed already | `AuditLogViewer.tsx`, `actor` (`UserLink`) and `resourceName` (`auditResourceLink`, `EntityLink`); now tested beside the list |
| 3 | Organization, Activity tab | S10 | fixed | `organizations/record/OrgActivityTab.tsx` draws the same `AuditLogViewer` with the organization pinned, so row 1 covers it |
| 4 | /audit, filter panel | S21, a user can be picked only with the mouse | fixed | `AuditUserPicker.tsx`, on the shared `billing/shared/OrgCombobox` |
| 5 | /audit, filter panel | S21, a failed read says "No users found" | fixed | `ReadFailed` under the field, and the same sentence with Retry in the open list |
| 6 | Organization, Activity tab, filter panel | S21, both halves | fixed | the same panel as rows 4 and 5 |

- **S10: closed**
- **S21: closed**

There is no pull request, as the brief asks. Branch: `fix/audit-trail-links-and-user-filter`, on top of `origin/fix/shared-parts-joined-17`.

## What was asked for and where it stands

- The list sends both ids in the same two fields as the search, from one function: done. The export is unchanged, including the order of its keys.
- The page links as after a search: done. Nothing had to change in the page's own link code, only its comments.
- Both answers tested side by side for a person of one organization, of the whole partner, and limited to one site: done, against a real database (`auditLogsDeviceNames.integration.test.ts`).
- The list of people works with Tab, arrow keys, Enter, Escape and the mouse: done. One gap of the shared part is described below (Tab out of the open list).
- A failed read says so with Retry: done.
- A name or an email typed in full and applied goes on working: done, and it stands first in the list.
- The organization column, `scope` and the remembered organization: untouched, their tests pass.

## Deviations

1. **`resource` in `GET /audit-logs` is now an object** (`type`, `id`, `name`), as in the search. It was the name alone. This follows "the same two fields, in the same form". `resourceType` still stands beside it. The audit page was the only reader found in this repository, and it reads both forms. A program outside that reads `resource` as text must change. The reference page shows the new form.
2. **The chip "Filtering by …" is gone** where the list of people can be read: the field itself names the chosen person, and "All users" takes them out. The chip stays for a person who may not read the list, so that an applied user can still be seen and removed.
3. **Without the permission to read users the list is not offered** and a sentence says so. The same happens when the server refuses the read.
4. Enter takes the first entry of the list. That is the present choice before anything is typed, an exact name or email first after typing, and the typed text itself when nobody matches. So Enter never drops what was typed or changes the filter to everyone unasked.

## What a shared part lacks (`components/billing/shared/OrgCombobox.tsx`, not changed)

1. **Tab out of the open list leaves it open** over the controls below. On the outer `div`, add:
   `onBlur={(e) => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node)) setOpen(false); }}`
2. **Opening it again empties the search box**, so text typed but not picked has to be typed again. Add a prop `initialQuery?: string` and use `changeQuery(initialQuery ?? '')` in the effect that runs on open.
3. **An error cannot be tied to the field itself.** Add a prop `describedBy?: string` and put `aria-describedby={describedBy}` on the trigger. Until then the group around the field has it, and the error is announced once as an alert.
4. Its "no results" sentence speaks of organizations. A prop `emptyText?: string` would let other lists say their own. It is never shown here.

## What to look at in a browser

Nothing was looked at in a browser. Sign in as a partner technician who may read devices, tickets and users. The trail needs an entry of a person about a device, one about a ticket, one of an agent, and a deletion of a device.

1. Open /audit without a filter. The person and the device are links; they open the person's row in Settings, Users, and the device.
2. On the same list, the agent's name and the deleted device are plain text.
3. Search for a word of the same entry (Filters, Search Details, Apply). The same names are links to the same pages.
4. Open an organization, tab Activity, and repeat step 1.
5. /audit, Filters. Go to the User field with Tab, press Enter, type part of a name, use the arrow keys, press Enter. The field names the person. Apply filters the list.
6. Open the field again and press Escape. The choice stays. Choose "All users": the filter is taken out.
7. Type a full email without picking, then press Apply Filters. The filter is applied.
8. Type a name nobody has and press Enter, then Apply Filters. The text stays and a line says to pick from the list.
9. Block `/api/users` in the browser's developer tools and open Filters. "The users could not be loaded." stands under the field and in the open list. Unblock it and press Retry.
10. Sign in as a person who may read the audit log but not users. The panel says that the list of users is not available.
11. Do steps 1 and 5 at 390, 1024 and 1280 px. Nothing pushes the page sideways.

## What the next waves must know

- Whoever adds a field about the person or the object of an audit entry adds it in `actorAndResource`; the list, the search, `/logs`, a single entry and the reports then have it. The JSON export without chosen columns has it too.
- The names in the detail drawer of an entry (`AuditLogDetail.tsx`) are plain text, in the list and after a search alike. Neither finding asks for more than its comments.

## Decisions for the owner

1. **`resource` as an object in `GET /audit-logs`.** Recommendation: keep it, and name it in the release note. The other way is a second field `resourceId` beside the text, which would leave the two answers different.
2. **Links in the detail drawer** (rule 2 of `ui-coherence.md`). Recommendation: yes, as a small package of its own.

## Release note

In the audit log, names of people, devices, tickets and other records are now links in the full list as well, not only after a search. The user filter can be used with the keyboard, and it says when the list of users could not be loaded. For programs that read `GET /audit-logs`: `resource` is now an object with `type`, `id` and `name`, as in the search results, and `user` has an `id`.

## Review

Review run: in-session reviewer subagent. It read the diff only and found no defect in the API half.

| finding | result |
|---|---|
| Enter with no match threw the typed text away and chose everyone | fixed, with tests (no match, and a list still being read) |
| Opening the field and pressing Enter took the applied user out | fixed, with a test |
| Enter could take a person whose name only holds the typed name | fixed: an exact name or email is first, with a test |
| Permissions that never arrive left "Loading users..." for good | fixed: the server is asked while they are not known, with a test |
| "Clear All" from the keyboard left the old text in an open list | fixed, with a test |
| Opening again empties the search box; the error is not tied to the field; Tab leaves the list open | left: the shared part, described above with the lines to add |
| The failure is said in the open list and under the field | left on purpose: the open list covers the line under the field |

## Checks

Seen red first:

- `auditLogs_organization.test.ts`, list against search: the list had no `user.id` and its `resource` was a text. The same three times in the integration test.
- The old filter field, in a scratch test that is not kept: Enter on a name picked nothing, and a failed read showed "No users found".
- `AuditFilters.test.tsx` and `AuditLogViewer.hash.test.tsx`: 18 red before the new field. Most of these were red because the new field was not there yet, which is why the scratch test was made.
- The five points of the review: 6 tests red before their fixes.
- The new test that links the list and the search alike in the page was green at once: the page could already link, only the server's answer lacked the ids.

| check | result |
|---|---|
| Web: `components/audit`, `components/shared`, `components/organizations/record`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every web test that reads the source from disk | 399 of 399 files, 7741 passed, 1 todo |
| API: all contract tests and the seven `routes/auditLogs*` files | 303 files, 9862 passed, 3 skipped |
| API integration with the test database: `auditLogs*`, `auditCorrectionReaders*`, `auditExportCount` | 6 files, 44 passed |
| API typecheck, `tsconfig.src.json`, then `tsconfig.tests.json` | both passed |
| `pnpm pre-pr`, after the last code change, with lint and `astro check` | 68 passed, 0 failed, 0 skipped |
| Docs search for the changed controls | only `reference/audit-logs.mdx`, adapted to the new answer; its sentence on the user picker is still right |

Refused calls: none. NOT verified: nothing was looked at in a browser; the whole API, web and integration suites were not run; no Playwright spec uses the changed controls and none was run.

## Pull request text

Title: `fix(audit): names are links in every list, and the user filter works with the keyboard`

````markdown
## Summary

- The audit log without a search sends the person and the object of an entry with their ids, in the same two fields as the search. One function builds both. So device, ticket and user names are links in the full list too, on the audit log page and on the Activity tab of an organization.
- The user field of the audit filter uses the shared combobox: Tab, arrow keys, Enter, Escape and the mouse. A name or an email typed in full and applied goes on working.
- When the users cannot be read, the filter says so and offers Retry. A person who may not read the users is offered no list.

`resource` in `GET /audit-logs` is now an object with `type`, `id` and `name`; it was the name alone. The audit log page is its only reader found in this repository. The reference page shows the new form. The export is unchanged.

## Linked Issues

Refs #14905

This is one package of that issue: links in the audit list, and its user filter. The rest stays open there.

## Merge Danger

**Door:** two-way. A program outside that reads `resource` of `GET /audit-logs` as text has to change.

**Blast radius:** the audit log page and the Activity tab of an organization

## Type of Change

- [x] Bug fix

## Interface statement

- Page type: list (history). No new page.
- Shared parts: `OrgCombobox` for the user field, `ReadFailed`, `StateRegion`, `useRead`, `EntityLink`, `UserLink`.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. One drawn by hand is removed.
- New nouns: none.

## Testing

- Web: 399 of 399 test files (the changed folder, `components/shared`, the organization record, `lib/__tests__`, `lib/i18n`, `locales` and every test that reads the source from disk), 7741 passed, 1 todo
- API: all contract tests and the audit log route tests, 303 files, 9862 passed, 3 skipped
- API integration, with a database: 6 files, 44 passed. New: the list and the search give the same person and object for a person of the whole partner, of one organization, and limited to one site
- API typecheck in two halves: passed
- `pnpm pre-pr` with lint and `astro check`: 68 passed, 0 failed, 0 skipped

Not verified:

- Nothing was looked at in a browser, at any width.
- The whole API and web unit suites and the whole integration suite are left to CI.
- No Playwright spec was found that uses the changed controls, and none was run.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] States the page type, the shared parts and the count of hand-written parts (above)

🤖 Generated with [Claude Code](https://claude.com/claude-code)
````
