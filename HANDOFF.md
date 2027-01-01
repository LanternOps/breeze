# Handoff: sort and filter the configuration policy list

Branch: `fix/configuration-policy-list-sort`, on top of `origin/fix/shared-parts-joined-7`. No pull request was opened, as asked; its text is under "Pull request text". `origin/main` was not merged.

| # | page | finding | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | `/configuration-policies` (API) | `sort` and `order` | fixed | name, status, owner, updatedAt; always ends with the id; unknown value 400 |
| 2 | `/configuration-policies` (API) | `featureType` | fixed | one `EXISTS` in the one condition that the rows and the total share |
| 3 | `/configuration-policies` (API and web) | may I change this policy? | fixed | `access` per row, no extra read; the row's menu says why not |
| 4 | `/configuration-policies` (web) | sortable heads, feature filter, address, phone | fixed | through the shared table and cards |

None of the four was fixed already on the base branch: `noSort` in `ConfigPolicyList.tsx` and the fixed `orderBy` in `listConfigPolicies` were still there.

## What was asked for and where it stands

1. Order: done. Without `sort` the order is as before, and `order` alone chooses nothing. `offsetPaginationOrdering.test.ts` is green.
2. Feature filter: done. Values are `CONFIG_FEATURE_TYPES`; the two retired types are refused too.
3. Access: done, from the caller and the owner of the row (`policyViewerAccess`), so without a read.
4. Web: done. Order and feature are in the address as `sort=name.desc` and `feature=patch`.
5. Who sees which policy: unchanged. `policyReadCondition` is still the first condition. A test with two organizations renames the hidden one and expects the same answer, for a person of the organization and for a person of the MSP who is given only that organization.
6. Callers of `listConfigPolicies`: only the list route (and tests). No AI tool calls it today; the comments that say so are old. The service's own answer did not change at all; `access` is added in the route.
7. The page does not use the shared filter bar, so it was not converted and `pageFilterFieldLabels.test.tsx` was not touched.
8. API description: `configuration-policies.mdx` has the new parameters. `docsIndex.json` was not touched and needs its rebuild.

## Deviations

- The query schema lives in `packages/shared`, which was out of bounds. It is extended in `routes/configurationPolicies/schemas.ts`.
- The columns live in `policyListColumns.tsx`, which was not on the list of files. `ConfigPolicyList.tsx` adds the sort keys to them. It would be simpler to have `sortKey` in the columns.
- `page/useSiteLimit.ts` was not on the list either, so it stays. It now only asks when the API sends no `access`. It can go once no older API has to be served.
- While only the order changes, the rows stay in place, dimmed, so that the head keeps the keyboard focus. Other changes show the loading state as before.
- A new page or order no longer reads the counts of the three cards again. They belong to the filters.
- The page now uses `usePageHistory()`.
- A role that may only view now sees one line above the list that says so.
- es-419, fr-FR and fr-CA: the head "Features" used another word than the rest of the policy pages. It now uses the same one as the new filter.
- No shared part lacked anything.

## Look at in a browser

Done here with a mocked API at 390, 1024 and 1280 px: the page does not move sideways, row actions stay visible, reload and Back from a policy keep the order and the feature, the menu of a policy that may only be viewed. Not done with a real server.

1. Data: more than 25 policies, two with the same name in different capitals. Click **Name** twice, then page through. The order turns round, each click goes to page 1, no policy is twice or missing.
2. Data: policies of two organizations and of the MSP, all organizations selected. Click **Managed by** twice. The MSP's policies stand together at the end both times.
3. Data: a parent with Patches, a child without its own, another policy with Patches. Choose **Patches** in the feature filter. The child is not listed, the line under the filters says why, and the three cards count the same policies.
4. Choose a feature that no policy sets. "No configuration policies match" offers **Clear filters**; the order stays.
5. With an order and a feature chosen: reload, then open a policy and go Back. Both stay.
6. Open `/configuration-policies#sort=nonsense.asc&feature=nonsense`. The normal list shows.
7. Data: a person of one organization with a policy of their own and one of the MSP that applies to them. The MSP's row offers Copy, and a menu with Edit, Deactivate and Delete greyed out with the reason. Their own row offers everything.
8. At 390 px: **Sort by** above the cards has the four columns in both directions and "Default order".

## Review summary

Review run: in-session reviewer subagent. It reported nothing on the query, on who sees what, or on late answers. Six findings on the web:

- Fixed: phone cards were not dimmed while the order changes; the numbers and the pager ran ahead of the rows; the counts were read again for each order; one sentence in the docs was too broad; missing tests (an order that fails, a limit to sites that is remembered).
- Not changed: a new web with an API one release older shows the chosen order and feature although that API ignores them. Both images are released together, so it concerns only the moments of an update.

## Seen red

- API: 7 unit tests and 7 of 8 integration tests before the change. The eighth describes the order without `sort`, which had to be green before and after.
- Web: 19 tests before the change, and 2 more before the fixes of the review. Three further tests of the review round were green at once: they pin behaviour that was right already.

## Checks

- API unit, beside the changed files plus `offsetPaginationOrdering` and `listSort`: 84 of 85 files, 1407 of 1409 tests passed. The 2 failures are a 5 second timeout in `configurationPolicy.codeInEffect.test.ts` and the test after it. They fail the same way on the base branch, and the file's 42 tests pass with `--testTimeout=30000`.
- API contract tests (`npx vitest run contract`): 296 of 296 files, 9716 tests passed, 3 skipped.
- Integration with a real database (new `configPolicyListSort` and five existing suites for the route): 6 files, 73 tests passed. The new suite covers equal names across pages, the filter with its total, and two organizations with a person of one of them.
- Web: 483 of the app's 3424 test files ran, all passed (8690 tests, 1 todo): the changed folder, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and the 204 test files that read source from disk.
- API typecheck: `npx tsc --build tsconfig.src.json`, then `npx tsc --build tsconfig.tests.json`, both clean.
- `pnpm pre-pr` after the last code change: 65 passed, 0 failed, 0 skipped. It includes eslint on the changed files and `astro check` for web and docs.
- Docs search for renamed controls: none was renamed. `configuration-policies.mdx` was extended.
- Refused calls: none.
- Private notes for the orchestrator: none.

## Not verified

- Playwright specs were not run. None uses a control that changed.
- The full API and web suites are left to the CI.
- The page against a real server in a browser.
- Reload and Back from a policy were tried in a browser before the fixes of the review, not again after them; the tests for the address ran after them.

## What the next waves must know

- `ListViewFilters` and `ListHashState` have a new required field `feature`; `ListHashState` also has `sort`. Links should spread `DEFAULT_LIST_STATE`, as `orgLinks.ts` and `siteLinks.ts` do.
- `readOnlyReason` of `ConfigPolicyList` gives the text for a row that may not be changed.

## Decisions for the owner

1. **Where do the MSP's own policies stand when sorting by "Managed by"?** Now after all organizations in both directions. Recommendation: keep it; they stay in one known place.
2. **Should the feature filter also find policies that inherit the feature?** Now it does not, as asked, and the page says so. Recommendation: keep it until technicians ask; then add it as a second choice beside the filter.
3. **Should the web notice an API that is one release older?** Now it does not (see the review). Recommendation: leave it, since both are released together.
4. **How does status sort?** Active, inactive, archived, which is not the alphabet. Recommendation: keep it.

## Release note

The configuration policy list can now be sorted by name, status, who manages the policy and last change, and filtered by feature, for example to see every policy that sets patching. Policies you may view but not change now say why in their actions menu.

## Pull request text

fix(policies): sort the configuration policy list and filter it by feature

```
Refs #14969, #14905

## What

`/configuration-policies` showed the newest change first and could not answer "which policies set patching?". The list is paged on the server, so both needed the server.

**API, `GET /configuration-policies`**
- `sort` (`name`, `status`, `owner`, `updatedAt`) and `order`. Without `sort` the order is the same as before. Every order ends with the id. Names sort without regard to capital letters. With `owner`, the policies of the whole partner stand together after all organizations, in both directions. An unknown value is a 400.
- `featureType`: only policies that have a link for that feature themselves, not those that inherit it from a parent. Rows and total share one condition.
- Each row has `access: { canEdit, reason }`, as the detail answer has. It needs no extra read.

**Web**
- Sortable heads for Name, Managed by, Status and Last change through the shared table; "Sort by" above the cards on a phone.
- A feature filter with the names that the policy editor uses, and a line that says inherited features are not counted.
- Order and feature are in the address (`#sort=name.desc&feature=patch`), survive a reload and the way back from a policy, and go to page 1 when they change. Unknown values show the normal list.
- A policy that may be viewed but not changed shows Edit, Activate or Deactivate, and Delete greyed out with the reason.
- The head "Features" in es-419, fr-FR and fr-CA uses the word that the other policy pages use.

## UI statement

Page type: List. Shared parts used: `ListTable`, `ListCards`, `FilterSelect`, `ActionMenu`, `useHashState`, `usePageHistory`. Hand-written tables, overlays, tab strips, search boxes, formatters: 0. New nouns: 0. No setting is added.

## Evidence

- API unit, beside the changed files plus `offsetPaginationOrdering` and `listSort`: 84 of 85 files, 1407 of 1409 tests passed. The 2 failures are a 5 second timeout in `configurationPolicy.codeInEffect.test.ts` and the test after it. They fail the same way on the base branch, and the file's 42 tests pass with `--testTimeout=30000`.
- API contract tests (`npx vitest run contract`): 296 of 296 files, 9716 tests passed, 3 skipped.
- Integration with a real database (new `configPolicyListSort` and five existing suites for the route): 6 files, 73 tests passed. The new suite covers equal names across pages, the filter with its total, and two organizations with a person of one of them.
- Web: 483 of the app's 3424 test files ran, all passed (8690 tests, 1 todo): the changed folder, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and the 204 test files that read source from disk.
- API typecheck: `npx tsc --build tsconfig.src.json`, then `npx tsc --build tsconfig.tests.json`, both clean.
- `pnpm pre-pr` after the last code change: 65 passed, 0 failed, 0 skipped. It includes eslint on the changed files and `astro check` for web and docs.

Review run: in-session reviewer subagent.

## Not verified

- The page against a real server in a browser; it was checked with a mocked API at 390, 1024 and 1280 px.
- Playwright specs were not run. None uses a control that changed.
- The full API and web suites are left to the CI.
- `docsIndex.json` is not rebuilt here; `configuration-policies.mdx` changed.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXEiXGxUs3zzJ49HyMW
```
