# Handoff: billing lists, second round

Pull request: #15015, https://github.com/LanternOps/breeze/pull/15015 (branch `fix/billing-lists-true-totals`). The first handoff is on `handoff/cloud-billing-lists-totals`; where the two differ, this one holds.

## The five points

1. **Time budget: done.** All rule-based groups of one request share 3 seconds (a constant); a statement gets the smaller of 500 ms and what is left. Groups left over count as "no estimate". All batches run before a failed one is taken apart. Each group is evaluated once per request, also for `sort=estimate`, where the cursor, the order and the rows now share one result. **Not cached between requests**, see the decision below.
2. **Log: done.** A failed batch, and a failed single group, is logged through `describeChunkFailure`.
3. **One shape: done.** The invoice and quote conditions name the actor's organizations, as the contract conditions do. A system caller (null) stays unlimited.
4. **Cursor test: done.** For all three lists: a row of another site, of another organization and of another partner. Each case fails when the access condition is taken out of the cursor lookup.
5. **Load more: done.** New records are read in where the server has them; rows and selection stay. If the server's count is higher than what a full pass finds, the list stops asking and shows the number it found. Shown rows that were deleted meanwhile stay until the next reload.

## Checks

| Check | Result |
|---|---|
| Integration files (invoice, quote, contract, billing) | 127 files, 1008 passed |
| API `invoice quote billing Billing contract` | 420 files, 12695 passed, 3 skipped, 3 failed: two old assertions corrected since (20 passed in their files); `quotePdf.classicRegression.test.ts`, which also failed on `main` in round one |
| API contract tests after the last merge of `main` | 284 files, 9464 passed, 3 skipped |
| Web suites | 560 files, 7977 passed, 1 todo |
| `pnpm pre-pr` | 59 passed, 1 failed: API typecheck out of memory |
| API typecheck, sources / the 15 changed test files | 0 errors / 0 errors |

The integration files ran on a native PostgreSQL 16. After the last merge of `main` only the contract tests were run again. CI for the last push had not finished when this was written.

## Seen red first

API: 8 of 39 failed (5 on budget, log and once per request; 1 on organizations; 2 on the cursor: invoices and quotes). The contract cursor case passed at once. Web: 9 of 34 failed (3 cases on 3 pages). The case "the last shown row is gone" passed before the change too.

## Refused calls

None.

## Not verified

- No running app or browser, no e2e run, no timings with really slow rules (the budget test moves the clock).
- The full API test typecheck and the whole unit suites: left to CI.
- When the budget runs out, two requests can estimate a different number of groups, so the order by estimate can change between pages.

## Decisions for the owner

1. **Reuse between requests.** The repo has a pattern (`HotPathTtlCache`), but it stores a value per organization only when it was read in system scope or in that organization's own scope. These pages read in partner scope, which it declines to store. Taken: no cache. To have one, either that rule is widened or the counts are read in a scope of their own.
2. **The budget.** 3 seconds. A lower number answers sooner and leaves out more contracts of a book with many slow rules.

One private note for the orchestrator.
