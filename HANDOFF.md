# Handoff: repairs before main, tickets and money

Branch `fix/repairs-tickets-and-money`, on top of `origin/fix/shared-parts-joined-58`. No pull request was opened.

| # | Point | Result |
|---|---|---|
| 1 | PDF within 20 s after a line was removed | **Fixed now** (`7fc145e3a5`), for quotes and invoices |
| 2 | Auto-renew shown as on although stored off | **Fixed now** (`b2bcf13b56`, `fe5e8e35aa`) |
| 3 | Picked due date lost on reload | **Fixed now** (`85b681eaa3`) |
| 4 | Late "Create invoice" | **Fixed now** (`5a295f05d3`) |
| 5 | Price of a quote line stays red after markup | **Fixed now** (`26edd996bd`) |
| 6 | "The device is still being checked" | **Fixed now** (`f52de161f4`) |
| 7 | Auto-fill answer thrown away on a refused add | **Fixed now** (`e66a474a21`) |
| 8 | Deleting a draft, then a red "not found" | **Fixed now** (`f0777e9d78`) |
| 9 | Clone / Accept on behalf off for 20 s | **Fixed now** (`7b6841f05e`, `fe5e8e35aa`) |
| 10 | Void question names only the contract | **Fixed now** (`5096506305`) |
| 11 | Quote editor 16 px too wide in German at 360 px | **Fixed now** (`926563575f`) |
| 12 | Void invoice still says "Deposit unpaid" | **Fixed now** (`9f59da717d`); the customer portal list is in "Lines for files of others" |
| 13 | Deleting several drafts: the question does not tell them apart | **Fixed now** (`2657bfcb01`); part was fixed already, see below |
| 14 | Resolving a ticket scrolls title and status away | **Fixed now** (`15349a3b09`) |
| 15 | Window for sending links to a page that the person may not open | **Fixed now** (`0ccfe68f1e`) |
| 16 | German quantities with a point | **Fixed now** (`4bfef90fda`) |
| 17 | Editing a line that somebody else deleted | **Fixed now** (`41e8769388`) |
| 18 | Name of a quote line at 360 px; delete sign in Time & Billing | **Fixed now** (`696aa53bd5`) |
| 19 | "Not proven yet": late estimate, failed read and another catalog item in the contract editor | Red, **fixed now** (`a2e4b36264`) |
| 19 | – left-out list lost after Cancel | Red, **fixed now** (`f500191a0e`, `fe5e8e35aa`) |
| 19 | – Tab on the timer button | Red, **fixed now** (`85405e6a75`) |
| 19 | – former due date picked again during a save | Red, **fixed now** (`b79859e76f`) |
| 19 | – a figure above the invoices reads the list twice | Red, **fixed now** (`0570542e7d`) |
| 19 | – one draft without billing fails the question before issuing | Red, **fixed now** (`6c96382547`) |
| 19 | – "older" work near midnight | **Left, not red.** See below |

`fe5e8e35aa` holds what the one review round found.

## Deviations

- **1, 8, 9.** Accept on behalf and Clone now also wait behind an ordinary save, as Send does. If the removal took the last item, Send and Accept say so and do not open. Waiting removals are dropped only once the draft itself was deleted or sent.
- **1.** The preview cannot leave a removed line out, because the server still has it. It says so, with a button that removes the line for good and shows the document again.
- **9, found in the review.** "Send now" during the countdown sent the quote with a line that was being removed. It now sends the removal first, and sends nothing early when the removal is refused; the countdown goes on.
- **7.** The answer of "Tidy with AI" for a refused line is still dropped, as before.
- **12.** A void invoice shows neither "Deposit paid" nor "Deposit unpaid".
- **13.** The list in the question already showed organization, state and total, and the start of the id was there. Only the notes about single drafts lacked organization and amount.
- **14.** It holds for the forms for time and for a waiting reason too, because they share the cause.
- **16.** Fields, the CSV and the counts that choose singular or plural keep the plain number.
- **17.** Removing a line that is gone already is no error on the server, so nothing changed there.
- **3.** Picking another ticket in the list with a refused date does not ask. Reload, Back and leaving the page do.
- **2.** Unticking auto-renew while the term or the notice is being saved is sent after that answer, so that "off" is always the last word.
- **19, "older" work.** "Older" and the work that goes on the invoice are cut at the same moment, 00:00 UTC of the first day. An integration test written for this and removed again had an entry at 23:59:59.5Z in "older" and entries at 00:00Z and 03:30Z on the invoice. Changing only "older" would list entries twice or not at all.
- **19, billing switched off.** Billing is switched per partner, so drafts of one choice can differ only for a person who sees several partners.
- There is no "Duplicate" for an invoice, only "Void and reissue", which is not offered for a draft.
- The message of the first commit holds `Refs #14905`, and so does the last one.

## Checks

On the final commit:

- **Web tests:** 553 of 553 files, 10874 passed, 1 skipped, 1 todo. These are the whole folders `billing`, `contracts`, `tickets`, `catalog` and `lib/i18n`, and every web test that reads the source from disk. The other web tests (the web app has 3785 test files) did not run here.
- **`pnpm pre-pr`:** 81 of 82 checks passed, among them the type check of the web app (`astro check`), of the API and of the portal, and the lint. The Go lint failed at first because a system header (`pcap.h`) was missing here. With the header installed it was run again alone: 0 issues. This branch changes nothing in `agent/`.

With the API as it is in the final commit:

- **API tests:** `routes/invoices` and the invoice services, 36 of 36 files, 990 passed.
- **API tests that read the source from disk:** 228 of 229 files, 8158 passed, 3 skipped, 1 failed. The failing one is `discovery-report.test.ts` ("a prune error never fails a run"). It locks a folder and expects an error, which does not come for an administrator, as whom these tests ran. This branch does not touch that code. It was not run as another user.
- **Integration tests:** `invoiceSourceChanges`, `invoiceTakesTheRightWork` and `invoiceBulkTimeChanges`, 3 of 3 files, 74 passed, on a local database.
- **Contract suites:** site scope (15 passed) and integration suite coverage (5 passed). The RLS suites did not run: no table and no query scope changed.

**Not checked:** nobody clicked through the finished branch in a browser. Only the widths (11, 18) and the scrolling (14) were measured in one.

Review: one round by a second reader, four findings, all four fixed in `fe5e8e35aa`.

## Seen red

Each new test ran on the new source (green) and on the source before it (red):

- 1: 12 tests. 2: 4. 3, 4 and 6: 6 together. 5: 2. 7: 3. 8: 2. 9: 6. 10, 12, 13, 15 and 16: 14 together. 11 and 18 (quote line): 2. 14: 1. 17: 1. 18 (time entry): 1.
- 19: the tests for the contract editor (4), the left-out list, the Tab key, the due date, the figure above the invoices, and one in the API.
- From the review: 6.

## To look at in a browser

1. **PDF, Clone, Accept on behalf** (1, 9). Data: a draft quote with two lines; a draft invoice with two lines. Remove a line and, while Undo is offered, press Download PDF: the PDF does not hold the line. On the quote, the same with Clone and with Accept on behalf: one press opens the window.
2. **Preview** (1). The same quote and invoice. Remove a line and open Preview: the notice says that it is still shown. "Show it without" takes it away, and the focus stays above the document.
3. **Send now** (9). Data: a draft quote of an organization with a billing contact under `example.com`. Confirm a send, remove a line on the Editor tab, press "Send now": the sent quote does not have the line.
4. **Delete a draft** (8). Remove a line, delete the draft within 20 s, wait 20 s on the list: no red message.
5. **Auto-renew** (2). Data: a draft contract with an end date, auto-renew off, term 12. Type 400 as the notice and tick the box: the reason stands under the notice. Type 30 and leave the field, reload: on, with 30.
6. **Due date** (3, 19). Data: an open ticket. Stop the API, pick a date, leave the field, reload the page: the browser asks.
7. **Late invoice** (4). Data: a ticket with billable time; slow the network down. Press "Create invoice" and open another ticket: you stay there, and a message leads to the draft.
8. **Markup** (5). Data: a quote line with a cost. Type a price that is refused, then a markup: the red mark goes.
9. **Linked device** (6). Data: the address of a new ticket with a device in it. Block the read of the own preferences: "Create ticket" can be pressed after the read has failed.
10. **Auto-fill** (7). Data: a manual line with a description, web search configured. Start auto-fill, press Add at once with a price that is refused: the answer fills the form.
11. **Void question** (10). Data: an issued invoice of an accepted quote that also bills a contract. The question names both. Look at it in German at 360 px as well.
12. **Quote editor at 360 px** (11, 18). Data: a draft quote with a long line name and a deposit. In German and in French the page does not move sideways; only the table of lines does, and the name is readable.
13. **Time & Billing at 360 px** (18). Data: a ticket with a time entry. The delete sign stands beside the figures and can be tapped.
14. **Resolve at 1280 x 800** (14). Data: a ticket with a long conversation. Choose Resolved: title and status stay in view. The same with logging time, and with Pending.
15. **Deleting several drafts** (13). Data: two drafts of different organizations, one of which bills a contract. The note names organization and amount.
16. **Quantities** (16). Data: an invoice, a quote and a ticket part with quantity 1.5, language German: 1,5 in each list.
17. **Line that somebody else deleted** (17). Data: one draft quote in two windows. Delete a line in one, change its price in the other: the message names it and the line goes.
18. **Timer by keyboard** (19). Data: a ticket. Go through Time & Billing with Tab: the start and stop button does not hold the focus.

## Decisions for the owner

1. **The first day of billing near midnight (19).** The period starts at 00:00 UTC, not at midnight where the partner is. Work done in the evening in America can fall on the next day. Recommendation: leave it for these repairs, and decide separately whether billing days follow the partner's time zone. That would change "older", the gathering of work and the timesheet together.
2. **Quantities in the customer's document (16).** The PDF and the customer view still write the number as it is stored. The labels of the document exist in English and Portuguese only. Recommendation: change it in `packages/shared/src/documents` together with the amounts, not here.
3. **Another ticket with an unsaved due date (3).** Recommendation: leave it; the other fields of the ticket do not ask either.

## Lines for files of others

**`apps/portal/src/lib/invoiceDeposit.ts`** (12, customer portal list). The state is needed, so take it in and say nothing for a void invoice:

```ts
export function depositBadgeState(inv: { depositDue: string | null; amountPaid: string; status?: string }): 'unpaid' | 'paid' | null {
  if (inv.depositDue == null || inv.status === 'void') return null;
```

`InvoiceList.tsx` already passes the whole invoice. Test for the sibling file:

```ts
it('says nothing for a void invoice', () => {
  expect(depositBadgeState({ depositDue: '50.00', amountPaid: '0.00', status: 'void' })).toBeNull();
});
```

**`apps/docs/src/content/docs/features/quotes.mdx`**, at the end of the "Undo delete" item:

> Downloading the PDF, **Send**, **Send now**, **Accept on behalf**, and **Clone** don't wait for the undo message: they delete the line for good first. The preview says when something you just removed is still shown, and **Show it without** deletes it for good.

**`apps/docs/src/content/docs/features/invoices.mdx`**, after the sentence "The time and parts on a voided invoice can be billed again.", in "Voiding and Reissuing":

> The question before voiding says what stays billed, also when the invoice comes from an accepted quote and bills a contract.

**`apps/docs/src/content/docs/features/contracts.mdx`**, at the end of the "Advance notice (days)" item:

> If the notice is refused, auto-renew is not saved either; the reason stands under the field, and correcting it saves both.

## Release note

**Fixed**
- Removing a line from a draft quote or invoice and then downloading the PDF, cloning, accepting on behalf, or sending now uses the document without that line.
- Deleting a draft right after removing a line no longer ends in an error.
- A contract no longer shows auto-renew as on when it was not saved.
- A due date that is not saved yet is asked about before the page is left, and "Create invoice" no longer takes you away from another ticket.
- A new ticket can be created when the permissions could not be read.
- Resolving a ticket keeps its title and status in view.
- Quantities are written in your language.
- A void invoice no longer says "Deposit unpaid".
- The quote editor fits a phone in German, and the names of lines have more room.
- Clearer questions before voiding an invoice and before deleting several drafts.

## Pull request text

**Title:** fix: repairs before main, tickets and money

**Body:**

Refs #14905

Repairs in quotes, invoices, contracts and tickets, one commit for each point and one for the review.

**Quotes and invoices**
- PDF, Clone, Accept on behalf and Send now delete a removed line for good first, instead of using a document that still holds it. The preview says when it still shows one.
- Deleting a draft drops the removals that wait for Undo.
- A price set by the markup takes its refusal away; an auto-fill waits for the line that is being added; a line that somebody else deleted is named as such and goes.
- Before voiding, the question names the quote and the contract. Before deleting several drafts, it names organization and amount.
- A void invoice says nothing of a deposit. Quantities are written in the language of the reader.
- The quote editor fits 360 px in German, and the name of a line has 182 px instead of 86.
- One draft without billing no longer fails the question before issuing several.

**Contracts**
- A refused notice no longer leaves auto-renew on that is stored off; correcting it saves both, and unticking is always the last word.
- A late estimate does not replace a newer one. A removed line cannot be edited, nor the schedule of an activated contract, when the contract could not be read again.

**Tickets**
- A due date that is not saved counts as unsaved work, and the former date can be picked again during a save.
- A late invoice leaves the person where they are. Work that it left out stays listed.
- A linked device no longer holds a new ticket when the permissions cannot be read.
- The conversation gives way to an open form, so title and status stay in view.

No migration, no new setting, no change to who may do what. New texts are in all 8 languages.

**Tests:** each point has a test that was red on the old source.
