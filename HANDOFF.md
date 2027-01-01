| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | /billing/invoices, the question before the ticked invoices are issued | S4: corrected hours are not mentioned | fixed (web and API) | The question names each draft with corrected hours and offers: leave out (the default), keep the invoice hours, use the timesheet hours per line. |
| 2 | /organizations/[id], Billing tab, the same invoice list | S4: the same question | fixed (web and API) | The same component with a locked organization. |
| 3 | /billing/autopay | S7: the chosen organization is ignored | fixed (web and API) | The list, the ticks, "Send now" and its question hold only the organization in view. |
| 4 | /billing/invoices, figure "Outstanding" | S15: cannot be opened | fixed (web and API) | Opens `status=open`, the condition of the figure. |
| 5 | /billing/invoices, filter | S15: "Issued" cannot be filtered | fixed (web and API) | New value "Issued, not emailed". "Sent" now lists only the rows that say "Sent". |
| 6 | /billing/quotes, figure "Out for signature" | S15: cannot be opened | fixed (web and API) | Opens `status=awaiting`, the condition of the figure. |
| 7 | /billing/autopay, "Send request" for ticked rows | S18: sends without a question | fixed (web) | The page's own `ConfirmDialog` with the names. |
| 8 | /billing/autopay, "Resend request" | S18: sends without a question | fixed (web) | The same question. |
| 9 | /billing/invoices/[id] | S25: "Set up" opens a page without Stripe | fixed (web) | Opens `/integrations#stripe`. The link is shown to those who may connect Stripe (`billing:manage`). |
| 10 | Settings → Billing → Connections | S25: names Stripe, opens Accounting | fixed (web) | A section of its own for online payments opens `/integrations#stripe`. The accounting text names QuickBooks and Xero. |
| 11 | /billing/quotes/[id], the send window, both texts | T11 (only this part): "connect Stripe" opens the overview | fixed (web) | Both links open `/integrations#stripe`. |

None of the points was fixed already in the base.

# Money lists: handoff

Branch `fix/money-lists-open-figures`, on top of `origin/fix/shared-parts-joined-16`. No pull request, per brief. `origin/main` was not merged.

## What was asked and where it stands

- S4: done. One read for the ticked ids (at most 50, as the bulk). A draft without an answer to exactly the shown hours is not issued and is named; the others are issued.
- S7: done. An organization that the caller may not see answers as the invoice list does.
- S15: done. The figure and the list use one shared condition; a real database test compares them. An unknown value answers 400.
- S18: done. The question says that an earlier link stops working for organizations that were asked before. The code shows that it does: a new request revokes the links of the enrollment (`apps/api/src/services/autopay/enrollmentLifecycle.ts`, `revokeBillingLinkTokens`).
- S25 and the named part of T11: done.

## Review

Review run: in-session reviewer subagent. Four important findings, all fixed, each with a test that was red first:

1. A "keep the invoice hours" answer was still accepted when the line no longer differed, so a draft could go out with other hours than those the person kept. The differences must now be exactly the ones that were shown.
2. When hours were taken over and the issue was then refused, the audit entry was marked as not saved, and nobody was told. The entry now belongs to the takeover's own transaction, and the answer names those drafts (`hoursTakenNotIssued`).
3. A figure kept the search and the dates, so it could open fewer rows than it counts. It now opens its rows alone. Drafts and Overdue do the same.
4. After a switch of the organization the follow-up messages had no names.

Small findings: fixed were an answer for an invoice that is not in `ids` (400), ids named twice in the answer, the wording about earlier links, the permission in the docs table, and a test with the real request function. Left: if a draft is deleted during the read for the question, the question says "could not check" and offers Retry; the server still leaves out what is not answered.

## Checks

| Check | Result |
|---|---|
| Shared: `validators/{invoices,quotes}.test.ts` | 2 files, 162 passed |
| API: contract tests, `src/routes/invoices`, `src/routes/autopay`, `billingListRoutes` | 312 files, 10192 passed, 3 skipped |
| API: the tests of `invoiceService` | passed with the first API commit (16 files with the routes, 671 passed and 1 failed; the failure was a mock left over in a new test, fixed) |
| Integration, real database: `invoiceBulkTimeChanges`, `billingListTotals`, `index.autopay` | 3 files, 33 passed, on the final code |
| Integration, real database: `billingListPaging`, `invoiceRefreshTimeLines` | passed on the first API commit, not repeated after the review |
| API typecheck in two halves | `tsconfig.src.json`: 0 errors. `tsconfig.tests.json`: 0 errors |
| Web: `components/billing`, `components/shared`, `lib/__tests__`, `lib/i18n`, `src/locales`, and every test that reads source from disk | 519 of 519 files, 9275 passed, 1 skipped, 1 todo |
| Lint | web: all of `src`, clean. API: the changed files, clean |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr`, after the last code change | 68 passed, 0 failed, 0 skipped |

**Seen red first:** shared 4, API routes 17, web 29; after the review 4 in the API and 4 in the web.

**Refused calls:** none.

## NOT verified

- Nothing was looked at in a browser. The layout at 390, 1024 and 1280 px was not measured.
- The new database tests were run only after the implementation; they were not seen red.
- The Playwright specs were not run. None of them uses a control that changed.
- The whole API suite and the whole web suite are left to CI.
- The translations were not read by a native speaker.

## Deviations

- "Sent" in the invoice filter asks for a further list value, `issued_emailed`, so that it lists exactly the rows that say "Sent". `status=sent` in the API keeps its meaning.
- `POST /invoices/bulk-issue` no longer issues a draft with corrected hours when the caller sends only `ids`. It is skipped and named in `leftOutForHours`. This also holds for API clients.
- Drafts and Overdue also open their rows alone now, as the two new figures do.
- Two pages under `apps/docs` were changed, because their text was wrong after this.
- Changed neighbours: `billing/quotes/quoteColumns.tsx` (filter values); new `billing/BulkIssueQuestion.tsx`.

## Something for another file

Between the check of the hours and the lock inside `issueInvoice`, a time entry can still change. The answer names such an invoice (`hoursChangedWhileIssuing`), but it is issued. To close this, `issueInvoice` in `apps/api/src/services/invoiceService.ts` needs an option, checked where it computes `timeEntryChanges` under its lock:

```ts
if (opts.expectedTimeChanges && !sameTimeChanges(timeEntryChanges, opts.expectedTimeChanges)) {
  throw new InvoiceServiceError('The hours of a time entry changed again.', 409, 'TIME_ENTRY_CHANGED');
}
```

`routes/invoices/bulk.ts` would pass the kept lines; `sameTimeChanges` is its `sameAsShown`.

## What to look at in a browser

Also look at each at 390, 1024 and 1280 px.

1. `/billing/invoices`. Data: open, overdue, draft and paid invoices in two currencies. Click "Outstanding": the number of rows is the number on the figure. Type a search: the figure is no longer marked. Click it again: the search is gone.
2. The same page. Data: one invoice issued without an email, one issued with an email. Filter "Issued, not emailed" and then "Sent": each shows only the rows with that word.
3. The same page. Data: three drafts from time entries; correct the hours of two entries afterwards. Tick all three, Issue. Two drafts are named and "Leave out" is chosen. Confirm: only the third is issued, the other two stay ticked.
4. The same again, with "Use the timesheet hours" and one line unticked for one draft, and "Keep the invoice hours" for the other. Compare the totals of the issued invoices.
5. The same with a user who may send but not edit invoices: "Use the timesheet hours" is not offered.
6. With the question open, correct another entry in a second window, then confirm. The draft is not issued and is named in a new question.
7. `/billing/quotes`. Data: sent, viewed and accepted quotes. Click "Out for signature".
8. `/billing/autopay`. Data: two organizations, one never asked, one asked before whose email failed. Choose one organization at the top: only its row stays. Choose all, tick both, "Send request": both names, and the text about an earlier link only at the one asked before. Then "Resend request".
9. An issued invoice in an account without Stripe: "Set up" opens the Stripe connection. Without the right to manage billing there is no link.
10. Settings → Billing → Connections: "Open the Stripe connection".
11. Send a quote without Stripe, once with and once without a deposit: the link opens the Stripe connection.

## What the next waves must know

- A figure that opens its list uses `statusAlone` and `showsStatusAlone` in `billing/shared/statusFilter.ts`. `withStatus` is gone.
- A new derived status goes into `invoiceStatusCondition` or `quoteStatusCondition`, for the figure and the list together.
- `GET /invoices/bulk-time-changes?ids=` and `timeChanges` in `POST /invoices/bulk-issue` are new.
- A test that renders `AutopayListPage` with a mock of `stores/auth` needs `registerOrgIdProvider: vi.fn()`.

## Decisions for the owner

1. **Bulk issue through the API.** Drafts with corrected hours are left out when a client sends only `ids`. Recommendation: keep it. Otherwise hours go out that nobody agreed to.
2. **"Sent" in the filter** shows only emailed invoices; those issued without an email are under "Issued, not emailed". Recommendation: keep it, the filter and the rows then say the same.
3. **The default for a draft with corrected hours is "Leave out".** Recommendation: keep it. One button answers for all drafts.
4. **Close the last gap in `issueInvoice`** (see "Something for another file"). Recommendation: yes, as a small change of its own.

## Release note

Issuing several invoices at once now names the drafts whose hours were corrected, and lets you leave them out, keep the invoice hours, or use the timesheet hours. The "Outstanding" and "Out for signature" figures open their lists, invoices issued without an email can be filtered, and automatic payment follows the organization you chose and asks before every request.

## Pull request text

fix(billing): money figures open their rows, and questions name what happens

````markdown
## Summary

- Issuing several invoices names the drafts whose hours were corrected since they were made. For each one the person leaves it out, keeps the invoice hours, or uses the timesheet hours. A draft without an answer to exactly the shown hours is not issued and is named; the others are issued.
- "Outstanding" and "Out for signature" open exactly the rows they count. The figure and the list use one shared condition. "Issued, not emailed" can be filtered, and "Sent" lists the rows that say "Sent".
- The automatic payment list follows the organization in view. "Send request" and "Resend request" ask first, with the names, and say when an earlier link stops working.
- The "connect Stripe" links on the invoice, in Settings → Billing → Connections and in the quote's send window open the Stripe connection.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way. No migration. `POST /invoices/bulk-issue` now skips a draft with corrected hours unless the caller answers for it in `timeChanges`; this also holds for API clients that send only `ids`.

**Blast radius:** partner billing

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: the suites below
- [x] Added new tests
- [ ] Manual testing

Evidence:

- Shared validators: 2 files, 162 passed
- API contract tests with the invoice, autopay and billing list routes: 312 files, 10192 passed, 3 skipped
- Real database (`invoiceBulkTimeChanges`, `billingListTotals`, `index.autopay`): 3 files, 33 passed. They compare each figure with the rows of its list.
- API typecheck in two halves: 0 errors
- Web (billing, shared, `lib/__tests__`, i18n, locales, all tests that read source from disk): 519 of 519 files, 9275 passed
- ESLint clean, `astro check` 0 errors, `pnpm pre-pr` 68 passed, 0 failed

Not verified:

- Nothing was looked at in a browser; the layout at 390, 1024 and 1280 px was not measured.
- The Playwright specs were not run. None of them uses a changed control.
- The whole API suite and the whole web suite are left to CI.
- A time entry that changes between the check and the lock of the issue is named afterwards, not prevented.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] Settings (rule 9): no setting is added. The Connections tab gets one link to the home of the Stripe connection (`/integrations#stripe`). Places where it is configured: 1 before, 1 after.
- [x] Lists and overlays: list pages with the shared `ObjectList`, `FilterBar`, `StatCard` and `ConfirmDialog`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

Review run: in-session reviewer subagent

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MhAz4WuzkNiTDtwDZn
````

## Closed or open

- S4: **closed**
- S7: **closed**
- S15: **closed**
- S18: **closed**
- S25: **closed**
- T11: **open**. Only the part about sending a quote was in this package, and that part is done; the rest of T11 was not looked at.

## Round 2

All eight points were true (point 6 in its words). Each got a test that failed first, then the fix.

| Point | What changed | Seen red |
|---|---|---|
| 1. Last check outside the lock | `issueInvoice` takes `timeChanges: { kept, taken }`. It compares on the locked lines and time entries, before anything is written, and refuses with `TIME_ENTRY_CHANGED`. The draft stays a draft and is named in `leftOutForHours`. Callers that pass nothing behave as before. `hoursChangedWhileIssuing` and its text are gone. | Route tests, and two cases on a real database: a second connection corrects the entry while the issue waits for its row. The old code issued both. |
| 2. Amounts of the question | The answer carries `lineTotal` and `entryTotal` too. They are compared under the same lock, and when hours are taken over. An answer without amounts is refused (400). | Route and web tests, and a changed price on a real database. |
| 3. A failed check | The confirm button stays disabled while the hours could not be read; Retry and Cancel are there. The text says so, in 8 languages. | 3 web cases: a refusal, a lost connection, an answer without a list. |
| 4. Organization in view | The page keeps only the rows of the chosen organization before it stores them. | 1 web test. |
| 5. No answer to "Send request" | The page says that it is not known whether the request went out, with the names, and reads the list again. Nothing can be sent until the list was read. An answer that is not a result counts as none. The question before a resend stays. | 5 web tests. |
| 6. Words of the filter | "Issued, not emailed" is now "Issued, not sent": the words of the rows, in 8 languages. The documentation no longer says that "Sent" means emailed. | 8 cases, one for each language. |
| 7. Which draft was refused | The answer has a new field `notIssued`, as the shared bulk helper gives only counts. The page names these invoices and keeps them ticked. | 1 route test, 3 web tests. |
| 8. Figures and rows | A click on a figure reads the totals again with the list, once each, on invoices and quotes. | 2 web tests. |

### Notes

- **Point 1:** lines that took the timesheet hours over are checked as well: under the lock they must still have the hours and the amount that were shown. The route keeps its earlier comparison only before a takeover, so that no hours are taken over into a draft that is then left out.
- **Point 1:** if something changes between the takeover and the issue, the draft already has the timesheet hours. It is then named in both `leftOutForHours` and `hoursTakenNotIssued`.
- **Point 6, not changed:** `services/invoicePdf.ts` sets the time of sending also when no email could go out (no billing contact, or no email service). Such an invoice reads "Sent". The page warns at the moment of sending, but nothing in the list shows it later. To show it, the server would have to store the result of the sending beside its time. The list values in the API keep their names, `issued_not_emailed` and `issued_emailed`; their comments now say what they mean.
- **Point 7:** with up to 50 refused invoices the message is long. The ticks show the same invoices.
- Two existing tests were changed on purpose: a bare 500 after "Send request" is now "not known" and no longer "failed", and a failed check no longer allows the issue.

### Checks of round 2

| Check | Result |
|---|---|
| Web: `components/billing`, `components/shared`, `lib/__tests__`, `lib/i18n`, `src/locales`, and every test that reads source from disk | 519 of 519 files, 9289 passed, 1 skipped, 1 todo |
| API: contract tests, `routes/invoices`, `routes/autopay`, `billingListRoutes`, `services/invoice*`, `services/quoteListQuery` | 334 files, 10805 passed, 3 skipped |
| Integration, real database: `invoiceBulkTimeChanges`, `billingListTotals`, `index.autopay`, `billingListPaging`, `invoiceRefreshTimeLines`, `hourBlockIssueHold`, `invoiceService.issue` | 7 files, 88 passed, on the final server code. `invoiceBulkTimeChanges` (6 passed) was run again after one more case was added to a test. |
| Shared: the invoice and quote validators | 4 files, 178 passed |
| API typecheck, one half after the other | `tsconfig.src.json`: 0 errors. `tsconfig.tests.json`: 0 errors |
| Lint of the changed folders and files, web and API | clean |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr`, after the last change | 68 passed, 0 failed, 0 skipped |

Seen red first: API 19 unit tests and 4 on a real database; web 24.

**Not verified:** nothing was looked at in a browser, the Playwright specs were not run, the whole API and web suites are left to CI, and the translations were not read by a native speaker.

### What no longer holds above

- "Something for another file" and the owner's decision 4 are done.
- In row 5 of the table, in the browser steps and in decision 2, "Issued, not emailed" is now "Issued, not sent". Decision 2: "Sent" shows the invoices whose sending was started.
- More to look at in a browser: a failed check in the issue question (block the request `bulk-time-changes`), and "Send request" with the connection cut.

### Corrected sentences for the pull request text

Summary, first point, in place of its last two sentences:

> A draft without an answer to exactly the shown hours and amounts is not issued and is named; the others are issued. The issue itself compares them under its lock. Invoices that could not be issued are named and stay ticked, and nothing can be issued while the hours could not be checked.

Summary, second point, in place of its last sentence:

> "Issued, not sent" can be filtered, and "Sent" lists the rows that say "Sent". A click on a figure reads the figure again with its rows.

Summary, third point, add at the end:

> When no answer comes to a request, the page says that it is not known whether it went out, and nothing can be sent until the list was read again.

Testing, the evidence:

> - Shared validators: 4 files, 178 passed
> - API contract tests with the invoice, autopay and billing list routes and the invoice services: 334 files, 10805 passed, 3 skipped
> - Real database: 7 files, 88 passed. They compare each figure with the rows of its list, and correct hours on a second connection while an issue is waiting.
> - API typecheck in two halves: 0 errors
> - Web (billing, shared, `lib/__tests__`, i18n, locales, all tests that read source from disk): 519 of 519 files, 9289 passed
> - ESLint clean, `astro check` 0 errors, `pnpm pre-pr` 68 passed, 0 failed

"Not verified": remove the line "A time entry that changes between the check and the lock of the issue is named afterwards, not prevented."

### Corrected release note

> Issuing several invoices at once now names the drafts whose hours were corrected, and lets you leave them out, keep the invoice hours, or use the timesheet hours. Invoices that could not be issued are named and stay selected. The "Outstanding" and "Out for signature" figures open their lists, invoices that were issued but not sent can be filtered, and automatic payment follows the organization you chose and asks before every request.
