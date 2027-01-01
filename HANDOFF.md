# Enrollment keys, deploy keys and portal access requests use the shared list

Branch `fix/keys-and-requests-lists`, on top of `origin/fix/shared-parts-joined-7` (8e49eda164). No pull request was opened, as asked. `origin/main` was not merged.

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | `/settings/enrollment-keys` | point 1, bare table with server pages | fixed | `EnrollmentKeyManager.tsx`, new `enrollmentKeyList.tsx`. No order and no search, because the endpoint has none; the header of each column says why. |
| 2 | `/devices/unassigned#deploy-keys` | point 2, the server stops at a fixed number and says nothing | fixed | New field `hasMore`, read with one row more than the limit. `DeployKeysPanel.tsx`, new `deployKeyList.tsx`. |
| 3 | organization settings, portal users | point 3, requests are a table on a phone | fixed, with its own table | Cards, order and "all" box on a phone. `ObjectList` itself does not fit, see below. |
| 4 | work types and billing rates | point 4, a failed quiet read takes the list away | fixed | Also open on `main`. The line about missing columns appears only when they are missing. |
| 5 | contacts of an organization | point 5, the same after a delete | fixed | Also open on `main`. |

No point was fixed already on `main`. No point was left.

## Why the requests keep their table

`PortalAccessRequestsList` uses the shared head (`SortableTh`), pages (`useSortedPages`, `ListPager`), cards (`ResponsiveTable`, `DataCard`, `CardActions`) and `ListSortSelect`, but not `ObjectList`. Three things that the brief keeps as they are cannot be had from `ObjectList` today:

1. Its state always stands in the address. The address of organization settings names the open tab and nothing else. Line I would add to `ObjectListProps`: `/** False for a list inside a page whose address belongs to something else. */ inAddress?: boolean;`, as `useSortedPages` has it.
2. The box in the head ticks one page. Here it ticks all requests over all pages. Line I would add: `/** A static source: the box in the head ticks every row that matches, over all pages. */ selectsAllPages?: boolean;`
3. The lines "Selected on other pages" and "Not decided, on other pages" need to know the rows on the page. Line I would add: `onPageRows?(rows: Row[]): void;`

Also wished for, in `ObjectAction`: `hint?: (row: Row) => string | undefined;`, the muted line under a menu entry (`ActionMenuItem.description`). The deploy keys say there what Rotate does and why it is off, so that list draws its own `ActionMenu` through `renderRowActions`.

## Things to know before the merge

- **One line outside the named function.** `GET /pre-assignment/deploy-keys` lists its fields one by one, so `hasMore` needed one line in `apps/api/src/routes/preAssignmentDeployKeys.ts`. Who may call it is unchanged, and the tests for the callers are untouched and green.
- **`openapi.ts` was not touched** (not in the list of files). Suggested text for `listDeployKeys`: after "`parkedCount` (live devices whose latest enrollment used it)." add "`hasMore` is true when older revoked or expired keys were left out.", and in the 200 description `{ partnerId, deployKeys: [...], hasMore, holdingArea, enrollment, limits }`.
- **`OrgPortalUsersEditor.test.tsx` has five changed lines.** That page belongs to another worker, but it draws the requests, and a request now has a box in the table and one on its card. Only the queries changed (`getAllBy…[0]`), no expectation.
- "Hide expired" on the enrollment keys now stands in the address too, and the French text of that box was wrong and is corrected.
- A ticked request that is approved or denied by itself leaves the selection at once. Before, it stayed counted until the list was read again.
- When the answer for the deploy keys is cut, the number of waiting devices is not a link: a key that was left out may have the same name, and the list behind the link would then show more devices than the number says.

## Look at this in a browser (390 and 1280 px)

1. **Enrollment keys**, with at least 30 keys in two organizations, some expired, one without a site. Set 25 a page, go to page 2, tick "Hide expired", reload: the same keys. At 1280 open the column chooser. At 390 each key is a card with a menu. Nothing pushes the page sideways.
2. Same page, menu of a working key with a site: Download for Windows, Download for macOS, Rotate, Delete. Menu of an expired key or one without a site: Rotate and Delete only. Rotate a key on page 2: the new key is shown once above the list, and page 2 stays.
3. Same page with a role without `organizations:write`: no menu, no Create, no Delete expired.
4. Same page, all organizations in view: a column Organization. Switch to one organization: the column goes, and no key of the other one stays.
5. **Deploy keys**, as a full partner administrator, with a few keys, one revoked, one expired, one with waiting devices. Sort by Enrollments, search by image label, reload. Press the number of waiting devices: the Devices tab shows exactly those. At 390: cards.
6. Deploy keys with more than 500 keys (insert revoked ones): the line above the list, the order and search still work, and the waiting number is no link.
7. Deploy keys, revoke a key that holds devices: the question names their number, and the row reads Revoked at once.
8. **Requests for portal access**, with at least 30 pending requests, one whose domain is no longer verified. At 390: cards, the order, "Select all requests", Approve and Deny on each card. Tick two, sort, change the page: still ticked.
9. **Work types** (billing settings) with two work types and a rate for one: block the request `GET /billing-profiles/work-types`, archive one. The other stays, with the line and Retry, and the rates table does not say that columns are missing.
10. **Contacts** of an organization with two contacts: block the request for the contacts, delete one. The other stays, with the line and Retry.

## Release note

Enrollment keys and deploy keys have the same list as the rest of Breeze: choose columns, open a menu on each row, share a link to a page, and use cards on a phone; deploy keys can also be sorted and searched, and the page says when older keys are left out. Requests for portal access are cards on a phone, and work types and contacts stay on screen when they cannot be refreshed.

## Decisions for the owner

1. **An order and a search for enrollment keys.** The endpoint has neither, so the list offers neither. Recommendation: a small follow-up that adds `search` and `sort` to `GET /enrollment-keys`.
2. **Should the requests use `ObjectList` later?** Recommendation: only if `inAddress` and the box over all pages are wanted by a second list too. The table works as it is.
3. **The search box of the deploy keys is new.** The brief speaks of a search for that list, and there was none. It looks at the name and the image label. Recommendation: keep it.

## Checks (on the last commit, 9a4c12a82f, unless a line says otherwise)

| check | result |
|---|---|
| Web tests of the changed folders (`components/settings`, `components/billing`, `components/devices/deployKeys`, the unassigned devices page), `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `questionsCloseAfterTheChange`, and every test that reads the source from disk | 799 of 799 files run. 798 passed, 1 failed: 14036 tests passed, 24 failed. All 24 were in `PortalAccessRequestsList.test.tsx`, whose queries now met the table and the card. The last commit changes only that file (a mock that draws the table alone, no expectation). It then passed with the new card tests: 2 files, 39 tests. The 799 were not run a second time as one. |
| Web tests that read the source from disk, plus `settings/portalAccess`, again after the last commit | 217 of 217 files, 4788 passed, 1 todo |
| `questionsCloseAfterTheChange.test.tsx` | green, no case removed. Three queries were adapted: the line of the enrollment keys, and the state of a deploy key, which now stands in the table and on a card. |
| API contract tests (`npx vitest run contract`) | 296 files, 9716 passed, 3 skipped |
| API tests beside the change (`services/deployKeys`, `routes/preAssignment*`, `openapi.preAssignment`) | 7 files, 257 passed |
| Integration: `deployKeyManagement.integration.test.ts`, the only one that reads this list, with a test database | 26 passed. Run before the review fixes, which touched no API file. |
| API typecheck, `tsconfig.src.json`, then `tsconfig.tests.json` | both without errors |
| `astro check` | 6818 files, 0 errors, 0 warnings |
| eslint on the changed web folders | clean |
| `pnpm pre-pr` | 65 passed, 0 failed, 0 skipped |

Docs: `agents/enrollment-keys.mdx` said "click Download Installer"; it now names the row menu. Playwright specs: none uses a changed control, so none was changed or run.

## Seen red first

- Work types: the rows were gone after a failed read behind an archive. Rates: the line about missing columns stood above the columns.
- Contacts: the rows were gone after a failed read behind a delete.
- Enrollment keys: 13 of 13 tests in the new list file failed on the old page. Requests, questions, offered actions and links were pinned before the change in `EnrollmentKeyManager.pinned.test.tsx`: on the old page 9 of its 10 passed. The tenth failed on a wrong import name in the test itself; it was corrected and was not run on the old page again.
- Deploy keys, API: `hasMore` was undefined in 2 route tests and 3 integration tests. The panel tests for the new list and the line above it were written together with the change and were not run on the old panel. The older tests of the panel (requests, questions, offered actions, links) stayed, with queries adapted to the new list.
- Requests: 7 of 8 new tests, among them that a request decided by itself was still counted as ticked.
- The four tests added for the review findings.

## Review

Review run: in-session reviewer subagent, over `git diff origin/fix/shared-parts-joined-7...HEAD`. Six findings:

1. A failed rotation or download stayed on the enrollment page after a later success. Fixed, with a test.
2. The rates table did not say that a column is missing when a new or restored work type could not be read. Fixed, with a test for the new one.
3. A deploy key with nothing left to do had an empty action bar on its card. Fixed, with a test.
4. An unused text in 8 locales. Removed.
5. "Delete expired" no longer goes back to page 1. Left on purpose: a change keeps the page. The title of the old test was corrected.
6. A late failure of the former organization could be told in the next one. Fixed, with a test for the rotation.

The review was not repeated after these fixes. They are one commit of their own beside the one for each list, and the corrected old test is another.

## Not verified

- Nothing was looked at in a browser; the layout at 390, 1024 and 1280 px is not checked.
- The translations were not read by native speakers.
- No Playwright spec was run.
- The whole web suite and the whole API unit suite were left to CI.

Refused calls: none.

## Pull request text

Title: `feat(web): enrollment keys, deploy keys and access requests use the shared list`

```
Refs #15009, #14905

Built on `fix/shared-parts-joined-7`.

**What changes**

- Enrollment keys use the shared list: page, page size and "Hide expired" stand in the address, columns can be chosen, each key has one row menu and is a card on a phone. The endpoint has no order and no search, so the list offers neither and says why.
- Deploy keys use the shared list, with order, search and pages in the browser. `GET /pre-assignment/deploy-keys` has one more field, `hasMore`. When it is true, the page says that older keys are left out and that order and search look only through the listed ones.
- Requests for portal access are cards on a phone. What is ticked stays ticked over a sort and a page, and only requests that are still pending are sent. They keep their own table with the shared head and pages.
- Work types and the contacts of an organization stay on screen when they cannot be read again, with a line and Retry. The rates table says that columns are missing only when they are.

Settings: no setting is added or moved. No migration.

**Evidence**

- Web: 799 files (changed folders, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, tests that read the source). 798 passed; the one that failed was adapted and passes with its neighbour (2 files, 39 tests). The 217 files that read the source or cover the access requests passed again after the last commit.
- API: contract tests 296 files, 9716 passed, 3 skipped; tests beside the change 257 passed; `deployKeyManagement.integration.test.ts` 26 passed.
- API typecheck in both halves, `astro check` and eslint without errors; `pnpm pre-pr` 65 passed, 0 failed.

**Not verified**

- Not looked at in a browser yet.
- No Playwright spec was run; none uses a changed control.
- The whole web and API unit suites are left to CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MjAx9NYMVUsN8BT48N
```
