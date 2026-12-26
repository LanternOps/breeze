# Handoff: software inventory on the shared filter bar (#14891, wave F4b)

PR: #15324, https://github.com/LanternOps/breeze/pull/15324
Branch: `feature/14884-shared-ui-parts/wave-14891`, base `main`. Open, not merged. CI had not reported when this was written.

## Release note

- The Software Inventory uses the shared filter bar for search and policy status, and keeps its search, filter, sort and page while you look at another tab of the Software page.

## The page, before and after

| | Before | Now |
|---|---|---|
| Fields offered | none (four checkboxes) | Policy Status |
| Quick filters | No Policy, Allowed, Blocked, Audit; several at once | the same four; one at a time |
| Chips | none | one Policy Status chip, whose editor takes several statuses |
| Search | own box | in the bar, same test id `software-titles-search` |
| Advanced | none | none |
| Tab change | search, filter, sort and page lost | kept while the page is open |
| Organization change | site kept | site, filter, search, sort and page size kept; page number and open application dropped |

## Link forms, each with its test

In `SoftwareInventory.filterBar.test.tsx`, "every link form opens the same titles as before". The 12 forms of the first request also pass on the page from `main`.

| Form | Test |
|---|---|
| plain path | `the plain path, in the first request` |
| `#inventory` | `#inventory, in the first request` |
| `#inventory&q=` | `a search, ...` |
| `filters` with one status | `No policy`, `Allowed`, `Blocked`, `Audit`, one test each |
| `filters` with several statuses | `several statuses, ...` |
| `filters` with several choices joined with OR | `several statuses joined with OR, ...`, and `several choices joined with OR are one chip ...` |
| `#inventory&site=` | `a site, ...`, and `a site that is still being read holds the list with its filter` |
| site, status and search | `a site with a status and a search, ...` |
| `sort`, `page`, `size` | `sort, page and size, ...` |
| `#inventory&app=&vendor=` | `an application opens its drawer beside the filter` |
| other field, unknown status, damaged value | `a filter that cannot be read or sent` (3 tests) |

## Checks

| Check | Result |
|---|---|
| Web: `components/software`, `components/shared`, `lib/__tests__`, `lib/i18n`, `lib/siteLinks`, `lib/orgLinks`, `locales`, `pageFilterFieldLabels` | 299 files, 4611 passed, 1 todo |
| Contracts (`apps/api`, `vitest run contract`) | 287 files, 9511 passed, 3 skipped |
| `eslint src` (web) | clean |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr`, after the last change | 58 passed, 0 failed, 0 skipped |
| Playwright spec `software-inventory-bulk.spec.ts` | no type errors, NOT run |

Seen red first: 25 failed, 61 passed with the tests written and the page unchanged. The failures were the missing bar, tab memory, stale row actions, open questions, organization change and an older answer. One of the 25 (sort, page and size) was a fault in the test data, corrected later.

Tests added after the review were checked by breaking the code: rows-current value from the page, site for the policy questions, site for the removal questions, leaving by a link, and the default tab. Each break failed at least one test.

## Review

In-session reviewer subagent, on the first commit: no defect in the behaviour. Four test gaps closed, one French wording changed. The second commit (tests and French wording) was not reviewed again.

## Not verified

- Nothing was seen in a browser: the look of the bar, narrow screens, the Filters button below `sm`, and the real Back button.
- The Playwright spec was not run. Its type check ran on a copy of `e2e-tests` alone, which reports 12 errors in four untouched files.
- Full web and API unit suites and integration suites: left to CI.
- Translations were not read by native speakers.
- No call was refused.

## Decisions for the owner

1. The four statuses are one-click filters with one choice at a time, as on the other pages. Several statuses take the chip's editor. Before, several could be ticked directly.
2. The tab memory is held in the page, not in the address. A reload on the Policies tab forgets it.
3. An organization change now keeps the filter, search, sort and page size, not only the site.
4. `equals` on policy status stays refused, as before; only `in` is taken.
5. An open Approve, Deny or Clear confirm still survives an organization change and writes to the organization it was asked for. An existing test requires it.

## For the next wave

- `useTitlesChange(siteId, drop)` closes a question when the filter, search or site changes. A page whose site is outside the list's hash keys needs the same.
- `asOneChoice` turns choices joined with OR into one chip. Use the pattern where an endpoint takes one choice.
- `SoftwarePage` remembers the hash of the tab that is left, from `oldURL` of `hashchange`. Another page that empties the hash on a tab change can do the same.
- `ObjectList` steps back from a page past the end with a second request. Test data for `page=2` needs a total above one page.

one private note for the orchestrator: `apps/web/src/components/software/titles/policyListActions.tsx`
