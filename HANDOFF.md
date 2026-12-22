# Handoff, round 2: the shared record layout (#15061, Refs #14884)

Branch `feature/14884-shared-ui-parts/record-layout-gaps`. This branch holds only this file on top of it. Round 1 is on `handoff/cloud-record-layout-gaps`.

| # | Point | Verdict |
|---|---|---|
| 1 | The address of a page that the browser went back to | Fixed in `useRecordHistory.ts`, with the reviewer's `away` rule. The record's own address is module-level too, so a header that mounts while the browser is away does not learn the wrong one. `astro:after-swap` clears the flag. |
| 2 | Sequences (a), (b), (c) | Unit tests, and in Chromium with the router of the app. (b) with and without a tab change. |
| 3 | Three behaviours without a test | Tested: the focus watch ends on another control, it does not begin for a blocked action, and an earlier breadcrumb link loses the test id. |

## Seen red

- (a): on the unchanged source, in the unit tests (4) and in Chromium (the list's address over the record).
- (b), (c) and point 3 were right already, so their tests were green at once. Each went red with its line of the source broken for the run, and only the tests meant for it did.

## Checks

- Shared, sites and guard suites: 146 files, 1,942 passed.
- `astro check` of `apps/web`: 0 errors. ESLint on `components/shared` and `components/sites`: clean.
- `pnpm pre-pr`: 57 passed. `origin/main` merged first; all of these ran on the pushed tip.
- Chromium, site page, stubbed API: (a), (b), (b after a tab change), (c), and the history script of round 1 all pass.

## Not verified

- The Chromium sequences ran on the site page only. The four page branches were not merged again in this round.
- The whole web and API suites, the API typecheck, contract and integration suites: left to CI.
- Firefox, Safari, a live API.

## For the pages

As in round 1. After a Back that the router ignores, the record still stands under the list's address until the next step, as on main; a page that writes a raw hash is where that comes from.

Refused calls: none.
