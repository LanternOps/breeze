# Handoff: an invoice is issued on the partner's own calendar day

- PR: #15332, https://github.com/LanternOps/breeze/pull/15332
- Branch: `fix/invoice-issue-day`, base `main`, `Refs #14905`
- Premise check: held. `issueInvoice` took `new Date()`, wrote its UTC day, computed the due date from it and took the year from `getUTCFullYear()`.

## Round 2

Main had not moved, so there was nothing to merge.

| Point | Commit | Red first | Result |
|---|---|---|---|
| 1. Contract billing waits for the billing day | **`5380c3a64bfd254fd5b57b4f6662ca565becf46b`** (alone in it, can be reverted by itself) | yes: 5 of 12 database cases against a second run that only repeated the first; the alert case too | done |
| 2. Overdue counts on the overview and the readiness chip | `6382717b218ac2c979b06cc947481fe9eecb31d4` | yes, unit and database | done |
| 3. Online payment not dated before its invoice | `6382717b218ac2c979b06cc947481fe9eecb31d4`, `6b108db411` | yes, unit and database | done |
| 4. Tests for automatic payment | `6382717b218ac2c979b06cc947481fe9eecb31d4` | no, the code was right. Shown by mutation instead | done |
| 5. Table, paragraph, release note line | this file and the PR text | not a code change | done |

### 1. Contract billing

- First run, 05:08 UTC: bills what is due before the UTC day, and what is due today for partners whose day has begun.
- Second run, 12:13 UTC (`contract-billing-held-back` in `jobs/scheduleRegistry.ts`): bills only what is due today, for partners who were still on the day before at 05:08, and only if the contract had no period billed today. So a failing contract is reported once a day and a contract that is behind bills one period a day.
- `generateDueInvoice` and `previewDueInvoice` are unchanged.

What the other steps do on the second run:

| Step | Second run |
|---|---|
| Renewal | Runs first, with the same `asOf`. It changes nothing for a term the first run extended, and a notice is claimed once per term end. It matters when the first run did not happen. Tested: one renewal, one notice, over both runs |
| Block-hours close-out | Does not run (tested). It would report the same failing contract twice. A live block closes inside the billing itself; what a contract that just ended leaves behind closes the next morning, a day later than before |
| Block-hours alerts | Do not run (tested). The first run now skips a contract that is due today and not billed yet: its last period is not closed, so the carried-over hours would be wrong and could use up the one alert of the period. It is judged the next morning |

Tested on the database with a controlled moment: Chicago as described in the brief, number and counter of 2027 included; UTC, Auckland, New York and an invalid zone billed by the first run; a late first run; a run two days late; one period behind; a contract that cannot be billed, for UTC and Chicago; renewal on the billing day, with and without the first run.

Remaining edges, left as they are:

- A contract that is due from an earlier day is billed by the 05:08 run, as the brief says. For Chicago in winter that is 23:08, so such a catch-up invoice carries that evening's day and with terms of 0 is overdue an hour later. Nothing is dated wrongly.
- If the first run itself starts late, after the day has begun for a held-back partner, it bills that partner too. A contract that fails then is tried and reported again by the second run.
- If the whole renewal step fails, both runs report it.
- If the first run is lost, partners who are not held back are billed the next day, as before.
- Renewal still extends a term on the UTC day, so for a partner behind UTC on the evening before the end date.

### 2. Overdue counts

Both count `status = 'overdue'`. An invoice past its due date is therefore counted from the next overdue sweep (06:08 UTC), as in the invoice list. Two integration fixtures used a `sent` invoice from 2020 as overdue; one now has the status, the other expects it not to be counted.

### 3. Payment day

`onlinePaymentDay` in `services/partnerCalendarDay.ts`: the UTC day, or the issue day when that is later. Used where a payment is recorded (`stripeReconcile.ts`) and also where a payment is restored after a dispute (`stripeReversalState.ts`), whose fallback day could be too early in the same way. The brief names only the first place. Test for the second: commit `6b108db411`, red with that line taken out.

### 4. Automatic payment

New: a late charge, a due retry, a zone moved west after the notice, a zone moved ahead of UTC after the notice. Taking out the "before the UTC day" half fails the first two; taking out the hold-back fails the zone case and the older evening case.

### 5. Table

The `mrrRenewalsReport.ts` row was wrong and is corrected below. The table is only in this file, not in the PR text. The paragraph about the evening before is out of the PR text.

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
| `services/orgSummary.ts` (organization overview) | round 2: status is overdue | early in the evening behind UTC | **fixed in round 2** |
| `services/orgAccountReadiness.ts` (readiness chip) | round 2: status is overdue | same | **fixed in round 2** |
| `services/businessReports/arAgingReport.ts` | day in the report owner's zone - `due_date` | off by a day for evening invoices | right when the owner uses the partner's zone |
| `services/businessReports/clientProfitabilityQueries.ts` | `issue_date` in the period's local dates | off by a day at the edges of a period | right for the day |
| `services/businessReports/mrrRenewalsReport.ts` | months of the billing period; `issue_date` only for a contract line added by hand and for the read window | right | right: lines of contract billing are spread from `period_start`, so they do not move. A line added by hand follows its issue month |
| `services/invoiceListQuery.ts` | `issue_date` between typed dates | right as stored | right as stored |
| `services/invoiceLinkToken.ts` | end of `due_date` in UTC + 180 days | off by hours, no effect | same |
| `services/accounting/accountingInvoicePush.ts`, `xeroInvoices.ts`, `quickbooksProvider.ts` | send the stored days, no comparison | UTC day | partner's day. The UTC fallback for a missing issue day is unreachable for an issued invoice |
| `jobs/contractWorker.ts` (05:08 and 12:13 UTC) | `next_billing_at` against the UTC day | bills the evening before, behind UTC | **fixed in round 2**: waits for the partner's day |
| `services/contractInvoicePreview.ts`, `generateDueInvoice` | `next_billing_at` against the UTC day | UTC | same, on purpose. A person can still generate an invoice by hand on the evening before |
| `services/quoteAcceptService.ts` contract start / effective date | UTC day of acceptance | UTC | same, so it can be one day off the invoice. Stays, as decided |
| `services/quoteLifecycle.ts` quote issue day | UTC day | UTC | same. Stays, as decided |
| `routes/portal/invoices.ts`, portal `InvoiceList`, `InvoiceDetailView`, `InvoicePaymentPanel` | show the stored day and stored status | right | right |
| portal `BilledByMonth.tsx` | month of `issue_date` against 12 UTC months | right | ahead of UTC, an invoice of the new month is missing until UTC reaches it (hours) |
| web `InvoicesPage`, `InvoiceDetail`, `InvoiceSendComposer`, `QuoteDetail` | show the stored day and stored status | right | right |
| `services/stripeReconcile.ts`, `services/stripeReversalState.ts` | day of an online payment beside `issue_date` | UTC day for both | **fixed in round 2**: never before the issue day |

### Why those four were fixed
An invoice issued at 19:00 in Los Angeles now carries a day that is already over in UTC. With payment terms of 0 the same night's jobs would have marked it overdue, sent an overdue reminder, and an automatic payment counted from the issue day could be charged on the evening before the announced day. Before this PR the UTC issue day hid that for evening invoices. As a consequence, existing invoices of partners behind UTC are flagged, reminded and charged by the partner's day from now on too, so up to a day later than before.

The reminder sweep acts for its scheduled time and covers a day that the change to summer time makes it jump over (Mountain time, once a year).

## Decisions for the owner

Decided in round 2: contract billing waits for the partner's day (1), overdue counts follow the status (2), partners ahead of UTC (3), quote dates (4) and no log line for an invalid zone (6) stay as they are.

Open:

1. **Keep or take out contract billing on the partner's day?** It is only in `5380c3a64bfd254fd5b57b4f6662ca565becf46b`. Without it the evening-before invoices come back.
2. **Catch-up invoices** for partners behind UTC still go out at 05:08 UTC (first remaining edge under Round 2, point 1). Recommended: leave it.

## Release note line

> Invoices are now issued on the calendar day in your own time zone (Settings, partner time zone) instead of the UTC day. The due date and the year in the invoice number follow that day. For partners behind UTC, overdue status, payment reminders and automatic payments also wait for that day. Automatic contract invoices are created once the billing day has begun for you: at 05:08 UTC, or at 12:13 UTC where it is still the evening before at that time. The overdue counts on the organization overview now match the invoice list. Invoices already issued do not change. (Not seen in a browser.)

## Review

Review run: in-session reviewer subagent, one round over the diff of the first commit.

| Finding | Result |
|---|---|
| Importing the calendar service broke `organizations.test.ts` and `partner_multi_org_orgid.test.ts` at load | confirmed by running them, fixed |
| A late reminder sweep loses a step | confirmed with a failing test, fixed |
| Contract invoices move to the day, month or year before | fixed in round 2 |
| Two overdue counts use the UTC date | fixed in round 2 |
| Quote and contract days can differ from the invoice's | stays |
| Invalid zone falls back without a log | stays |

The two fixes were written after that round. The independent review of round 2 read them (head `5be521fbd9`). The round 2 code itself was not reviewed by anyone else.

## Seen red first (round 1)

- Unit, with a helper that returned the UTC day: 25 failures, all on the day, year or held-back condition: 8 issue cases (day, due date, number and counter year), 2 quote accept cases, the overdue sweep, the part payment, 2 reminder cases, 5 due-date cases and 6 helper cases.
- Database, with the same stand-in: 5 failures: New Year behind and ahead of UTC (number and counter), quote accept on the shared counter, invoice due on receipt in the evening, and automatic payment (charged once where none was expected).
- Then: 1 failure for the late reminder run, and the 2 route suites that did not load.
- Cases that were green from the start on purpose (they hold what must not change): UTC, missing and invalid zone, partners ahead of UTC in the three jobs.

## Checks (round 2, final code)

| Check | Result |
|---|---|
| All contract tests plus the unit suites for invoices, quote acceptance, automatic payment, calendars, billing jobs, online payments, organization overview and readiness, and the invoice, quote, portal and organization routes | 490 files, 19,079 passed, 3 skipped |
| Integration: every invoice, contract, automatic payment, reminder, quote and online payment suite | 183 files, 1,767 passed. One test was added after that (dispute, point 3); its file was run again: 45 passed |
| `pnpm pre-pr` (after the last code change) | 56 of 57 checks passed (lint on the changed files and all Node contract tests). **The API typecheck did not finish: it ran out of memory again.** It is left to CI |
| Typecheck in parts | `tsc --build tsconfig.src.json` (all API source): clean. The 15 test files this PR changes or adds, checked against its declarations: clean. All other test files: not typechecked |

The test stack was taken down and docker stopped before the typecheck. Web checks were not run: there is no web change.

## Refused calls

No write was refused. One result differs from the brief: the comment asking for the security review was posted as `@strix-security review`, but the platform added a "Generated by Claude Code" footer below it, so that line is not the whole body. If the review does not start, post the line by hand.

## Not verified

- Nothing was seen in a browser.
- No real payment provider or accounting system was called; the suites mock them.
- The typecheck of the API test files this PR does not touch. CI must show this one.
- The complete API unit suite, the web suite and the remaining integration suites. Left to CI.
- The CI result of the PR. It was not awaited.
