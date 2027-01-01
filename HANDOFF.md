# Handoff: the catalogs of platform administration use the shared list

Branch `fix/admin-catalog-lists`, from `origin/fix/shared-parts-joined-5`. No pull request was opened, as the brief asks; its title and text are under "Pull request text". `origin/main` was not merged.

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/admin/third-party-catalog` | asks for 500 entries, entry 501 cannot be reached | fixed | real pages with `limit` and `offset`; search and the "Tested" filter still go to the server |
| 2 | `/admin/patch-advisories` | the server stops at 500 and says nothing | fixed | the route has pages, order, search and a total; the questions of the actions are unchanged |
| 3 | `/admin/monitor-conversion` | bare table, English words in the code | fixed | shared list, 8 languages, search by partner, sort, pages in the browser; asks first as before; the result stays in the row until the page is left |

All three lists fit the shared list; none kept its own table. Nothing under `components/shared/**` changed.

## What the orchestrator should look at in a browser

Nothing was looked at in a browser here. Each step at 390 and at 1280 px, signed in as a platform administrator. At both widths: nothing pushes the page sideways, and the row actions stay visible.

1. Third-party catalog, with more than 50 entries: go to page 2, reload, press Back. The page is kept, and the header names the total of all entries.
2. The same page: search, then set the "Tested" filter. Rows, pager and header total agree.
3. The same page: start "Re-test" on an entry, go to another page while it runs. The result is announced, and the entry shows it when you come back. Delete an entry: the question names it, and the row goes.
4. Patch advisories, with more than 50 advisories in several states: sort by version, severity and expiry, filter by state, search by package. Partners and Devices say why they cannot be sorted.
5. The same page: activate a candidate from page 2. The question is the one of before; the row's actions wait until the row shows the new state; page and sort stay. Then Approve, Revoke and Withdraw from the row menu.
6. Monitor conversion, with more than 50 partners and some pending rows: search, sort by "Pending rows", then Preview. Look at the question with a long list of unconvertible sources at 390 px: its text scrolls and the buttons stay on screen.
7. The same page: convert. The result stands in the row after the list was read again.
8. Monitor conversion in German and in French: no English is left.
9. Each page as a person who is not a platform administrator: no rows, and the page says that the administrator is required.

## Decisions for the owner

1. **Catalog without sort.** Its endpoint has one fixed order (vendor, name, id) and is not part of this package. The column heads say so. Recommendation: leave it until somebody asks.
2. **Partners and Devices of an advisory cannot be sorted.** Both are counted only for the rows of the page. Recommendation: leave it.
3. **Advisory state is the only new filter.** The server had it before, the page did not offer it. Recommendation: keep.
4. **Where the actions stand.** Beside the row: Edit (catalog), Activate (advisories), Preview (conversion). In the row menu: Re-test, Delete, Approve, Revoke, Withdraw. Recommendation: keep.
5. **The conversion question is a window now**, not a block under the table, with the title "Convert the legacy alerts of <partner>?". Same numbers, same texts, same buttons. The reasons of unconvertible sources are sentences now instead of codes. Recommendation: keep.
6. **After an activation an advisory may move**, because the default order puts candidates first, as before. Recommendation: leave it.
7. **Partner names are plain text**, as before: `EntityLink` has no kind for a partner. A line in its table of kinds would be enough if partners get a page of their own.
8. **Docs.** `reference/api.mdx` names a `GET /third-party-catalog/:id`; the route folder has only `PATCH` and `DELETE` for that address. Not changed here. Recommendation: check it on its own.
9. **Result polling of a catalog test pauses in a hidden tab** and goes on when the tab is shown. Recommendation: keep.

## Release note

Platform administrators can now page, search and sort through patch advisories and the legacy alert conversion, and reach every entry of the third-party catalog, however long it is. The conversion page is available in every language.

## Review summary

Review run: in-session reviewer subagent

It read the whole diff up to the third list and found nothing severe. Three findings, all fixed:

- After a change, an advisory's actions became available again before its row was read again, so a second press got a conflict message. They now wait for the rows.
- The header of the catalog could keep the total of before when the list itself showed an error. It no longer does.
- The tests of four of the five advisory orders could not fail. Each column now has an expected order, in the route test and against the database.

The fixes themselves, and the move of the advisory filter into a file of its own, were not reviewed again.

## Checks

| check | result |
|---|---|
| API typecheck, `tsc --build tsconfig.src.json`, then `tsconfig.tests.json` | both passed, with the heap size that CI and `pre-pr` use. With the default heap of Node both ended out of memory. |
| `npx vitest run contract` in `apps/api` | 296 of 296 files, 9716 tests passed, 3 skipped. In the run before this one the worker of one file ran out of memory (295 of 296 files passed, no test failed). |
| `npx vitest run src/routes/admin src/db/` in `apps/api` | 230 of 231 files, 5993 of 5994 tests. The one failure is `trustAct.test.ts` "returns 401 with no bearer at all", which reached its time limit, also when the file ran alone. All 13 tests of the file pass on this branch with a longer limit; with the route of the base branch they passed just under the normal one, so it looks like a slow first import. CI has to confirm it. |
| Integration, with the test database: `patchAdvisoryRoutes`, `patchAdvisoryExport` | 2 files, 13 tests passed |
| Web: `components/admin`, `components/shared`, `lib/api`, `lib/__tests__`, `lib/i18n`, `locales`, the sidebar and palette tests, and all 204 test files that read the source | 436 of 436 files, 7768 tests passed, 1 todo |
| `eslint src` in `apps/web`; eslint on the changed API folders | passed |
| `astro check` | 0 errors |
| `pnpm pre-pr`, after the last code change | 67 passed, 0 failed, 0 skipped |

Seen red first:

- The advisory route refused the new parameters with 400 before the change.
- The tests of the conversion page were written together with the page and run afterwards against the old page: 10 failed, because the list, its search and its states were not there.
- The test that an advisory's actions wait for its row, and the one that the catalog keeps no old total, were run afterwards against the code before those two fixes: both failed on exactly that.
- The expected orders per advisory column were added for code that was already right, so they were not seen red.
- `pageFilterFieldLabels.test.tsx` failed after the three lists were done: a filter's fields must come from a listed factory. The advisory filter has one now.

Not verified:

- No page was looked at in a browser.
- The Playwright specs `patch-advisories-admin.spec.ts` and `third_party_catalog.spec.ts` were adapted and not run.
- The complete API and web unit suites and the other integration shards are left to CI.
- The translations were written here and not read by native speakers.

## Refused calls

None on GitHub. `pnpm pre-pr` was once started without the job limits and stopped; the result above is from a complete run.

## Notes

- Integration tests that call the route: `patchAdvisoryRoutes.integration.test.ts` and `patchAdvisoryExport.integration.test.ts`.
- A call of `GET /admin/patch-advisories` without the new parameters gets the answer of before, without `pagination`.
- Links that lead here: the sidebar (`components/layout/Sidebar.tsx`) and the command palette (`lib/palettePages.ts`), all with bare addresses. Each page has a test for its bare address.

## Pull request text

Title: `feat(admin): patch advisories, third-party catalog and monitor conversion use the shared list`

````markdown
## Summary

- **Third-party catalog:** real pages, so every entry can be reached. Search and the "Tested" filter still go to the server.
- **Patch advisories:** `GET /admin/patch-advisories` takes `limit`, `offset`, `search`, `sort` and `order` and answers a total. The page has pages, search, sort and a filter by state. A call without the new parameters gets the same answer as before. What is stored and sent out does not change, and the questions of the actions are the same.
- **Monitor conversion:** the shared list with search by partner, sort and pages, in all 8 languages. A conversion asks first as before, and its result stays in the partner's row.

## Linked Issues

Refs #14905

This is the part about the three catalogs of platform administration.

## Merge Danger

**Door:** two-way

**Blast radius:** three platform administration pages

## Type of Change

- [x] New feature

## Testing

- [x] Added new tests

| check | result |
|---|---|
| API typecheck, `tsc --build tsconfig.src.json`, then `tsconfig.tests.json` | both passed, with the heap size that CI and `pre-pr` use. With the default heap of Node both ended out of memory. |
| `npx vitest run contract` in `apps/api` | 296 of 296 files, 9716 tests passed, 3 skipped. In the run before this one the worker of one file ran out of memory (295 of 296 files passed, no test failed). |
| `npx vitest run src/routes/admin src/db/` in `apps/api` | 230 of 231 files, 5993 of 5994 tests. The one failure is `trustAct.test.ts` "returns 401 with no bearer at all", which reached its time limit, also when the file ran alone. All 13 tests of the file pass on this branch with a longer limit; with the route of the base branch they passed just under the normal one, so it looks like a slow first import. CI has to confirm it. |
| Integration, with the test database: `patchAdvisoryRoutes`, `patchAdvisoryExport` | 2 files, 13 tests passed |
| Web: `components/admin`, `components/shared`, `lib/api`, `lib/__tests__`, `lib/i18n`, `locales`, the sidebar and palette tests, and all 204 test files that read the source | 436 of 436 files, 7768 tests passed, 1 todo |
| `eslint src` in `apps/web`; eslint on the changed API folders | passed |
| `astro check` | 0 errors |
| `pnpm pre-pr`, after the last code change | 67 passed, 0 failed, 0 skipped |

**Not verified**

- No page was looked at in a browser.
- The two adapted Playwright specs (`patch-advisories-admin.spec.ts`, `third_party_catalog.spec.ts`) were not run.
- The complete API and web unit suites and the other integration shards are left to CI.
- The translations were not read by native speakers.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] UI coherence: three list pages on `PageHeader`, `ObjectList`, `FilterBar` / `SearchBox`, `ConfirmDialog`, `Dialog` and the shared states. It adds no hand-written table, overlay, tab strip, search box or formatter, and removes three hand-written tables.

Review run: in-session reviewer subagent

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MiFicLxpeRV7oAxHcZ
````
