# Backup: all entries of "Attention Needed", and the filter row has a name

| # | page | finding | result | note |
|---|---|---|---|---|
| B1 | /backup, Overview | "Attention Needed" shows 20 of N entries, and no page lists the N | fixed | "See all alerts" opens a dialog with every entry, in pages, from the new `GET /backup/attention-items` |
| B2 | /backup, Overview | the row with the filters of the health list takes the focus and has no name | fixed | The row is a group named "Filters of the backup health list". It takes the focus through a ref that the overview passes |

Neither point was fixed on `main` or on the base branch when this was written.

**B1: closed**

**B2: closed**

Branch: `fix/backup-attention-list`, on top of `fix/shared-parts-joined-22`. No pull request was opened, as asked.

## What was asked for, and where it stands

- `GET /backup/attention-items?limit=&offset=` like `/backup/overdue-devices`: done, in `apps/api/src/routes/backup/dashboard.ts`. Same gate, same organization parameter, same site limits, same bounds (1 to 500, default 20).
- Entries, order and number from one function that the overview calls too: done, `readAttention` in the new `apps/api/src/routes/backup/attentionItems.ts`. The existing tests of the overview pass unchanged.
- "See all" opens a dialog like `OverdueDevicesDialog`: done, `AttentionItemsDialog.tsx`. It draws the same cards as the box (`AttentionEntry.tsx`, moved out of the overview).
- The link to the health list goes from the line, with its text in 8 languages: done. `attentionSeeStatuses` is removed.
- Older server (404): the dialog says that the list could not be read, with Retry.
- B2: done.
- Integration test with two organizations and a person limited to one site: done, in `backupOverdueDevices.integration.test.ts`, where the fixtures for it are.
- Docs: `backup/monitoring.mdx` describes the new list.

## Deviations, and things to know

1. **The total of the dialog can be higher than "at least N" on the overview.** The overview stops reading a provider's entries at 20 and then says "at least". The dialog reads on, or else it could never show entry 21 of a provider. When the overview gives an exact number, both are the same. The first 20 entries are always the same ones in the same order.
2. **The provider read has a ceiling of its own** (a fixed number of rows). When the dialog reaches it, it says that there may be more. For this `getProviderAttentionItems` has a new optional `onScanStopped`. The answer of the overview was not changed for this case; see the decisions.
3. **One order in the overview became definite.** Two destinations with the same number of failing devices came in the order of the database; they are now sorted by id as well. Pages need that.
4. **The button reads "See all alerts"**, not "See all", because "See all" already stands in the box beside it and a screen reader could not tell the two apart.
5. **When the list may go on, the pager says only "Page 1"**, without "1–25 of 60". The line above the entries says "Showing 25 of at least 60 alerts."
6. **The ref of B2 is passed as decided, but the overview itself does not use it any more**: the link that needed it is gone. The bars use it inside the health list.
7. A long reason without spaces (a path, an address) now breaks in the card, in the box too.

## Lines for files that are not in this package

- `apps/web/src/components/backup/backupHealthAddress.ts`: nothing uses the export `UNSUCCESSFUL_FILTERS` any more. Remove it with its comment.
- `apps/docs/src/content/docs/backup/api-reference.mdx`, in the table "Dashboard & Metrics", below `/backup/dashboard`:
  `| GET | /backup/attention-items | Every entry behind attentionItems, in the same order (query: limit 1–500, default 20; offset). attentionTotalIsMinimum: true means there can be more; attentionError: true means that some checks failed |`
- `apps/api/src/data/docsIndex.json` holds the text of the docs pages and was not regenerated here: `npx tsx scripts/build-docs-index.ts`.
- `components/shared/list/ListPager.tsx`: it has no "of at least N". Until it has, the dialog passes `rowsShown={false}` for such a list. A prop `totalIsMinimum?: boolean` with a text `list.pager.rangeAtLeast` would do it.

## What to look at in a browser

1. An organization with more than 20 entries (for example 25 devices whose last backup failed). /backup, Overview, "Attention Needed": the line reads "Showing 20 of N alerts. See all alerts". Press it. The dialog begins with the same 20 entries; the number in the pager is N; the next pages show the rest.
2. The same organization, plus a large backup in parts, a destination that fails for two or more devices, and a failed workload of a provider: each looks in the dialog as in the box. A device name opens the device. The link of the destination opens the profiles and the dialog is gone.
3. An organization with more than 20 failed workloads of a provider: the line says "at least"; the dialog shows all of them with a higher, exact number.
4. Block `/backup/attention-items` in the browser's tools (or answer 404), then press "See all alerts": "Breeze could not read the list of all alerts.", with Retry. Unblock it, press Retry: the list comes.
5. Dialog open on page 2, then switch the organization: nothing of the former one stays.
6. 390, 1024 and 1280 px, with an entry whose reason holds a long path: nothing moves sideways, and the pager wraps inside the dialog.
7. With a screen reader: press a part of the bars under "Backup health". The focus goes to the filters, and it says "Filters of the backup health list".

## Decisions for the owner

1. **Should the overview also say "at least" when the provider read reaches its own ceiling?** Today it gives the number as exact in that rare case, and the dialog says that there may be more. Recommendation: yes, one line in `dashboard.ts`: `attentionTotalIsMinimum: attention.totalIsMinimum || attention.scanStopped || assignedError`. It was left because the answer of the overview was not to change.
2. **Keep the ref that the overview passes (B2)?** Recommendation: remove it with the next change there, unless something on the overview is to lead to the filters again.

## Release note

On the **Backup** overview, **See all alerts** now opens the complete list behind **Attention Needed**, including destinations, large backups in parts and the workloads of a connected backup provider. Screen readers now name the filters of the backup health list.

## Review

Review run: in-session reviewer subagent. No fault in correctness, organization or site limits, or savepoints. Five small findings:

- Long text could widen the cards: fixed.
- The pager showed an exact number for a list that may go on: fixed, seen red first.
- The test for the switch of the organization passed without the `key` it protects: made stricter, seen red without the key.
- Leftover code (`UNSUCCESSFUL_FILTERS`, the ref): see "Lines for files" and decision 2.
- The order of equal destinations: see deviation 3.

## Checks

| check | result |
|---|---|
| Web: `components/backup`, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every test that reads the source from disk | 436 of 436 files, 9357 tests passed, 1 todo |
| Web: `BackupDashboard.links.test.tsx` again after the last change, which only removed two unused lines there | 5 passed |
| API: `vitest run contract` | 296 of 296 files, 9716 passed, 3 skipped |
| API: `src/routes/backup`, `backupHealthReadModel.test.ts`, `aiToolsDocs.test.ts` | 49 of 49 files, 2116 passed |
| API integration with the test database: `backupOverdueDevices`, `caughtQueryRequestTransaction`, `backupPartsReaders`, `backupHealthReadModel`, `ownOrgReadWithoutOrgsRead` | 5 of 5 files, 78 passed |
| API typecheck, `tsconfig.src.json`, then `tsconfig.tests.json` | both passed. The first try of the first half ran out of Node's default heap; passed with `--max-old-space-size=12288` |
| `astro check` | 6977 files, 0 errors, 0 warnings |
| `eslint src` in `apps/web` | passed |
| `pnpm pre-pr`, after the last change | 69 passed, 0 failed, 0 skipped |
| Docs search for the changed control | only `backup/monitoring.mdx`, changed |

The test database and its containers were taken down.

**Seen red first**
- API: the new route tests (404 before the route existed), the gate test, and the test of `onScanStopped`.
- Web: 12 of the 13 dialog tests (no button "See all alerts"; the other one, "not offered when the box shows them all", passes without the feature) and the focus test (no group with that name).
- Integration: the new tests were green at the first run, so they were checked against a changed route (no site limit, the overview's provider limit): all three turned red. The change was taken back.

## Not verified

- Nothing was looked at in a real browser; the layout was checked in the code only.
- Playwright specs were not run. None uses a control that changed.
- The whole API unit suite, the whole web suite and the other integration suites are left to CI.

## Refused calls

None.

## Pull request text

Title: `fix(backup): every alert of the overview can be listed, and the health filters have a name`

```
Refs #14905

The box "Attention Needed" on the backup overview shows 20 entries of N, and no page listed the N. The link beside it opened another set of backups.

**What changes**

- `GET /backup/attention-items?limit=&offset=` gives every entry, page by page, in the form of `GET /backup/overdue-devices`: the same permission, organization parameter and site limits. It also says whether the number is a lower limit (`attentionTotalIsMinimum`) and whether a check failed (`attentionError`).
- The entries, their order and their number come from one function, `readAttention` (`routes/backup/attentionItems.ts`), which the overview calls too. The code was moved there from `dashboard.ts`.
- "See all alerts" opens a dialog with these entries, drawn as in the box. It replaces the link to the health list, whose text is removed in all 8 languages.
- The dialog never calls a list complete when it may not be: it says so above the entries, and the pager then names only the page. A list that cannot be read, also from an older server, is an error with Retry.
- The row with the filters of the health list is a group with a name, in 8 languages, so a screen reader announces it when a part of the bars moves the focus there.

**Good to know**

- The overview reads at most 20 entries of a provider and then says "at least N". The dialog reads on, so its number can be higher. When the overview's number is exact, both are equal.
- Two destinations with the same number of failing devices are now also sorted by id, so that pages agree on the order.

**Evidence**

- Web: the folders `components/backup`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every test that reads the source from disk: 436 files, 9357 tests passed.
- API: `vitest run contract`: 296 files, 9716 passed, 3 skipped. `routes/backup`, the read model and the docs tool: 49 files, 2116 passed.
- Integration, with a database: 5 files, 78 passed. New: two organizations, a person who sees all of one and a person limited to one of its sites; for both the list has as many entries as the overview says, beginning with the same 20.
- API typecheck (sources, then tests), `astro check` and `eslint` passed.
- `pnpm pre-pr`: 69 passed, 0 failed, 0 skipped.
- The new tests were seen red first. The integration tests were checked against a route without the site limit and with the overview's provider limit: all three turned red.

**Not verified**

- Not looked at in a real browser.
- Playwright specs were not run; none uses a control that changed.
- The whole API unit suite, the whole web suite and the other integration suites are left to CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MjyNAKADZdkKtffjdW
```
