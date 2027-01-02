# A draft notices what changed since, and a reissued invoice keeps what the customer signed

Branch `fix/invoice-after-the-draft`, from `origin/fix/shared-parts-joined-39`. No pull request, no migration.

| Point | Result | Where |
|---|---|---|
| 3. Written off, priced anew or deleted after the draft | **fixed now** | The question before Issue and the bulk question compare price as well as hours, and parts too; they name work that is not billable any more, has no rate any more, was deleted or belongs to another organization. The answer goes with the issue and is compared again under the locks. `SOURCE_ALREADY_BILLED` and `SOURCE_NOT_FOUND` name the line and link its ticket |
| 9. Reissuing the invoice of a quote | **fixed now** | Deposit, tax rate and terms are kept; payment link, public payment step and "View invoice" follow the replacement; both invoices link to each other |
| 5. Deleting the draft of a contract | **fixed now** (the sentence, single delete) | The period is not released, as decided |
| 16. Voiding the invoice of a quote | **fixed now** (single void) | A third sentence that points to "Reissue as a new draft" |
| 23. New due date and the accounting | **fixed now** (the sentence) | Beside the date field and after saving |
| One more place: `getInvoice`, tax rate | **fixed now** | The read runs in a savepoint, the catch is outside |

## Point 9: what each part does with the void and with the new invoice

Read from the code before the change.

| | The void invoice | The new invoice |
|---|---|---|
| Payment link of the quote | `createQuotePayLink` and the public payment step used only `quotes.converted_invoice_id`, so they met the void invoice: `NOT_PAYABLE`, no button. Open Stripe pages are ended before the void (`requestInvoiceSessionRevocation`, `assertInvoiceSessionsRevoked`) | Was never found. Now: nothing to pay while it is a draft, its deposit once it is issued |
| A deposit that was paid already | Any applied payment refuses the void (`INVOICE_HAS_PAYMENTS`); a refunded invoice cannot be voided. Both rules are unchanged | So it always starts with nothing paid, and the whole deposit is open. The charge is clamped to the balance |
| A saved automatic payment | A running collection refuses the void (`assertNoActiveCollection`). The plan that remains is closed by the sweep (`not_needed`, `invoice_voided`) | Gets its own plan and its own notice when it is issued (`planAutopayForInvoice`). As for every invoice, it covers the balance, not only the deposit |
| The accounting | The void is owed in the same transaction (`oweInvoiceVoid`) | The push is owed when it is issued (`oweInvoicePush`). It sends lines and tax; no deposit is sent for either |

Nothing here makes the copy unsafe, so the three values are copied.

A draft that was reissued by the old version goes on as it was: only the new reissue writes `terms` on a draft, and that is how the two are told apart.

## Deviations

1. **Public payment step.** `routes/quotesPublic.ts` has three changed lines: it took the invoice id from the quote itself, so a fix in `quotePay.ts` alone would have shown an amount that the Pay button then refused.
2. **New files:** `routes/invoices/sourceChangesSchema.ts`, `W/billing/sourceChanges.tsx`, `W/billing/RefusedLinesDialog.tsx`. `routes/quotes/quotes.ts` gives the page the live invoice; `invoiceTypes.ts` and `quoteTypes.ts` (web) have optional fields.
3. **`InvoicesPage.bulk.test.tsx`:** three expectations have the new words, because the tests of `BulkIssueQuestion` are in it. `InvoicesPage.tsx` itself is unchanged.
4. **A price or quantity that somebody typed on the draft line** also brings the question, as typed hours did before. A line never changes without the person's press; the ticks start set, as today.
5. **A changed description is not compared.** It bills nothing else.
6. **Hidden lines** are named only when the invoice cannot be issued with them.
7. **Changing the currency of a reissued draft drops its deposit**, which is an amount in the old currency. Before, no draft had one.
8. **A customer who became tax-exempt after signing** keeps the signed rate on the reissue. See decision 2.
9. **The sentences for a contract** (void and delete) are now shown when the invoice really claims a period, not for every contract line: a line that was added by hand claims none, and the next run still bills it.
10. **The refusals for time that awaits approval or is held for a block of hours** name lines instead of ids too. They were in the same function.
11. Automated callers that send no answer (AI tools, older pages, API clients) issue as before.

## Checks

| Check | Result |
|---|---|
| API integration on PostgreSQL: every file that imports the changed services or routes | 88 of 89 files, 1,214 tests passed. The 89th, `services/autopay/reservation.integration.test.ts`, is in no test configuration of the repository, so nothing runs it |
| API unit and contract tests: the changed folders, and every test that reads the source from disk | 856 of 856 files ran. 852 passed; 1 was a field list of mine and is corrected (274 passed). The other 3 (`config/validate`, `mcpGuidancePromptTools`, `quotePdf.classicRegression`, 475 tests) fail in the same number on the base commit |
| Row-level security coverage, site scope coverage, suite coverage | 117, 15 and 5 tests passed |
| Time zone suite, in New York time | 58 of 58 files, 2,007 tests passed |
| Web: all of `components/billing`, and every test that reads the source from disk | 386 of 386 files, 7,740 tests passed |
| `astro check` in `apps/web` | no errors |
| `pnpm pre-pr` | 78 passed, 0 failed, 0 skipped (Go lint needed the system package `libpcap-dev` on this machine) |
| Review | one round by a subagent, 6 findings: 5 corrected, 1 is in a file of others (`listQuotes`, below) |

After the last web check only one API test file changed.

## Seen red first

- **3:** `invoiceSourceChanges.integration.test.ts`, 13 of 14 failed on the old code: no difference reported after "not billable", a lower rate and a changed part; a raw id in the refusal; the answer not accepted. USD and JPY.
- **9:** `invoiceQuoteReissue.integration.test.ts`, 9 of 13 failed: 1,200.00 instead of 1,100.00, no deposit, the terms of today, `NOT_PAYABLE` from the payment link, no live invoice. The 4 that passed say what must stay as it is. USD and JPY.
- **9, after the review:** a draft of the old version whose rate was the same at the reissue would have kept it. Found by reading; the test was written together with the correction and not seen red.
- **5 and 16:** the two web tests failed with the old sentence.
- **23:** `invoiceDetailReads.integration.test.ts` failed without the field; 2 of 6 web tests failed without the sentence.
- **One more place:** the same file, 500 instead of 200 when PostgreSQL refuses the query.

## To look at in a browser

Nothing was looked at in a browser.

1. A draft with one hour at 100.00 and one part 1 × 300.00. Set the hour to not billable, change the part to 2 × 30.00. Press Issue: both rows with both prices, both ticks set. Untick one, press "Update the ticked lines": the next question shows the new total.
2. The same draft, delete the part in the ticket, press Issue: its tick is fixed and there is no "Keep the invoice as it is". With a screen reader the tick says why.
3. Two tabs: open the question in one, change the rate in the other, answer: the page says that something changed again and asks again.
4. Two drafts with the same hour; issue one, then the other: the window names the line and links the ticket. With a role without tickets: no link.
5. Bulk issue of three drafts (one changed, one with a deleted part, one unchanged) at 375 px width: the table scrolls in its box, the buttons stay reachable.
6. A quote with 50 % deposit, 10 % tax and terms, accepted. Change the organization to 20 %. Void with "Reissue as a new draft": the draft shows 10 %. Issue: deposit strip, 1,100.00 and the signed terms. Both invoices link to each other; the quote opens the new one.
7. The public link of that quote, with Stripe connected: no Pay button while the new invoice is a draft, the deposit after it was issued.
8. The void window for an invoice from a quote, from a contract and from a ticket: three different sentences.
9. "Delete draft" on a draft that the contract run made: the sentence about the period.
10. An invoice that was sent to QuickBooks or Xero: click the due date; the sentence is under the field and in the message after saving. Long German text at 375 px.

## Decisions for the owner

1. **Should AI tools and API clients that issue without an answer be refused when something changed?** Today they issue the draft as it stands. Recommendation: leave it, and let the AI tool read `changes` first (line below).
2. **A customer who became tax-exempt after signing, or a tax rate that the law changed.** The reissue keeps what was signed, as asked. There is no field to change the rate of one draft. Recommendation: keep it; for the exempt customer make a new invoice by hand.
3. **"Excluded from automatic payment" is not copied to a reissued invoice**, for any invoice. Recommendation: copy it; a customer who was told that nothing is collected should not be charged after a correction.
4. **Deleting the draft that replaced the invoice of a quote** loses the lines for good: the old invoice is void and cannot be reissued again. Recommendation: a sentence in the delete question, or allow the reissue again when its draft is gone.

## Lines for files of others

- **`InvoicesPage.tsx`, bulk void (16):** after the contract note, in the same style: `{t('invoicesPage.bulkVoid.quoteNote', { reissue: t('invoiceDetail.void.reissue') })}` with the English text "The lines of a quote are not released. To bill them again, open the invoice and void it there with \"{{reissue}}\"." in 8 languages.
- **`InvoicesPage.tsx`, bulk delete (5):** add to `invoicesPage.bulkDelete.message`: "The billing period of a contract stays billed: to bill it, correct the draft instead."
- **`InvoiceEditor.tsx` (3):** "Refresh from time entries" still counts work that is no longer billable without naming it. It can read `changes` of `GET /invoices/:id/time-changes` and use `sourceValue` and `comesOffText` of `sourceChanges.tsx`. A reissued draft can show its deposit from `invoice.depositDue`.
- **`services/invoiceListQuery.ts`:** `draftsWithTimeLines` has no caller in the product any more and can go.
- **`services/quoteService.ts`, `listQuotes`:** the deposit badge joins `invoices.id = quotes.converted_invoice_id`, so after a reissue it reads the void invoice and stays "Deposit unpaid". Resolve the void rows of the page with `resolveLiveInvoice(convertedInvoiceId, orgId)` of `invoiceSource.ts`, and read `depositDue` and `amountPaid` of that invoice.
- **`routes/portal/invoices.ts`, `invoiceDerivedTitleSql`:** the title of the quote is found by `q.converted_invoice_id = invoices.id`; a reissued invoice shows its first line instead. Add `or q.converted_invoice_id = invoices.replaces_invoice_id` (one hop).
- **`services/aiToolsBilling.ts`:** before `issue_invoice`, return `changes` of `getInvoiceSourceChanges(invoiceId, actor)` and let the answer go in as `sourceChanges`.
- **`D/reference/api.mdx`, the two bulk rows:** "For up to 50 invoices, the drafts in which time or parts changed since (`changes`; `data` has only the hours)" and "A draft in which something changed needs an answer in `timeChanges`; without one it is not issued and is named in `leftOutForHours`."
- **23, the full fix:** an owed update of its own kind in `accountingInvoiceOutbox.ts` and `accountingSyncWorker.ts`. `updateIssuedDueDate` is the place that would owe it.

## Release note

- Before a draft is issued, Breeze now asks about everything that changed since it was made: hours, rates, the price and quantity of parts, and work that was written off or deleted. This also works for several invoices at once.
- If a line cannot be billed, Breeze names it and links its ticket.
- Voiding and reissuing the invoice of an accepted quote keeps the deposit, the tax rate and the terms that your customer signed. The quote and its payment link lead to the new invoice. Drafts that were reissued before this version keep their amounts.
- Clearer words when you delete a contract's draft, void the invoice of a quote, or change the due date of an invoice that is in your accounting.

## Pull request text

fix(billing): a draft notices what changed, and a reissued quote invoice keeps what was signed

Refs #14905

**A draft asks before it bills something old.** The question before Issue compared only hours. It now compares price and quantity of time entries and parts, and names work that is not billable any more, was deleted or moved. The answer is sent with the issue and compared again under the row locks; if something changed in between, nothing is written (409 `TIME_ENTRY_CHANGED`) and the page asks again. The bulk issue works in the same way. `SOURCE_ALREADY_BILLED` and `SOURCE_NOT_FOUND` name the line, never an id.

**A reissued quote invoice keeps deposit, tax rate and terms.** They are copied when the invoice came from an accepted quote, directly or through an earlier reissue. The signed rate stays through edits and issuing. Applied payments still refuse the void. Payment link, public payment step and "View invoice" of the quote follow the replacement.

**Words that are true.** Deleting a contract's draft, voiding a quote's invoice, and changing the due date of an invoice that is in the accounting say what happens.

**A failed tax preview** no longer answers 500 for the whole invoice.

Compatibility: all new response fields are optional for the page; requests without them behave as before. No migration. No stored amount changes by the upgrade.

Tests: three new integration suites on PostgreSQL in USD and JPY, seen red first, and web tests for each window.

## Round 2

| Point | Result |
|---|---|
| 1. Overage invoice of a block of hours | **fixed.** `billsPeriod` is also true when an invoice of the chain is the `overage_invoice_id` of a period of the same organization. Delete and void both warn. Tests over the real close-out sweep, in USD and JPY: after a delete and after a void with a reissue, the next sweep bills nothing and the hours stay with the block |
| 2. What was typed in the email | **fixed**, one condition in `InvoiceActions.tsx`. The question now opens over the message and no longer closes it. Everything typed stays, also Cc, subject and the ticks |
| 3. "Deposit unpaid" on a draft | **fixed**: no badge on a draft |
| 4. A tick that raises a price | **fixed**, single and bulk: where the price of one unit would go up, the tick starts empty, also when the hours changed on the same line |
| 5. Excluded from automatic payment | **fixed**: every reissued invoice takes it over. `routes/invoices/autopay.ts` is unchanged |
| 6. Deleting the draft that replaced a quote's invoice | **fixed**, 8 languages. Only when the draft replaced an invoice: a quote of recurring lines alone leaves a draft that replaced nothing, and there the sentence would be wrong |
| 7. Tests | **added**: two connections at the same time (4 cases), a written-off line that is kept and issued (USD, JPY), the public payment step on PostgreSQL (USD, JPY) |
| 8. Lines for others | **done**: bulk void, `draftsWithTimeLines` removed, AI tool, `reference/api.mdx`, docs index |

This replaces above: deviations 11, decisions 1, 3 and 4, and the lines for `InvoicesPage.tsx` (bulk void), `invoiceListQuery.ts`, `aiToolsBilling.ts` and `reference/api.mdx`.

### To know

1. **The bulk delete has no sentence about a contract's period on this branch.** `InvoicesPage.tsx` shows only `invoicesPage.bulkDelete.message`, and its text does not mention it. I changed nothing, because you wrote that it is there. If it is on another branch, all is well. If not, the line above under "Lines for files of others" still applies.
2. **AI tool.** `get_invoice` names the changes of a draft in `sourceChanges`, so they are known before anyone approves the issue. `issue` without an answer returns `changes` and issues nothing when something changed. With `sourceChanges: { kept, taken }` the service compares the answer under the locks. `taken` are lines that the tool already changed with `update_line` or `remove_line`; the tool has no action of its own for that. API clients that call `POST /invoices/:id/issue` without an answer still issue as before.
3. **Files outside the list:** `aiToolSchemas.ts` and `aiAgentSdkTools.ts` have one line each, or the answer would be dropped before it reaches the tool. `sourceChangesSchema.ts` moved from `routes/invoices/` to `services/invoiceSourceChangesSchema.ts`, because a service reads it now. `features/ai-tools.mdx` has one sentence.
4. The period of another organization cannot be tested: a foreign key of the database refuses it. The query compares the organization all the same.

### Checks

| Check | Result |
|---|---|
| API integration on PostgreSQL: every file that imports the changed services or routes | 90 of 90 files, 1,243 tests passed. Not in it: `services/autopay/reservation.integration.test.ts`, which is in no test configuration |
| API unit and contract tests: the changed folders, the AI tools, and every test that reads the source from disk | 1,555 of 1,555 files ran, 1,553 passed. `mcpGuidancePromptTools` and `quotePdf.classicRegression` fail with the same message on the base commit. `config/validate` was left out: it fails on this machine, also on the base commit (round 1) |
| Row-level security coverage, site scope coverage, suite coverage | 117, 15 and 5 tests passed |
| Web: all of `components/billing`, and every test that reads the source from disk | 386 of 386 files, 7,745 tests passed |
| `pnpm pre-pr`, with the type check of every package | 78 passed, 0 failed, 0 skipped |

No review by a subagent in this round.

### Seen red

- **1:** 4 tests failed, `billsPeriod` false instead of true.
- **2, 3, 4, 6, 8:** each web, unit and PostgreSQL test failed on the old code for the named reason.
- **5:** failed for "excluded"; "not excluded" passed before and after.
- **7:** these describe what was right already, so they passed at once. Each was then seen red against code that I broke for it and restored: without the row locks, without the step to the live invoice, and with a refusal of written-off lines. One of the four cases with two connections passed also without the locks ("issue", where the other connection writes the value that was shown).

### To look at in a browser

1. A draft with one hour. Press Issue & Send, type a recipient and a message, lower the rate in another tab, press Send: the question lies over the message. Answer it: the message is as typed. Also with the keyboard (Escape closes only the question) and at 375 px.
2. A draft with a typed discount and a changed hour: one tick empty, one set. The same in the bulk question after "Update the ticked lines".
3. The bulk void at 375 px: three paragraphs above the reason.
4. The draft of a reissued quote invoice: the sentence in Delete draft, and no deposit badge in the list.

### Lines for files of others that remain

`services/quoteService.ts`, `routes/portal/invoices.ts` and `W/billing/InvoiceEditor.tsx`, as above.

### Release note, corrected

- Before a draft is issued, Breeze now asks about everything that changed since it was made: hours, rates, the price and quantity of parts, and work that was written off or deleted. This also works for several invoices at once. A line whose price would go up is not ticked at first, so that a discount you typed stays.
- When you issue a single invoice and a line cannot be billed, Breeze names the line and links its ticket. When you issue several at once, such an invoice is counted among those that were not issued.
- Voiding and reissuing the invoice of an accepted quote keeps the deposit, the tax rate and the terms that your customer signed. The quote and its payment link lead to the new invoice. Drafts that were reissued before this version keep their amounts.
- An invoice that you excluded from automatic payment stays excluded when you reissue it.
- Clearer words when you delete a contract's draft or the draft that replaced a quote's invoice, when you void the invoice of a quote or of hours over a block, and when you change the due date of an invoice that is in your accounting.
- The AI assistant tells you what changed on a draft and does not issue it before you have answered.

### Pull request text, corrected

fix(billing): a draft notices what changed, and a reissued quote invoice keeps what was signed

Refs #14905

**A draft asks before it bills something old.** The question before Issue compared only hours. It now compares price and quantity of time entries and parts, and names work that is not billable any more, was deleted or moved. The answer is sent with the issue and compared again under the row locks; if something changed in between, nothing is written (409 `TIME_ENTRY_CHANGED`) and the page asks again, with the email that was being written left as it was. The bulk issue works in the same way. Where the source would raise the price of one unit, the tick starts empty. When a single invoice is issued, `SOURCE_ALREADY_BILLED` and `SOURCE_NOT_FOUND` name the line and link its ticket where the reader may open it; no refusal shows an id.

**A reissued quote invoice keeps deposit, tax rate and terms.** They are copied when the invoice came from an accepted quote, directly or through an earlier reissue. The signed rate stays through edits and issuing. Applied payments still refuse the void. Payment link, public payment step and "View invoice" of the quote follow the replacement. Every reissued invoice, from a quote or not, stays excluded from automatic payment if the old one was.

**Words that are true.** Deleting a draft and voiding an invoice say what is not released: the period of a contract, the hours over a block that ended, the lines of a quote. Changing the due date of an invoice that is in the accounting says that it has to be changed there too.

**AI tools.** `get_invoice` names what changed on a draft, and `manage_invoices` does not issue it before it gets an answer in `sourceChanges`.

**A failed tax preview** no longer answers 500 for the whole invoice.

Compatibility: all new response fields are optional for the page, and requests to the API without an answer behave as before. Only the AI tool now asks first. No migration. No stored amount changes by the upgrade.

Tests on PostgreSQL:

| Suite | Currency |
|---|---|
| `invoiceSourceChanges`: what changed, kept, taken over; the AI tools | USD and JPY |
| `invoiceSourceChanges`: two connections, repeated check, refusals, several drafts at once, other tenants | USD |
| `invoiceQuoteReissue`: amounts, deposit, terms, corrected lines, public payment step | USD and JPY |
| `invoiceQuoteReissue`: no deposit, no tax, tax-exempt, older drafts, exclusion from automatic payment, links, applied payments | USD |
| `invoiceQuoteReissue`: change of currency of a reissued draft | USD to JPY |
| `invoiceDetailReads`: overage of a block of hours | USD and JPY |
| `invoiceDetailReads`: failed tax read, accounting, period of a contract | USD |
