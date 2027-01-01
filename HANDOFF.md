# Handoff: finish the queues of platform administration

Work branch: `fix/admin-queue-lists-finish`, on top of `origin/fix/admin-queue-lists` (`41141b7c4b`). `origin/main` was not merged.
PR: none (by brief). The text for one is below.

| # | page | finding | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Sending domains | the page was not read again after an action | fixed | after every action, also a refused one. Until the answer the row shows its new state; the focus stays on it, or goes to the row in its place when it left the page |
| 2 | Sending domains | an answer without `total` was not named as one of an older server | fixed | a note above the list, no search, no sort; up to 200 domains, paged in the browser |
| 3a | Trust queue | a late "Load more" after an action was refused | fixed | the answer changes nothing |
| 3b | Trust queue | 401 or 403 on "Load more" stood as an error below the rows | fixed | ends the page as on the first read. An error that stood in a window then is told in a toast |
| 4 | Trust queue | after Suspend the trust reason and time changed, the account state did not show | fixed | "Account suspended" under the name; trust state, reason and time stay. Every account state but `active` is shown |
| 5 | Trust queue, page and list | English words in the code | fixed | 8 languages, same English words, unknown codes shown raw. These files had no entry in the lists of hard-coded words |
| 5 | Trust queue, window of an action | English words in `TrustActionDialog.tsx` | left | not a file of this package, see "For the next wave" |
| 5 | Trust queue, line about the IP classifier | English words in `TrustClassifierBanner.tsx` | left | the same |
| 6 | Wisp | an older grants answer could lock or disable the page | fixed | the newest one still does, and counts that arrive after it do not open the page again |
| 6 | Wisp | the second read of an open partner's grants was not told | fixed | a line above the grants; they stay until the answer |
| 7 | Sending domains, tests | the pretended server did not sort | fixed | it sorts, searches, pages and keeps what an action did. Page 1 by status, then page 2: none missing, none twice |
| 8 | Account deletion requests | five states | was fixed already | seen in `adminQueueStates.test.tsx` and `accountDeletionList.contract.test.tsx`. Points 1 to 7 name nothing on this page; it was not changed |
| 8 | Sending domains | five states | was fixed already | seen in `adminQueueStates.test.tsx` |
| 8 | Trust queue | states | was fixed already | four of five: it has no search and no filter, so "nothing found" cannot occur |
| 8 | Wisp | five states | was fixed already | seen in `adminQueueStates.test.tsx` |

## What the four pages show in each state (seen in the tests)

| page | being read | failed | empty | nothing found | not allowed (403) |
|---|---|---|---|---|---|
| Account deletion requests | placeholder rows | "The list could not be loaded", the server's words, Retry | "No Pending requests" | another state chosen: "No Completed requests" | "Not allowed", names `users:write` |
| Sending domains | placeholder rows | the same with Retry | "No partner has added a sending domain yet." | "No sending domains match", Clear filters | "Sign in as a platform admin" |
| Trust queue | placeholder rows | "Unable to load the partner trust queue", Retry | "The trust queue is empty" | does not exist | "Sign in as a platform admin" |
| Wisp | placeholder rows | "Failed to load the Wisp overview", Retry | "No partners have Wisp grants yet" | "No partners match", Clear filters | "Platform admin only" |

## Deviations

- The server list (`apps/api/src/routes/admin/sendingDomains.ts`) was read and no fault was found. Nothing under `apps/api` changed.
- `lib/i18n/translationCoverage.test.ts`: the allowed number of texts that equal the English one went up in `admin.json` for es-419 (27 to 31), de-DE (46 to 49) and it-IT (53 to 54): "Partner", "Plan", "No", "Virtual", "Hostname", "Domain" are the same words there. de-DE was already one over its number (47) on `fix/admin-queue-lists`, so this test was red there.
- An action that was refused also reads the sending domains again: the row may not be as it is shown.
- The message "Sign in as a platform admin" of the trust queue is now announced to a screen reader.

## Review

Review run: in-session reviewer subagent

One round, on `git diff origin/fix/admin-queue-lists...HEAD`. No blocking finding. Fixed from it:
- the note about an older server said "the newest" domains; the server lists those whose status changed last (8 languages);
- an error that stood in a window of the trust queue was lost when "Load more" ended the page;
- an older server with no domain at all was not named;
- the pretended server now orders by the last change of state, with a new test without a sort;
- three words in Spanish, French and Turkish.

Left from it: one of the two cases of "a Load more that answers … after an action was refused" (the one with an error) also passed before the fix; it is kept as a guard. `blockerLabel` in `TrustClassifierBanner.tsx` has no user any more (see below).

## Checks

All on the last commit of the work branch (`d2ef7808c2`).

| check | result |
|---|---|
| `pnpm install --frozen-lockfile` | passed (Node 22.24.0; the repository pins 22.23.4) |
| web tests: `components/admin`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and every test that reads source from disk | 388 of 388 files, 7243 passed, 1 todo |
| API tests: `sendingDomain`, `src/routes/admin`, `src/db/` | 238 of 238 files, 6164 passed |
| `pnpm pre-pr` (ESLint on the changed files, the repository's contract scripts, type checks of API, web with `astro check`, docs and shared) | 67 passed, 0 failed, 0 skipped |
| search of the documentation and of the E2E tests for texts that are wrong now | none found |
| the new trust queue tests against the page as it was before | 10 failed, 53 passed, as they should |

Seen red before the fix:
- sending domains: 9 tests (no second read, old order, note absent, search kept, no error state), later 2 from the review (words of the note, older server with no domain);
- trust queue: 9 tests (3a with rows, 3b for 401 and 403, a failure after the page ended, suspended account three times, another language twice), later 1 from the review;
- Wisp: 7 tests (older 403 and 404, late counts twice, the words while reading twice, Retry).
- Not red before, so guards only: "offers both again once the server has pages", "a code that the page does not know stays visible", 3a with an error, the five states, the test without a sort.

Refused calls: none.

## Not verified

- Nothing was looked at in a browser, in no width.
- The translations were not read by native speakers.
- The behaviour against a real older server was seen only with a pretended one.
- The integration test of the platform list of sending domains (`adminSendingDomainsList.integration.test.ts`, from `fix/admin-queue-lists`) was not run here; it is left to CI.

## Decisions for the owner

1. **Sending domain that jumps.** Without a sort the server puts the domain whose state changed last first, so after Suspend it moves to the top of page 1. Taken: show what the server says. Alternative: keep the acted-on row in place until the next Refresh. **Recommend: keep as it is**; the message names the domain.
2. **Older server.** Taken: the note, no search and no sort, at most 200 domains paged in the browser. **Recommend: keep**; it goes away with the next version of the server.
3. **Grants while read again.** Taken: the old grants stay with a line above them. Alternative: hide them. **Recommend: keep.**
4. **Status codes of sending domains** (`verified`, `suspended (platform_suspended)`) stand as codes on the sending domains page and in the evidence of the trust queue. Taken: both unchanged. **Recommend: translate both together** in a later package.
5. **Plan names** (`starter`, `pro`) stay as the server sends them. **Recommend: keep.**

## To look at in a browser (each at 390 and at 1280 px)

Needed: a platform administrator; 60 or more sending domains of two partners, some suspended; 51 or more partners in the trust queue, one restricted by a billing fraud flag, one suspended; a partner with Wisp grants.

1. Sending domains, sort by Status, page 1: Suspend one. The row shows "suspended" at once, then leaves the page; the focus is on the row in its place. Page 2 and the last page: no domain missing or twice.
2. Sending domains without a sort, page 2: Suspend one. It is on top of page 1.
3. Sending domains, Unsuspend and Force release: the count and the page are right after it.
4. Sending domains against a server of the version before: the note, no search box, the headings cannot be pressed. At 390 px the note does not push the column button out.
5. Trust queue: Suspend a partner. "Account suspended" stands under the name (table and card); reason and time are as before.
6. Trust queue: "Load more" with an account that lost its right meanwhile: the page ends with "Sign in as a platform admin", without rows and without buttons.
7. Trust queue in German and in Turkish: headings, states, evidence, messages. At 390 px no long word runs out of a card. The window of an action and the line about the IP classifier are still English.
8. Trust queue: a partner with a code that the page does not know shows the code.
9. Wisp: open a partner, press Refresh on a slow line: "Loading grants again. The ones shown are from before." stands above the grants until they change.
10. Account deletion requests: unchanged; one look at the state "Completed" with none.

## For the next wave

- `TrustActionDialog.tsx` and `TrustClassifierBanner.tsx` still speak English. The pattern to follow is in `TrustQueueList.tsx`. Reuse `admin.trustQueue.actions.{approve,restrict,suspend}` for the buttons, and add for example:
  - `admin.trustQueue.dialog.title.suspend`: "Suspend {{name}}?"
  - `admin.trustQueue.dialog.happens.{suspend,restrict,approve,approveAsksAgain}`: the four texts of `whatHappens`
  - `admin.trustQueue.dialog.{reason,least,email,emailWhy,continue}`
  - `admin.trustQueue.classifier.*`: the texts of the line, and `formatNumber` from `lib/i18n/format` in place of `toLocaleString('en-US')`
- `TrustClassifierBanner.tsx`: `blockerLabel` and its table have no user any more and can go. `signupSourceLabel` is still used by `TrustActionPage.tsx`; the translated one is `ipSourceLabel` in `TrustQueueList.tsx`.
- Shared parts: nothing was missing.

## Release note

The platform administration queues stay correct after an action: the sending domains list is read again with its order and pages, a partner suspended from the trust queue is shown as suspended, and a page that lost its permission no longer shows old rows. The trust queue is available in all languages, except for the action window and the IP classification line.

## Pull request text

feat(web): the four queues of platform administration use the shared list

````markdown
## Summary

- The account deletion requests, the sending domains, the partner trust queue and the Wisp overview are drawn with the shared list: column choice, cards on a phone, state in the address (the trust queue keeps its order and "Load more").
- The platform list of sending domains can be paged, searched and ordered on the server (`offset`, `search`, `sort`, `order`); a request without them gets the answer it always got.
- After an action on a sending domain the page is read again quietly. The row shows its new state until then, and the focus stays on it or goes to the row in its place.
- A server that is one version older is named as such on the sending domains page, which then offers no search and no sort.
- The trust queue shows the state of the account after Suspend and keeps the trust state, its reason and its time. An answer of 401 or 403 ends the page, and an answer that arrives later changes nothing.
- The page and the list of the trust queue are in the eight languages. A code that the page does not know is shown as it is.
- Wisp: only the newest answer about grants can end the page, and the page says when the grants of the open partner are being read again.

## Linked Issues

Refs #14905

Shipped here: the four lists. Not in this PR: the words of the action window and of the IP classifier line of the trust queue, which are still English.

## Merge Danger

**Door:** two-way

**Blast radius:** four pages for platform administrators

## Type of Change

- [x] New feature

## UI coherence

- Page type: four existing list pages. No page is added.
- Shared parts: `ObjectList` with `SearchBox` (sending domains, Wisp) and `ObjectList` (deletion requests); `ListTable`, `ListCards`, `RowActions` and `ColumnChooser` (trust queue, which is read on with "Load more" so that a partner who was looked at stays in place); `PageHeader`, `ConfirmDialog`, and the shared loading, error and empty states.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. Two small tables inside an opened row stay from before: the devices of a partner's evidence and the grants of a partner.
- New nouns: none.

## Testing

- `npx vitest run` in `apps/web` over `components/admin`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every test that reads source from disk: 388 of 388 files, 7243 passed, 1 todo
- `npx vitest run sendingDomain src/routes/admin src/db/` in `apps/api`: 238 of 238 files, 6164 passed
- `pnpm pre-pr`: 67 passed, 0 failed, 0 skipped
- New tests were seen failing before each fix. The pretended server of the sending domains sorts, searches and pages; the four pages are tested in each of their states.

Not verified:
- nothing was looked at in a browser, at 390 or at 1280 px;
- the translations were not read by native speakers;
- an older server was seen only with a pretended one in the tests.

Left to CI: the integration suites (among them `adminSendingDomainsList.integration.test.ts`), the whole web and API suites, and the E2E tests.

- [x] Added new tests
- [ ] Manual testing

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] UI coherence statement above

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MhhiWUjL3GqWpzxzVf
````

## Each point

1. **closed**
2. **closed**
3. **closed**
4. **closed**
5. **open**: the words in `TrustActionDialog.tsx` and `TrustClassifierBanner.tsx`, which belong to somebody else in this wave
6. **closed**
7. **closed**
8. **closed**, without a look in a browser
