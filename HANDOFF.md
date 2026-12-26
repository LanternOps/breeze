# Handoff: an invoice is issued on the partner's own calendar day

- PR: #15332, https://github.com/LanternOps/breeze/pull/15332
- Branch: `fix/invoice-issue-day`, base `main`, `Refs #14905`
- Premise check: held. `issueInvoice` took `new Date()`, wrote its UTC day, computed the due date from it and took the year from `getUTCFullYear()`.

## Read this first

**Contract billing runs at 05:08 UTC, and that now shows in the invoice dates.** At that moment it is still the evening before for US Central in winter and for Mountain and Pacific all year. The ruling says "the calendar day in the partner's time zone at the moment of issue", so every contract invoice billed on the 1st with automatic issue is dated the last day of the previous month for those partners. On 1 January it is dated 31 December and takes a number (and counter) of the old year. Reports by issue month move with it. I followed the ruling and changed nothing in contract billing. See decision 1.

## What was built

- One helper, `services/partnerCalendarDay.ts`: `partnerCalendarDay` (issue day), `billingJobDay` (the day a job acts on: the UTC day, held back while the partner's day has not turned) and `partnersBehindUtcDay`. It uses `localDateIn`, `partnerTimezoneFrom` and the shared `normalizeTimezone`. No zone or an invalid one: UTC.
- `localDateIn` moved to `services/businessCalendars/localDate.ts` and is still exported from `service.ts`. Importing it from the service loaded the whole calendar service into `invoiceService` and broke two route suites.
- `issueInvoice`: the moment is taken once; the zone comes from the partner row already read there. No query added, lock order, allocation and totals unchanged.
- `acceptQuote` also issues an invoice directly, from the same counter. The brief names only `issueInvoice`; I applied the same rule there, because two rules on one yearly counter would contradict each other. One column was added to a read that exists.
- Preview texts (item 5): none exist. The issue confirmations in the web name no day, and the send dialog shows the stored due date only. No web change.

## Every place that compares or builds a day beside `issue_date` / `due_date`

"Early" and "late" are against the partner's calendar.

| File | What it compares | Before this PR | Now |
|---|---|---|---|
| `services/invoiceService.ts` `runOverdueSweep` (06:08 UTC) | `due_date` < UTC day | early for partners behind UTC | **fixed here**. Ahead of UTC it was and stays right at that hour |
| `services/invoiceService.ts` `recomputeInvoiceStatus` (part payment, due-date edit) | end of `due_date` in UTC < now | early in the evening behind UTC | **fixed here**; late by hours ahead of UTC, as before |
| `services/autopay/reminderSweep.ts` (06:18 UTC) | UTC day against `due_date` | a day early where it is still the evening before | **fixed here**. Ahead of UTC it was and stays right at that hour |
| `services/autopay/collectionEngine.ts` `runAutopayCollection` (hourly) | `collect_on` <= UTC day | could charge on the evening before the announced day | **fixed here**; starts late by hours ahead of UTC, as before |
| `services/autopay/scheduler.ts` `computeCollectOn`, and its two callers in `collectionEngine.ts` | issue day + offset against due day; floor is UTC day of the notice + lead | right, floor in UTC | right. The floor can be a day later than needed, never too early |
| `services/autopay/chargingNotice.ts` | `collect_on` against UTC day of sending + lead | never too early | same. The full lead in hours is also enforced at the charge |
| `services/autopay/collectionEngine.ts` `chargeDueAt` (grace of 2 days) | `collect_on` at 00:00 UTC | up to a day early behind UTC | same; the count of daily attempts does not change |
| `services/autopay/reminderValidation.ts` | frozen `due_date` against the current one | right | right |
| `services/orgSummary.ts` (organization overview) | `due_date` < `CURRENT_DATE` | early in the evening behind UTC | **worse in one case, not fixed**: an invoice due on receipt and issued in the evening counts as overdue at once. Display only |
| `services/orgAccountReadiness.ts` (readiness chip) | `due_date` < `CURRENT_DATE` | same | same as the row above, not fixed |
| `services/businessReports/arAgingReport.ts` | day in the report owner's zone - `due_date` | off by a day for evening invoices | right when the owner uses the partner's zone |
| `services/businessReports/clientProfitabilityQueries.ts` | `issue_date` in the period's local dates | off by a day at the edges of a period | right for the day; see decision 1 for contract invoices |
| `services/businessReports/mrrRenewalsReport.ts` | `issue_date` by month, run month in UTC | right (both UTC) | behind UTC, a contract invoice of the 1st counts in the month before; ahead of UTC, the first hours of a new month are missing |
| `services/invoiceListQuery.ts` | `issue_date` between typed dates | right as stored | right as stored |
| `services/invoiceLinkToken.ts` | end of `due_date` in UTC + 180 days | off by hours, no effect | same |
| `services/accounting/accountingInvoicePush.ts`, `xeroInvoices.ts`, `quickbooksProvider.ts` | send the stored days, no comparison | UTC day | partner's day. The UTC fallback for a missing issue day is unreachable for an issued invoice |
| `jobs/contractWorker.ts` (05:08 UTC), `services/contractInvoicePreview.ts` | `next_billing_at` against the UTC day | bills the evening before, behind UTC | same moment, but the invoice now shows it. Decision 1 |
| `services/quoteAcceptService.ts` contract start / effective date | UTC day of acceptance | UTC | same, so it can be one day off the invoice. Decision 4 |
| `services/quoteLifecycle.ts` quote issue day | UTC day | UTC | same. Decision 4 |
| `routes/portal/invoices.ts`, portal `InvoiceList`, `InvoiceDetailView`, `InvoicePaymentPanel` | show the stored day and stored status | right | right |
| portal `BilledByMonth.tsx` | month of `issue_date` against 12 UTC months | right | ahead of UTC, an invoice of the new month is missing until UTC reaches it (hours) |
| web `InvoicesPage`, `InvoiceDetail`, `InvoiceSendComposer`, `QuoteDetail` | show the stored day and stored status | right | right |

### Why those four were fixed
An invoice issued at 19:00 in Los Angeles now carries a day that is already over in UTC. With payment terms of 0 the same night's jobs would have marked it overdue, sent an overdue reminder, and an automatic payment counted from the issue day could be charged on the evening before the announced day. Before this PR the UTC issue day hid that for evening invoices. As a consequence, existing invoices of partners behind UTC are flagged, reminded and charged by the partner's day from now on too, so up to a day later than before.

The reminder sweep acts for its scheduled time and covers a day that the change to summer time makes it jump over (Mountain time, once a year).

## Decisions for the owner

1. **Contract billing and the partner's day.** Options: (a) keep it, invoices of the 1st are dated the evening before; (b) bill a contract only once `next_billing_at` has started for the partner. The sweep runs once a day, so (b) also needs an hourly or later run. **Recommended: (b), as its own change, ideally before this reaches partners behind UTC with automatic issue.**
2. **Overdue counts on the organization overview and the readiness chip** use the database's UTC date. For an invoice due on receipt they are early by up to an evening. Recommended: use the invoice status there, or the same helper.
3. **Partners ahead of UTC**: charges and the status after a part payment still wait for the UTC day, so they are some hours late. Never early. Leave, or let them follow the partner's day fully?
4. **Quotes and contract start on acceptance** still use the UTC day, so a quote accepted late on 31 December can be dated 1 January while its invoice is dated 31 December. The accept day is part of what is signed, so I did not touch it.
5. **Quote acceptance** follows the new rule although the brief names only `issueInvoice` (reason above).
6. An invalid stored zone falls back to UTC without a log line. Say so if you want a warning.

## Release note line

> Invoices are now issued on the calendar day in your own time zone (Settings, partner time zone) instead of the UTC day. The due date and the year in the invoice number follow that day. For partners behind UTC, overdue status, payment reminders and automatic payments also wait for that day. Contract invoices are created at 05:08 UTC, so for partners in US Central (winter), Mountain and Pacific time they carry the date of the evening before. Invoices already issued do not change. (Not seen in a browser.)

## Review

Review run: in-session reviewer subagent, one round over the diff of the first commit.

| Finding | Result |
|---|---|
| Importing the calendar service broke `organizations.test.ts` and `partner_multi_org_orgid.test.ts` at load | confirmed by running them, fixed |
| A late reminder sweep loses a step | confirmed with a failing test, fixed |
| Contract invoices move to the day, month or year before | decision 1 |
| Two overdue counts use the UTC date | decision 2 |
| Quote and contract days can differ from the invoice's | decision 4 |
| Invalid zone falls back without a log | decision 6 |

The two fixes were written after that round and were not reviewed again.

## Seen red first

- Unit, with a helper that returned the UTC day: 25 failures, all on the day, year or held-back condition: 8 issue cases (day, due date, number and counter year), 2 quote accept cases, the overdue sweep, the part payment, 2 reminder cases, 5 due-date cases and 6 helper cases.
- Database, with the same stand-in: 5 failures: New Year behind and ahead of UTC (number and counter), quote accept on the shared counter, invoice due on receipt in the evening, and automatic payment (charged once where none was expected).
- Then: 1 failure for the late reminder run, and the 2 route suites that did not load.
- Cases that were green from the start on purpose (they hold what must not change): UTC, missing and invalid zone, partners ahead of UTC in the three jobs.

## Checks

| Check | Result |
|---|---|
| All contract tests plus the unit suites for invoices, quote acceptance, automatic payment, calendars, billing jobs, and the invoice, quote, portal and organization routes (final code) | 470 files, 18,832 passed, 3 skipped |
| Integration: every invoice, contract billing, automatic payment, reminder and quote suite (final code) | 162 files, 1,611 passed |
| `pnpm pre-pr` (after the last code change) | **56 passed, 1 failed: the API typecheck ran out of memory.** Lint and all Node contract tests passed |
| Typecheck, second try with the source half already built | ran out of memory again |
| `tsc --build tsconfig.src.json` (all API source) | clean |
| Typecheck of the 7 changed or new test files alone, against the built declarations | clean; a planted type error was reported, so the check works |
| Merge of `origin/main` | not needed, main had not moved at the last fetch |

The test stack was taken down and docker stopped before the typecheck. Web checks were not run: there is no web change.

## Refused calls

No write was refused. One result differs from the brief: the comment asking for the security review was posted as `@strix-security review`, but the platform added a "Generated by Claude Code" footer below it, so that line is not the whole body. If the review does not start, post the line by hand.

## Not verified

- Nothing was seen in a browser.
- No real payment provider or accounting system was called; the suites mock them.
- The typecheck of the API test files this PR does not touch. CI must show this one.
- The complete API unit suite, the web suite and the remaining integration suites. Left to CI.
- The CI result of the PR. It was not awaited.
