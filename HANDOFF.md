# An invoice says what it takes, what it leaves out, and that the work is on a draft already

Branch `fix/invoice-takes-the-right-work`, from `origin/fix/shared-parts-joined-39`. No pull request is open. No migration.

| Point | State |
|---|---|
| 1. The ticket does not know that it is on an invoice already | **Fixed now.** Both ways of making an invoice ask; the ticket names its drafts and invoices with links. The refusal when issuing (`SOURCE_ALREADY_BILLED`) belongs to the other package. |
| 2. "Site" in New invoice does not choose the work | **Fixed now**, words only: "Site on the invoice" and "No site". No filter. |
| 4. Work that is left out is not named | **Fixed now.** Older, waiting and running entries are counted in the answer and shown, with links where the person may open them. Nothing of it is billed. |
| 5. Deleting the draft of a contract means that its period is never billed | **Fixed now for the question of the bulk delete only.** The single delete belongs to the other package. The period is not released. |

Commits: one for each point (in the order 2, 5, 1, 4), and two small ones after them for what the full checks found (types, translation keys, the wording of "part of the work", the site limit that a contract test wants by name). The four were pushed already, so these were not folded in with a force-push.

## Deviations

- **The server asks, not the page.** A page that knows the question sends `draftsSeen: 'none'`. When the work is on a draft, the server makes nothing and answers 409 `WORK_ON_DRAFT` with the drafts, the number of drafts that the person may not open, how many of the items are on them, and a mark that stands for exactly this state. "Make another one" sends the mark back; when the drafts or the items on them are others by then, the server asks again. Without the field (an older page, the assistant) everything is as before. An older API ignores the field.
- **More than the asked sentence.** When only part of the work is on a draft, the question says "A draft of <date> holds 1 of these 40 items already; the rest is on no draft. Open it?". Otherwise a person would issue the old draft and believe that all is billed.
- **A new lock.** One assembly of an organization runs at a time (advisory lock until the transaction ends). It is taken before every other lock of the file, and nothing else takes it. Without it, two presses at the same moment made two drafts without a question.
- On the ticket route `draftsSeen` is in an optional JSON body, because tests of others compare the exact URL.
- **New files**: `A/services/invoiceAssemblyReview.ts`, `L/api/invoices.ts`, `W/billing/BulkDeleteQuestion.tsx`, `W/billing/shared/WorkOnDraftQuestion.tsx`, `W/tickets/TicketInvoiceLinks.tsx`. **New reads**: `GET /tickets/:id/invoices` and `GET /invoices/drafts/of-contracts?ids=`, both with `invoices:read`.
- `W/locales/humanizedKeyBaseline.json`: one line removed, the entry of my removed key. The test demands it.
- The code `WORK_ON_DRAFT` is not in the union of `invoiceTypes.ts` (not mine), so it is cast in one place. See "Lines for files of others".
- Older work that is on another draft already is not called left out: it waits there to be issued. Time held for a block of hours is not called older either; it has its own message.
- At most 50 entries of a group are named, the oldest first. The count is of all.
- Running and waiting entries up to "today" are counted up to now in the time zone of the partner, since an evening west of UTC is the next UTC day already. Which entries an invoice *takes* still ends at the UTC day, as today.
- The ticket names its invoices above "Create invoice", so only for people who may create one. See "Lines for files of others".
- Bulk delete: the draft is recognised by its contract lines or its billing period. So the draft that replaces a voided invoice and the one for hours over a block count too. The delete itself is not checked again by the server (`bulk.ts` is not mine); the sentence informs, it forbids nothing.

## Checks

| Check | Result |
|---|---|
| Web: every test of `billing`, `tickets`, `lib/api`, `lib/i18n`, `lib/__tests__`, `locales`, and every web test that reads the source from disk | 511 of 511 files ran; 509 passed, 2 failed because of this work. Both fixed, then run again with the changed files: green (62 of 62 files of `lib/i18n`, `locales` and the ticket's invoice button) |
| `npx astro check` in `apps/web` | 7179 files, 1 error in a test of mine, fixed; it passes in `pnpm pre-pr` |
| API: `routes/invoices`, `routes/tickets`, `routes/contracts`, the services about invoices, contracts, tickets, time and billing, and every API test that reads the source from disk | 808 of 808 files ran; 804 passed. See below for the 4 |
| Integration on PostgreSQL: every suite that assembles an invoice, and the new one | 17 of 17 files, 149 tests passed; 6 of them (76 tests) again on the last commit |
| `pnpm pre-pr` | 77 of 78 passed, with every type check and lint of the TypeScript packages. `golangci-lint` could not run: the C header `pcap.h` was missing. This branch changes no Go file |
| Reviewer | one subagent, one round, 6 findings: 5 fixed, 1 left as a decision (the assistant) |

The 4 API files that failed: `aiToolsActorParity.contract` was mine and is fixed. `config/validate` fails only when one variable of the test environment is set, and passes without it. `mcpGuidancePromptTools` and `quotePdf.classicRegression` fail in the same way on the base of this branch.

**Not run:** the rest of `A/services` (about 4282 test files in that folder, most of them about other things), and the integration suites that do not assemble an invoice.

## What was seen red

- **API, on a real PostgreSQL, in EUR and JPY** (`invoiceTakesTheRightWork.integration.test.ts`), with the services unchanged: 26 of 28 failed. No refusal when the work is on a draft (`expected null to match object { code: 'WORK_ON_DRAFT' }`), two drafts from two presses at once (`expected [ null, null ] to have a length of 1 but got 2`), no `leftOut` in the answer. The ticket's list and the contract drafts failed because those reads did not exist. The two that passed are "a page that does not know the question makes the draft as before".
- **API, after the review**: 12 of 36 failed: part of the work on a draft, and the contract draft without a billing period, for the right reason. The test of the evening west of UTC failed because the function took other arguments then, so that one was **not** seen red for its own reason.
- **Web**, with the three components and the English words of today: 23 of 79 failed: no question, no list on the ticket, no left-out work, no "Site on the invoice", and the bulk delete sent at once.
- The web tests were written after the components and then run against the old ones.

## To look at in a browser

Nothing was looked at in a browser.

1. **Ticket, one draft.** Data: a ticket with one unbilled time entry with a rate. Press "Create invoice", go back to the ticket, press again. The question names the date and the total; "Open the draft" leads to it; "Make another one" makes a second draft. The list above the button shows both.
2. **Part of the work.** Data: as 1, then log one more entry on the ticket. The question says "1 of these 2 items".
3. **New invoice > Assemble from work.** Data: as 1, with the period around the entry. The question lies over the form. Escape closes only the question, and the form is still filled in.
4. **Two people.** Data: as 1, two browsers. Leave the question open in the first, make a draft in the second, press "Make another one" in the first: it asks again, with two drafts.
5. **Left-out work.** Data: one entry of this week with a rate, one of two months ago, one that waits for the customer's approval, one running timer. Assemble the last 30 days: three headed groups, each link opens the timesheet in a new tab on the right week.
6. **Long list, small screen.** Data: as 5 with more than 10 older entries, at 375 px: the list scrolls by itself and the buttons stay reachable.
7. **Fewer permissions.** A technician without the right to see everybody's time: colleagues' entries without a ticket are only counted.
8. **Bulk delete.** Data: one draft made by a contract and one plain draft. Tick both, "Delete drafts": the sentence names the contract's draft. Tick only the plain one: no sentence.
9. **Screen reader.** The sentence in 8, and the left-out work in the form of "New invoice" when nothing could be invoiced, are read when they arrive.
10. **The words in the seven other languages**, above all Turkish and Italian.

## Decisions for the owner

1. **Should older parts be counted too?** Only time entries are, as the package says. A part from before the period is left out without a word. Recommendation: yes, in a next package, in the same list.
2. **Should deleting a contract's draft release its period?** Recommendation: yes, but as its own decision with its own button; until then the sentence is honest.
3. **Should "Site" filter the work one day?** Recommendation: no, until time entries have a site of their own.
4. **Should the assistant ask as well?** `aiToolsBilling.ts` makes a second draft without a word, as today. Recommendation: pass `draftsSeen: 'none'`, so that it gets the refusal with the drafts and can ask the person.
5. **Should an invoice take the evening of today west of UTC?** Entries that end after midnight UTC are not in "today" for the assembly. Recommendation: yes, in the package that owns the period.

## Lines for files of others

- `A/services/invoiceTypes.ts`, in the union `InvoiceServiceErrorCode`: `| 'WORK_ON_DRAFT'`. Then in `invoiceAssemblyReview.ts` the cast `'WORK_ON_DRAFT' as string as InvoiceServiceErrorCode` becomes `'WORK_ON_DRAFT'`.
- `W/tickets/TicketDetailsSections.tsx`, so that people who may read invoices but not create them see the ticket's invoices too: `import TicketInvoiceLinks from './TicketInvoiceLinks';`, and next to the block `{!merged && canInvoice && (…)}`: `{(merged || !canInvoice) && <TicketInvoiceLinks key={ticket.id} ticketId={ticket.id} />}`. It asks for `invoices:read` itself and shows nothing when there is nothing.
- `W/tickets/ticketWorkbenchTypes.ts`, in `AssembleInvoiceResponse.data`: `leftOut?: LeftOutWork;` (from `lib/api/invoices`). Then the cast in `TicketInvoiceAction.tsx` goes away.
- `W/billing/InvoiceActions.tsx`, single delete: `readDraftsOfContracts([invoice.id])` from `lib/api/invoices` says whether the draft is of a contract (`null` = not known). The words `invoicesPage.bulkDelete.contractNote` speak of several drafts, so the single question needs its own.
- Documentation: `D/features/invoices.mdx` is done. No other page needs a change.

## Release note

- **Creating an invoice no longer bills the same work twice by accident.** When the work is on a draft already, Breeze asks: open that draft, or make another one. A ticket now lists its drafts and invoices.
- **An invoice says what it leaves out.** Time from before the period, time that waits for the customer's approval and running timers are counted and listed after assembling.
- "Site" in **New invoice** is now called "Site on the invoice": it never chose the work.
- **Delete drafts** in the invoice list warns when a draft bills a contract, because that period is not billed again.

## Pull request text

**Title:** fix(billing): an invoice says what it takes, what it leaves out, and that the work is on a draft already

**Body:**

Refs #14905

Assembling an invoice was silent about three things that cost money: that the work is on a draft already, that some time is not on the invoice, and that deleting a contract's draft does not release its period.

- **Work on a draft already.** "Create invoice" on a ticket and "Assemble from work" ask before they make a second draft: "This work is on a draft of <date> already. Open it?", with "Open the draft" and "Make another one". The server decides (409 `WORK_ON_DRAFT`), makes nothing, and asks again when the drafts changed before the answer. The ticket names its drafts and invoices with links.
- **Work that is left out.** Older, waiting and running time entries are counted in the answer and listed, with links where the person may open them; the others are only counted. Nothing of it is billed.
- **Bulk delete.** The question says when one of the chosen drafts bills a contract and that the period stays billed.
- **"Site on the invoice" / "No site"** instead of "Site" / "All sites": the field never filtered the work.

An older page works as before, and the new page works with an API that does not send the new fields. No amount of an existing document changes. No migration. No new setting.

Locks: an assembly takes one advisory lock per organization before every other lock.

Tests: a new integration suite on PostgreSQL in EUR and JPY, and component tests for both pages.
