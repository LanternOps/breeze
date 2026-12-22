# Handoff: billing lists, true totals

PR: #15015, https://github.com/LanternOps/breeze/pull/15015
Branch: `fix/billing-lists-true-totals`, base `main`. Not merged; no issue closed.

## Answers the brief asks for

**Time zone of the invoice date filter.** None: calendar dates are compared as they are stored, both ends included. `issue_date` is a calendar date without a time, stamped when the invoice is issued (the UTC day at that moment) and printed on the invoice. The filter therefore selects by the date the reader sees on the invoice. Converting it to the viewer's zone would move invoices by a day against their own document.

**Indexes (none added).** Two would help a big book:
- `(org_id, created_at DESC, id DESC)` on `invoices`, `quotes` and `contracts`, for the default order and its pages.
- a trigram (`pg_trgm`) index on the number, title and name columns, for the "contains" search.

No query plans were taken on a large data set, so this is reasoning, not a measurement.

**Shared state parts.** They reached `main` during this work. The failed totals use `ErrorState`, `MissingValue` and `StateRegion`. The lists' older hand-written load error and empty blocks were left as they are.

**Equal results below 50.** On 42 invoices, 42 quotes and one contract of every kind, the server totals equal the arithmetic the pages did. The SQL estimate equals the row estimate contract by contract, for a partner caller and a site-limited caller.

**One statement per total.** True for invoices and quotes. Contract totals are one statement plus, when a contract bills a dynamic device group, bounded reads before it: one for the rules and one per 25 rules. The rule's SQL exists only after the rule is compiled. A batch that fails is repeated rule by rule, so that one broken rule does not take the estimate from the others.

## Behaviour that changes besides the four parts

- `GET /contracts` accepted `cursor` and ignored it; it applies it now.
- An impossible date in the invoice filter answers 400.
- "Start from" offers quotes of every status in the organization in view, not only those of the list's filter.
- Escape in the organization or quote picker closes its list, not the dialog around it.

## Review summary

Review run: in-session reviewer subagent

It read the whole diff and ran nothing. No important findings, nine minor ones.

Fixed:
- After another user deleted a shown record, the list could say it was complete with one record still unreachable. Load more now stays until the server has no further page.
- A search longer than the server takes led to an error that Retry could not clear. The search boxes stop at 200 characters.
- A search with a NUL character and a date in year 0 passed validation. Both answer 400.
- The SQL estimate was compared with the row estimate only through sums and order. It is now compared contract by contract, also for a site-limited caller, with added cases: retired block hours, an overage in a currency without decimals, and a group rule that fails in the database.
- No web test sent the invoice dates. One does now.

Not changed:
- Contract totals read the rules of dynamic device groups in batches before their one statement. This is deliberate; the reason is in `contractEstimateSql.ts`.
- The estimate is computed on each request, so a contract can change its place between two pages sorted by it.
- "Select all" after Load more can exceed the 50 records a bulk action takes. The page says so and sends nothing.
- No test has a device parked in a holding organization. The SQL takes that condition from the function billing uses.

## Checks

| Check | Result |
|---|---|
| Integration files on invoices, quotes, contracts and billing, real Postgres as `breeze_app` | 126 files, 997 passed (before the review fixes) |
| `billingListPaging`, `billingListTotals`, `invoiceListDates` integration, after the review fixes | 29 passed |
| API unit: `npx vitest run invoice quote billing Billing` | 143 files, 3315 passed, 1 failed (see below) |
| API: `npx vitest run contract` (all contract tests, contract suites included) | 284 files, 9464 passed, 3 skipped |
| Web: billing, contracts, organization record, shared parts, `src/lib` (guards), locales | 560 files, 7968 passed, 1 todo |
| Shared validators: `listQuery`, `invoices` | 76 passed |
| `pnpm pre-pr` | 58 passed, 2 failed: the web typecheck (4 errors, fixed afterwards) and the API typecheck (out of memory) |
| Web typecheck, run again after the fix | 0 errors |
| API typecheck | sources: 0 errors. Tests: the whole project ran out of memory, left to CI; the 12 changed test files on their own: 0 errors |

The one failed unit test is `quotePdf.classicRegression.test.ts` (a rendered page compared with a stored image). It fails with the same number on `main` without this branch in the same checkout.

The integration files ran on a native PostgreSQL 16, because the container images of the test stack could not be pulled. `main` was merged after them; it touched no file of this branch.

CI was queued when this file was written; its result is not known here.

## Seen red first

Run against the code before each change:

- API integration tests for dates, paging and totals: 28 of 29 failed. The one that passed asserts today's order. Three of the invoice total cases failed on a seed error then, not on the missing feature.
- Web, lists: 23 failed. Totals: 25 of 25 failed. "Start from": 6 of 6 failed; Escape in its list: 1 failed.
- Review fixes: 6 web tests and 4 validator tests failed.

## Refused calls

- No GitHub write was refused.
- `pnpm test-stack up` failed twice: the image registry refused the pull (429).

## Not verified

- Nothing was looked at in a running app or browser.
- The e2e spec `quote-contract-proposal.spec.ts` was adapted to the server search and not run.
- The whole API and web unit suites are left to CI.
- `billingListRoutes.test.ts`, the web test for the invoice dates and the added contract-by-contract estimate comparison were written after the code and not seen red. Three deliberate faults in the totals (site condition ignored, pinned devices left out, hidden lines counted) each made a totals test fail.
- No query plans or timings on a large data set.

## Decisions for the owner

1. **Contract totals and rule-based groups.** Accept the bounded extra reads described above, or show such contracts as "no estimate" in the total to keep strictly one statement? Built: the extra reads, because leaving them out would change today's figure.
2. **Bulk actions take 50 records at a time.** After Load more, "select all" can hold more than that, and the action is then refused with the existing message. Keep, or raise the limit?
3. **Quotes accept `from` and `to` and ignore them.** Unchanged, since the brief names invoices only. Apply them, or remove them from the query?
4. **The indexes above.** Add them in a migration of their own?

## Private

One private note for the orchestrator: `apps/api/src/services/invoiceListQuery.ts`.
