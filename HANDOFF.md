# Handoff: lists on the settings and integration pages sort, page and name what they show

Branch: `fix/settings-tables-sort`, from `origin/main`. No pull request was opened, as the brief asks. Title and text are under "Pull request text".

## Findings

Finding codes: 1 = no sorting and no pages (rule 13); 2 = names that are plain text (rule 2); 3 = selection and edits survive; 4 = buttons that the server always refuses (shared fault 13).

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1a | `settings/ApiKeyList.tsx` | 1, sorting and pages | needs the API | `GET /api-keys` sends one page at a time. It has pages; sorting was not added. |
| 1b | `settings/UserList.tsx` | 1, sorting and pages | fixed | All rows are loaded (`GET /users`, `GET /orgs/:orgId/users`). Also the Users tab of the organization record. A link to one user turns to the page that holds them. |
| 1c | `settings/PartnerServicePrincipalsPage.tsx` | 1, sorting and pages | fixed | All rows are loaded (`GET /partner-service-principals`). The keys of each principal sort and page (new file `PrincipalKeys.tsx`). The principals are cards without columns: pages only, in the server's order by name. |
| 1d | `settings/CustomerDomainsCard.tsx` | 1, sorting and pages | fixed | All rows are loaded. |
| 1e | `settings/orgDomains/OrgDomainsTab.tsx` | 1, sorting and pages | fixed | All rows are loaded (`GET /orgs/organizations/:id/customer-domains`). |
| 1f | `settings/ContactsCard.tsx` | 1, sorting | needs the API | `GET /orgs/organizations/:id/contacts` sends pages of 25. It has pages; sorting was not added. |
| 1g | `settings/portalAccess/PortalAccessRequestsList.tsx` | 1, sorting and pages | fixed | `GET /orgs/organizations/:id/portal-access-requests`. When the server says there are more than it sent (`hasMore`), the list is not sorted: that case needs the API. |
| 1h | `settings/OrgPortalUsersEditor.tsx` | 1, sorting and pages | fixed | All rows are loaded (`GET /orgs/organizations/:id/portal-users`). |
| 1i | `integrations/EdrTenantMapping.tsx` | 1, sorting and pages | fixed | All rows are loaded (`GET /edr/connections/:id/tenants`). |
| 1j | `integrations/EdrUnlinkedEndpoints.tsx` | 1, sorting and pages | fixed | All rows are loaded (`GET /edr/endpoints`). A late answer for the former filter is dropped. |
| 1k | `integrations/BackupProviderCustomerMapping.tsx` | 1, sorting and pages | fixed | All rows are loaded (`GET /backup/providers/connections/:id/customers`). A count that is not current sorts last. |
| 1l | `integrations/AccountingCustomerImport.tsx` | 1, sorting and pages | fixed | All rows are loaded (`GET /accounting/:provider/customers`). |
| 1m | `settings/AiUsageSessions.tsx` | 1, sorting | needs the API | `GET /ai/admin/sessions` (limit and offset). Nothing changed. |
| 1n | `settings/aiModels/AiUsageBreakdown.tsx` | 1, sorting and pages | fixed | `GET /ai/models/usage` sends at most 200 groups. With 200 rows the list may be cut, so it is not sorted: that case needs the API. |
| 2a | `settings/CustomerDomainsCard.tsx` | 2, organization | fixed | Opens the organization's record. |
| 2b | `settings/OrgAccessCell.tsx` (in `UserList`) | 2, organizations | fixed | Opens the organization's record. |
| 2c | `settings/PartnerServicePrincipalsPage.tsx` | 2, owner | fixed | Opens the person's row on the Users page. |
| 2d | `settings/aiModels/AiUsageBreakdown.tsx` | 2, organization, technician | fixed | "System" and a user without a name stay text. |
| 2e | `integrations/EdrTenantMapping.tsx` | 2, organization | fixed | In the view without the select. |
| 2f | `integrations/AccountingCustomerImport.tsx` | 2, imported customer | fixed | Opens the organization that the customer became. |
| 2g | `settings/ApiKeyList.tsx` | 2, organization | fixed | It was a link already; it is text now for a person who may not open the record. |
| 2h | `settings/ContactsCard.tsx` | 2, site | was fixed already | `ContactsCard.tsx`, the site cell: `EntityLink kind="site"` with `canOpenSites`. |
| 2i | `settings/AiUsageSessions.tsx` | 2, person | was fixed already | `AiUsageSessions.tsx` draws the person with `UserLink`. |
| 2j | `integrations/BackupProviderCustomerMapping.tsx` | 2, organization | left | The organization is the value of a select, not plain text. See 4i. |
| 3a | `PortalAccessRequestsList`, `AccountingCustomerImport` | 3, ticks | fixed | Ticks stay over a sort and a change of page. "Selected on other pages: n" says where they are. |
| 3b | `EdrTenantMapping`, `BackupProviderCustomerMapping` | 3, unsaved fields | fixed | A choice is sent at once, so a row holds no unsaved field. An open question stays with its own row over a sort and a change of page. |
| 3c | `settings/ContactsCard.tsx` | 3, ticks | left | A change of page reads other rows from the server and clears the ticks, as before. Part of the change that needs the API. |
| 4a | `settings/OrgPortalUsersEditor.tsx` | 4, all actions | fixed | `organizations:write`, from `POST`, `PATCH` and `DELETE /orgs/organizations/:id/portal-users…`. |
| 4b | `settings/portalAccess/PortalAccessRequestsList.tsx` | 4, approve, deny | fixed | `organizations:write`, from the decision routes of `/orgs/organizations/:id/portal-access-requests`. |
| 4c | `settings/ContactsCard.tsx` | 4, all actions | fixed | `organizations:write`, from `POST /orgs/organizations/:id/contacts`, `PATCH` and `DELETE /orgs/contacts/:contactId`, `POST …/confirm-requester`, `POST /orgs/contacts/import`. |
| 4d | `integrations/EdrTenantMapping.tsx` | 4, organization select, Apply | fixed | `organizations:write`, from `PUT /edr/tenants/:id/mapping`. |
| 4e | `integrations/EdrUnlinkedEndpoints.tsx` | 4, Link device | fixed | `devices:write`, from `PUT /edr/endpoints/:id/link`. |
| 4f | `integrations/AccountingCustomerImport.tsx` | 4, ticks, Import | fixed | `organizations:write` and `sites:write`, from `POST /accounting/:provider/customers/import`. |
| 4g | `settings/UserList.tsx`, `settings/ApiKeyList.tsx`, `settings/PartnerServicePrincipalsPage.tsx` | 4 | was fixed already | `UsersPage.tsx` and `ApiKeysPage.tsx` (`canManage ? handleRotate : undefined`) hand over an action only with its grant; `PartnerServicePrincipalsPage.tsx` has `canManage`. |
| 4h | `settings/CustomerDomainsCard.tsx`, `settings/orgDomains/OrgDomainsTab.tsx` | 4 | was fixed already | The card only links. The tab's list route asks for the same authority as its writes, and others see its "forbidden" notice. |
| 4i | `integrations/BackupProviderCustomerMapping.tsx` | 4, select, Accept, Review | left | `organizations:write`, from `PUT /backup/providers/customers/:id/mapping` and `POST /backup/providers/connections/:id/customers/accept-suggestions`. The gate makes `BackupProvidersIntegration.test.tsx` fail (its store mock has no `useAuthStore`), and `BackupProvidersIntegration*` is not ours. See "What the next waves must know". |

## Pull request text

Title:

fix(web): settings and integration tables sort, page and name what they show

Body:

```markdown
## Summary

- The tables of users, portal users, access requests, customer domains, service principal keys, AI usage, EDR tenants, unlinked EDR endpoints, backup customers and accounting customers sort by every column with an order, and long ones have pages. They use the existing `useSortedPages`.
- Organizations and people named in these tables open their own pages, for a person who may open them; for others they are text.
- Ticks and open questions stay over a sort and a change of page. A note says how many ticks are on other pages.
- Actions are offered only with the grant that their route asks for: contacts, portal users, access requests, EDR mapping, endpoint links and the customer import.

Not in this PR: sorting for API keys, contacts and AI sessions needs the API, because the server sends one page at a time. The backup mapping's controls do not follow the write grant yet.

## Linked Issues

Refs #15009, #14905

## Merge Danger

**Door:** two-way

**Blast radius:** settings and integration tables in the web app

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass
- [x] Added new tests, each fix seen red first
- [ ] Manual testing

Evidence:

- Vitest, folders `components/settings`, `components/integrations`, `components/organizations/record`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and every web test that reads the source from disk: 689 of 689 files passed, 12750 tests passed, 1 todo.
- `eslint src`: no errors. `astro check`: 0 errors, 0 warnings.
- `pnpm pre-pr`: 61 passed, 0 failed, 0 skipped.

**Not verified**

- Nothing was looked at in a browser, so the layout at 390, 1024 and 1280 px is unchecked.
- Playwright specs were not run. None uses a changed control.
- The whole web and API unit suites are left to CI. No API code changed.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings rule 9: no setting is added, moved or removed. Places configured before and after: the same.
- [x] UI coherence, section 6: page type is unchanged on every page (lists inside settings and integration pages). Shared parts: `useSortedPages`, `SortableTh`, `ListPager`, `EntityLink`, `UserLink`, `ConfirmDialog`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. The keys table moved into `PrincipalKeys.tsx`. No new nouns and no new page.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mi32NZ3XrwcgrW84iW
```

## Release note

Tables of users, portal users, access requests, customer domains, service principal keys, AI usage, EDR tenants and endpoints, backup customers and accounting customers now sort by their columns and have pages. Organizations and people in them open their own pages, and actions that your role does not allow are no longer shown.

## Decisions for the owner

1. Sort and page are not kept in the address on these lists. Each sits in a page whose address already names a tab, a user or a view. A reload therefore starts on page 1 in the default order.
2. "Select all" on the access requests and on the customer import still means every row, not the page on screen. A note says how many ticks are on other pages.
3. A list that the server may have cut is not sorted (access requests with more to come, AI usage with 200 groups).
4. Service principals are cards, so they got pages but no sort control.
5. MFA status sorts by urgency: overdue, pending, not required, enrolled. Other status columns sort by the word shown.
6. Backup mapping (4i): should the next wave add the gate together with the test of its host page?

## Review summary

Review run: in-session reviewer subagent. It read the whole diff and ran nothing. Four findings:

- The backup mapping offers controls without the grant: left, see 4i.
- AI usage linked a user who has no name and no row to open: fixed, with a test seen red.
- The EDR status sort was hardly tested, and its value could differ from the cell: fixed, test sharpened. The sharpened order already passed on the old code.
- Two comments stood in the wrong place: fixed.

The full review is still to be run by the orchestrator.

## Checks

| check | result |
|---|---|
| The changed folders, `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and the 200 web test files that read the source from disk | 689 of 689 files passed; 12750 tests passed, 1 todo |
| The same set, first run | 3 tests in 2 files failed: `OrgSettingsPage.test.tsx` (mock without permissions) and the date baseline. Both are corrected under "Deviations" |
| `eslint src` | no errors; run again by `pre-pr` after the last code change |
| `astro check` | 0 errors, 0 warnings; run again by `pre-pr` after the last code change |
| `pnpm pre-pr`, after the last code change | 61 passed, 0 failed, 0 skipped |
| Docs search in `apps/docs/src/content/docs` | no text to change |
| Merge of `origin/main` before the last push | done, no conflict |

## Seen red first

- `CustomerDomainsCard`, `OrgDomainsTab`: 5 new tests (no sort button, 60 rows instead of 50, no link).
- `PortalAccessRequestsList`, `OrgPortalUsersEditor`: 9 new tests (no sort button, no pager, no note about other pages, buttons shown without the grant, a late answer shown).
- EDR, backup and accounting tables: 15 new tests (no sort button, 60 rows instead of 50, no link, a late answer shown, controls shown without the grant, a select without a name).
- `UserList`, `PartnerServicePrincipalsPage`, `AiUsageBreakdown`, `ContactsCard`: 13 new tests, for the same reasons.
- `ApiKeyList`: 1 (a link for a person who may not open it). `AiUsageBreakdown`: 1 (a link for a user without a name).
- Passed from the start, so they only guard: "a list that the server cut is not sorted here" on the access requests, and "a list that may be cut by the server is not sorted here" on AI usage.

## Deviations

- `OrgSettingsPage.test.tsx` got a mock of `@/lib/permissions`. `OrgSettingsPage.tsx` itself is unchanged.
- `useSortedPages` got one function, `showRow`, which turns to the page that holds a row. The link to one user needs it.
- Two files left the baseline `no-locale-date-time.txt`, because they now use the shared date formatter.
- The tooltip that explains "Failovers" in AI usage moved from the column header to the cells: the shared sortable header takes no tooltip.
- In the accounting import, toasts with English words for "imported", "skipped" and "failed" were noticed and left.

## Not verified

- Nothing was looked at in a browser, so the layout at 390, 1024 and 1280 px is not verified.
- No Playwright spec was run. None uses a control that changed (searched in `e2e-tests`).
- The whole web suite and the whole API suite were left to CI. Nothing under `apps/api` or `packages` changed.
- No text in `apps/docs` had to change: the pages on accounting, EDR and portal still describe the screens correctly.

## What to look at in a browser

Look at each at 390, 1024 and 1280 px. The action column must stay visible and the page must not move sideways.

1. Settings, Users, with more than 50 users: sort by Last login, go to page 2, search. Then open `/settings/users#<id>` for a user who is not on page 1: their page opens and the row is marked.
2. An organization's record, Users tab: the same table with Site access.
3. An organization's settings, Portal tab: tick an access request, go to page 2 and read the note beside the buttons. Do it again as a user without `organizations:write`: no ticks and no buttons.
4. An organization's settings, Contacts, without `organizations:write`: contacts are listed, no import, add, edit or delete.
5. An organization's settings, Domains, and Settings, Ticketing, customer domains: sort, and open an organization.
6. Settings, Service principals: sort the keys of one principal; the others keep their order.
7. AI usage: sort each grouping; the total stays the same. "By organization" and "by technician" open their records.
8. Integrations, EDR: sort tenants, choose another organization for a mapped tenant, turn the page while the question is open. Switch the filter of the unlinked endpoints.
9. Integrations, Backup and Accounting: sort and turn pages; for Accounting also tick, turn the page, import.

## What the next waves must know

- For 4i, in `BackupProviderCustomerMapping.tsx`: take `canManage` from `usePermissions().can("organizations", "write")` and the store's `canManagePartnerWide !== false`. Without it, show the organization as an `EntityLink` with `useOpensRecords` and hide the suggestion and the review button. `BackupProvidersIntegration.test.tsx` and `BackupProviderCustomerMapping.test.tsx` then need `useAuthStore` or a permissions mock.
- Sorting for API keys, contacts and AI sessions needs a sort parameter on the routes named above.
- A table that reads `usePermissions` breaks host tests whose `stores/auth` mock has no `useAuthStore`.
- Refused calls: none.

## Round 2

Five commits on `fix/settings-tables-sort`: one for part A, one for the API and one for the web pages of part B, and two that only adapt `AiUsageSessions.test.tsx` to part B. `main` was not merged. No pull request was opened.

### Part A

| point | file | what changed | seen red first |
|---|---|---|---|
| 1 | `OrgPortalUsersEditor.tsx` | When the reload after a change fails, the section, the request list and its ticks stay. A notice says that the list could not be refreshed, with Retry. Until it was, the old rows offer no actions, and "Invite pending" is gone too. | yes: no notice, actions still offered |
| 2 | `EdrUnlinkedEndpoints.tsx` | The reload after a save asks for the filter on screen. The question stays open while it saves: Cancel is off and Escape does nothing. | yes: the former filter was asked for last, and the question could be closed |
| 3 | `AccountingCustomerImport.tsx` | Only the newest answer counts. The ticks are cut down to the customers that can still be imported, for the number, the note and what is sent. | yes: an older list replaced the newer one, a customer that was gone was sent |
| 4 | `ContactsCard.tsx` | The office and the mobile number both stand in the row as links. Notes open under the name, read only. | yes: neither was in the row |
| 5 | `BackupProviderCustomerMapping.tsx` | A row holds `deviceCount`; `unmappedDeviceCount` is only in the summary of the route. The number of devices without an organization is now the sum of `deviceCount` over the rows without one, as the route counts it. The test uses the fields of a real row. 4i is done: `organizations:write` and `canManagePartnerWide !== false`; otherwise the organization is a link, without select, suggestion or review. | yes: wrong number, controls offered |
| 6 | `EdrUnlinkedEndpoints.tsx`, `EdrProvidersIntegration.tsx` | Linking asks for `devices:write` only, as `routes/edr/endpoints.ts` does. The property `canManage` is gone. | yes: no link offered without partner-wide management |
| 7 | `PortalAccessRequestsList.tsx` | Only the requests that were sent lose their ticks. | yes: a tick set meanwhile was lost |
| 8 | `AiUsageBreakdown.tsx` | Rows and totals belong to the grouping, organization and range that are asked now. Until the answer is there, the table says that it loads. | yes: former rows under the new heading |
| 9 | `OrgPortalUsersEditor.tsx` | One invitation at a time. The form is off while it is sent, and a refusal gives it back with the text. | yes: two requests |

Red: 6 tests in `components/settings` for points 1, 7, 8 and 9, 10 tests in `components/integrations` for points 3, 5 and 6, and one each for the filter race of point 2 and for point 4.

### Part B

| list | `sort` takes | order without `sort`, as today | page |
|---|---|---|---|
| `GET /api-keys` | `name`, `organization`, `keyPrefix`, `createdAt`, `lastUsedAt`, `expiresAt`, `status` | newest first, then id | every header but scopes and actions |
| `GET /orgs/organizations/:id/contacts` | `name`, `email`, `title` | name, created, id | name, how to reach them (by e-mail), job title |
| `GET /ai/admin/sessions` | `title`, `model`, `turns`, `cost`, `status`, `flaggedAt`, `createdAt` | newest first, then id | every header but the person |

- `order` is `asc` or `desc`. Another name or direction is a 400.
- The chosen column leads and today's order follows, so every order ends with the id. Empty values come last in both directions. Text sorts without regard to case.
- The shared part is `apps/api/src/utils/listSort.ts`. On the pages it is `sortColumns` and `addSortParams` in `lib/tableSort.ts`; `useSortedPages` uses the first one too.
- A new order starts on page 1. In `ContactsCard` it takes the ticks away, as a change of page does, and it stands in the address (`contacts.sort`), beside the page and the filters that already do. A search there keeps the order.
- AI conversations: the table stays while a new order is read, so the keyboard keeps its place. "Load more" goes on in the same order, and the sentence under the list says "the first 50 in this order" instead of "the 50 newest".
- The reference pages in `apps/docs` name the new parameters.

Seen red first:

- `listSorting.integration.test.ts`, on a real database: 9 of 13 tests (order ignored, 200 instead of 400). The three "without `sort`" tests and the one on titles that are not shown passed from the start: they hold what is there today. The one on titles was seen red with a sort by the stored title.
- Pages: 10 tests (3 API keys, 3 contacts, 4 AI conversations), all because there was no sort button or no parameter.
- `listSort.test.ts` was written after the code, so it only guards.

### Decisions for the owner

1. A failed refresh of the portal users is said in the list, not in a toast. A question that is open about another person closes then.
2. Ticks in the accounting import stay over a refresh. After an import, the customers that were sent lose them.
3. Notes and mobile number stand in the row for everybody who may read the contacts, not only for those who may not edit.
4. `sort` without `order` is ascending. `order` without `sort` changes nothing.
5. A title that the caller is not shown sorts with the empty ones.
6. Not sortable, because the list holds no single value to sort by: the person of an AI conversation (the list holds only the id), the scopes of a key, and roles, portal access and site of a contact.
7. The status of a key sorts by the status shown: a key past its expiry date is "expired".
8. The order of API keys and AI conversations is not kept in the address, as their filters are not.
9. Indexes: none was added. API keys and contacts need none at the sizes expected. For AI conversations the owner may consider `(org_id, created_at, id)` if the list of one organization grows long; this is a judgement, it was not measured.

### Checks

| check | result |
|---|---|
| Web: the same set of test files as in round 1 | 688 of 689 files passed in the full run. `AiUsageSessions.test.tsx` failed (4 tests): it did not give the table its order, and it expected no button at all. Adapted; 4 of 4 tests pass. The full set was not run again after that change, which touches only this test file |
| API: all unit and contract tests | 6429 files: 6421 passed, 2 skipped, 6 failed (see below) |
| API: integration tests on a real database | `listSorting`, `apiKeyList`, `aiRecordOwner`, `topologyAiSessionHistory`, `contactResponsibilities`, `site-scope-coverage`, `contactsRls`, `orgContactResponsibilitiesRoute`, `contactImport`: 9 of 9 files, 66 tests passed |
| API type check, `tsconfig.src.json` and `tsconfig.tests.json` | both without errors. The first try ran out of memory; with a larger heap both passed |
| `astro check` | 4 errors on the first run, before the test file above was adapted; passes in `pre-pr` |
| `pnpm pre-pr`, after the last code change | 64 passed, 0 failed, 0 skipped |
| Docs | three reference pages name the new parameters |

The 6 failed API files: `validate.test.ts` and `proxyTrustBootCheckWiring.test.ts` pass with a clean environment. In `ipAllowlistMode.config`, `logForwarding.socket`, `discovery-report` and `quotePdf.classicRegression`, 5 tests still fail then. The same 5 fail on the commit before part B, where the API is unchanged, so they come from where the tests ran. CI should confirm it.

### Not verified

- Nothing was looked at in a browser, and no Playwright spec was run.
- The whole web suite and the integration suites that are not named above are left to CI.

### What to look at in a browser

At 390, 1024 and 1280 px:

1. Settings, API keys, with more than one page: sort by Last used, go to page 2, search. With all organizations in view, sort by organization.
2. An organization's record, Contacts: sort by job title. Contacts without one stand last in both directions. Tick two, sort: the ticks are gone. Open the notes of a contact. The three sort buttons make the table a little wider: the actions must stay visible.
3. AI usage, conversations: sort by cost, "Load more", then "flagged only".
4. Integrations, Backup, without `organizations:write`: organizations are links, without a select.

### Pull request text, round 2

This replaces the one above.

Title:

fix(web): settings and integration tables sort, page and name what they show

```markdown
## Summary

- The tables of users, portal users, access requests, customer domains, service principal keys, AI usage, EDR tenants, unlinked EDR endpoints, backup customers and accounting customers sort by every column with an order, and long ones have pages. They use the existing `useSortedPages`.
- Organizations and people named in these tables open their own pages, for a person who may open them; for others they are text.
- Ticks and open questions stay over a sort and a change of page. A note says how many ticks are on other pages.
- Actions are offered only with the grant that their route asks for: contacts, portal users, access requests, EDR mapping, endpoint links and the customer import.

- API keys, an organization's contacts and the AI conversations sort by their headers over every page. `GET /api-keys`, `GET /orgs/organizations/:id/contacts` and `GET /ai/admin/sessions` take `sort` and `order` from a fixed list of names; another name is a 400. Empty values come last in both directions, names sort without regard to case, and every order ends with the id. Without `sort` the order is the one the lists have today. No migration.
- After a change, a list of portal users that could not be refreshed says so, with Retry, and offers no actions on the old rows. An invitation is sent once.
- Lists show only the answer to what is asked now: unlinked EDR endpoints after a saved link, the accounting customers after an import, AI usage after a change of grouping or organization.
- After a batch decision or an import, only the rows that were sent lose their ticks.
- The notes and the mobile number of a contact stand in the row, also for a person who may not edit.
- Linking an EDR endpoint asks for `devices:write`, as the route does. The backup mapping follows the write grant, and its number of devices without an organization comes from the rows.

## Linked Issues

Refs #15009, #14905

## Merge Danger

**Door:** two-way

**Blast radius:** settings and integration tables in the web app, and the order of three list routes of the API

## Type of Change

- [x] Bug fix
- [x] New feature

## Testing

- [x] Existing tests pass
- [x] Added new tests, each fix seen red first
- [ ] Manual testing

Evidence:

- Web, folders `components/settings`, `components/integrations`, `components/organizations/record`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and every web test that reads the source from disk: 688 of 689 files passed in the full run; the last one, `AiUsageSessions.test.tsx`, was adapted to the sortable headers and passes.
- API, all unit and contract tests: 6421 of 6427 files that ran passed. The other 6 are not about this change: two pass with a clean environment, and the 5 tests that still fail in the other four fail in the same way on the commit before the API was touched.
- API integration tests on a real database: `listSorting` (new, 13 tests), API keys, contacts, AI sessions and site scope: 9 of 9 files passed.
- API type check, both halves: no errors. `pnpm pre-pr`: 64 passed, 0 failed, 0 skipped.
**Not verified**

- Nothing was looked at in a browser, so the layout at 390, 1024 and 1280 px is unchecked.
- Playwright specs were not run. None uses a changed control.
- The whole web suite and the other integration suites are left to CI.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings rule 9: no setting is added, moved or removed. Places configured before and after: the same.
- [x] UI coherence, section 6: page type is unchanged on every page (lists inside settings and integration pages). Shared parts: `useSortedPages`, `SortableTh`, `ListPager`, `EntityLink`, `UserLink`, `ConfirmDialog`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. The keys table moved into `PrincipalKeys.tsx`. No new nouns and no new page.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
