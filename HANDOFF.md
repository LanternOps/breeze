# Handoff: small list leftovers

Branch `fix/small-list-leftovers`. No pull request was opened, as asked; its title and text are below.

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | `/contracts`, Currency mismatches | rule 5: which draft invoices block a contract | fixed | Number, date and amount, each a link, the newest ten, then "and N more". That text is no link: the invoice list cannot show exactly these drafts. |
| 2 | `/backup`, recovery tokens | rule 6: the search finds a device by its name | was fixed already; the rest needs the API | `components/backup/RecoveryTokenList.tsx`, `toRow`: display name and hostname are in `names`, which is part of `searchText`. `RecoveryTokenList.test.tsx` finds a token by "birch". The page reads 100 tokens at a time, so a token past the loaded ones is not searched; the page says so. See "What the next waves must know". |
| 3 | `/patches` | `PatchList.tsx`, about line 277: `useLayoutEffect` on the server | was fixed already | Line 277 is a `useEffect`, and the file has no `useLayoutEffect`. `PatchesPage.serverRender.test.tsx` draws the page without a window and passes. |
| 4 | test `refreshKeepsRows.test.tsx` | about line 188 fails now and then | was fixed already | `apps/web/src/__tests__/setup.ts`, lines 13 to 24 (#16041). Cause and proof below. |

## What was asked for and where it stands

- Point 1: done, except the link behind "and N more" (see the decisions).
- Point 2: nothing changed. Tokens that are not loaded need a search in the API.
- Point 3: nothing changed.
- Point 4: nothing changed. The cause was found and the proof was run.

### Point 4: what it waited for

The step that failed looks up the button "Quarantine selected" right after a row was ticked. At an older state of the file that step was line 188; it is line 179 now. `ThreatList` clears the ticks in an effect when rows arrive. The test ticked the row as soon as the row was on screen. On a busy machine that was before the effect, which then took the tick away.

The shared set-up now lets the effects run before a wait returns, which is exactly what this test has to wait for.

| Run | Result |
|---|---|
| Set-up without that turn (tried locally, not committed), busy machine, this test only | 1 of 18 failed, at line 179: no `threat-bulk-quarantine` |
| `main` as it is, busy machine, this test only | 12 of 12 passed |
| `main` as it is, whole file, one run after the other | 30 of 30 passed |
| `main` as it is, whole file, one run after the other, busy machine | 10 of 10 passed |

No time limit was raised and no `retry` was added. Most of the 30 runs shared the machine with other tests of this work.

## Pull request text

Title: `feat(contracts): the currency report names the draft invoices that block a contract`

````markdown
## Summary

- **Contracts, Currency mismatches:** the report gave the number of draft invoices that block a contract. It now also shows which ones: number, date and amount, each a link to the invoice. It shows the newest ten, then "and N more".
- The drafts are looked up by the same ids that the number counts, under the access conditions of the invoice list, and only for a person with `invoices:read`. Everybody else sees the number, as before.
- A draft as a rule has no number and no issue date yet. Its line then says "Draft invoice" and the day it was created.

"and N more" is plain text, because the invoice list has no filter that shows exactly these drafts.

## Linked Issues

Refs #14987, #14986, #14905

## Merge Danger

**Door:** two-way (revert the PR)

**Blast radius:** one tab of the Contracts page

## Type of Change

- [x] New feature

## Testing

- [ ] Existing tests pass: the suites named below, not the whole suites
- [x] Added new tests

| Check | Result |
|---|---|
| Web: `contracts`, `shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `refreshKeepsRows`, `RecoveryTokenList`, `PatchesPage.serverRender` and every web test that reads the source from disk | 394 files of 394, 6836 passed, 1 todo |
| Web: `src/lib/api` | 25 files, 237 passed |
| API: all contract tests, with the tests of the report, its route and the AI tool that reads it | 296 files, 9716 passed, 3 skipped |
| Database: `contractCurrencyMismatchReport` (2 new tests), `multiCurrencyWave6StripePayment` | 2 files, 11 passed |
| API typecheck, both halves | no errors |
| `pnpm pre-pr` (ESLint, `astro check` and the typechecks are in it) | 63 passed, 0 failed, 0 skipped |
| After the last merge of `main`: the report, its tab, `src/routes/contracts`, `refreshKeepsRows`, `src/lib/i18n`, `src/locales` | web 60 files, 1197 passed; API 17 files, 253 passed |

All but the last row ran before the last merge of `main`, which changed none of the files of this work.

The new tests for the named drafts were seen red first. The two new database tests were run after the code, and failed with the limit of ten and the access conditions taken out. The tests that pin "only the number" held before.

### Not verified

- Nothing was looked at in a browser, also not the layout at 390, 1024 and 1280 px.
- The whole API unit suite, the whole web suite, the other integration suites and the Playwright specs were not run. No Playwright spec uses this report.
- The new text in seven languages was not read by native speakers.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] UI coherence: page type report (a list inside a tab). Shared parts: `InvoiceNameLink`, the shared date and money formatters. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
````

## Review

Review run: in-session reviewer subagent, on the complete code change, before the last merge of `main`. No findings. It noted that the remaining number also counts a draft that the reader may not open, which the number beside it already said.

## Checks

| Check | Result |
|---|---|
| Web: `contracts`, `shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `refreshKeepsRows`, `RecoveryTokenList`, `PatchesPage.serverRender` and every web test that reads the source from disk | 394 files of 394, 6836 passed, 1 todo |
| Web: `src/lib/api` | 25 files, 237 passed |
| API: all contract tests, with the tests of the report, its route and the AI tool that reads it | 296 files, 9716 passed, 3 skipped |
| Database: `contractCurrencyMismatchReport` (2 new tests), `multiCurrencyWave6StripePayment` | 2 files, 11 passed |
| API typecheck, both halves | no errors |
| `pnpm pre-pr` (ESLint, `astro check` and the typechecks are in it) | 63 passed, 0 failed, 0 skipped |
| After the last merge of `main`: the report, its tab, `src/routes/contracts`, `refreshKeepsRows`, `src/lib/i18n`, `src/locales` | web 60 files, 1197 passed; API 17 files, 253 passed |

All but the last row ran before the last merge of `main`, which changed none of the files of this work.

The first try of the API typecheck ran out of memory with the default heap of Node. With a larger heap, as the CI sets one, both halves passed.

**Not verified:** nothing was looked at in a browser; Playwright was not run; the whole API and web suites and the other integration suites are left to CI; the translations were not read by native speakers.

### Seen red

- Unit: 2 tests of the report (the drafts are named; each contract has its own). The tests for "only the number" and "reads no invoices when nothing blocks" passed from the start: they pin what already held.
- Route: 3 tests (the permission is passed on).
- Web: 2 tests (number, date, amount and link; "and 3 more"). The test "the number only" passed from the start.
- Database: written before the code but first run after it. Without the limit of ten and the access conditions, both new tests failed for that reason.

## What a person should look at in a browser

1. Use an organization whose currency is not that of an active contract, and generate at least one invoice for that contract, left as a draft.
2. Open `/contracts`, tab "Currency mismatches". Under "Restamp eligibility" the row says "1 draft invoice", and below it "Draft invoice", "Created" with the date, and the amount. The link opens that invoice.
3. With more than ten drafts: ten lines, then "and N more".
4. As a person without the permission to read invoices: only the number.
5. At 390, 1024 and 1280 px: the table scrolls inside its frame, and the page does not move sideways.

`/backup`, `/patches` and `/security` did not change.

## What the next waves must know

- `GET /contracts/currency-mismatches` has a new optional field, `blockingDraftInvoices`. It is missing for a caller who may not read invoices. The AI tool that reads the same report does not ask for it, so its answer is as before.
- A search over all recovery tokens needs a `search` parameter on `GET /backup/bmr/tokens`. That route is in `routes/backup/bmr.ts`, which was not part of this work; there is no `routes/backup/tokens*`.
- A link behind "and N more" needs a filter by contract or by ids on `GET /invoices` and in the address of `/billing/invoices`.

## Deviations

- Nothing was changed for points 2, 3 and 4, because `main` already has the fix.
- "and N more" is plain text.
- A draft has no number and no issue date as a rule. Its line then says "Draft invoice" and the day it was created.
- No Playwright spec uses a changed control, so none was changed or run. No docs page describes this report.

## Release note

The currency mismatch report under Contracts now shows which draft invoices block a contract, with number, date and amount, and a link to each.

## Decisions for the owner

1. Should the invoice list get a filter by contract? Then "and N more" can open exactly these drafts. Until then it stays text.
2. Should the search for recovery tokens run on the server? It matters only for an organization with more than 100 tokens.

## Refused calls

None.

One private note for the orchestrator: `apps/api/src/services/contractCurrencyReportService.ts`.
