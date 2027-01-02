# Invoice, quote and contract pages after the second walk

Branch: `fix/invoice-and-quote-second-walk`, from `origin/fix/shared-parts-joined-51` (713b9adb4b). No pull request was opened. No migration. Round 1 (this part) changes nothing in `A/**`; round 2, at the end, changes two files there.

| Point | Result | Why / where |
|---|---|---|
| 1. An issued invoice, "Due …" | fixed now | The line wraps. The date field gets the focus when it opens, "Due …" after Save and after Cancel, the date field after a refused save. Focus that went elsewhere meanwhile stays there. |
| 2. A void invoice asks for its deposit | fixed now | `InvoiceDetail.tsx`: no deposit line when the invoice is void. |
| 3. Number of the replacing invoice is cut | fixed now | `WHOLE_ENTITY_NAME` on both links ("Replaces", "Replaced by"); the rows of the card wrap. |
| 4. QuickBooks card in the dark theme | was fixed already | `AccountingSyncCard.tsx` uses `CHIP_TONE` exactly as the point asks, and `chipContrast.test.ts` reads the file. Measured contrast is under "Checks". |
| 5. The head covers the notice about MFA | was fixed already | `shared/record/RecordPage.tsx`, commit 7753e7e5b4. Measured distance between notice and head: 0 px overlap in all 32 cases. |
| 6. A refused value moves the quote | fixed now | The head of a draft keeps the room for the line. The quantity message stands under the whole row. |
| 7. Waiting where a read is tried again | fixed now | Both promises and their types are handed through. |
| 8. "Connect Stripe" in the send window | fixed now | Link only with `billing:manage`, else the same sentence as text. No new words were needed. |
| 9. Contract editor, focus after a catalog item | mostly fixed already, rest fixed now | After a pick the focus already went to the quantity, or to the price. What was left: after Add, and after the product was taken off, the search opened its list by itself, so the next Enter took the first product. It now uses `CatalogItemPickerHandle`, as `InvoiceEditor.tsx` does. |
| 10. Tables on the page of a contract | was fixed already | `ContractDetail.tsx` about 437 and 492: both tables scroll inside their card, with a name and `tabIndex={0}`. Measured at all four widths. |
| 11. Words | fixed now | Six German values, each looked at in the code of its page first. |

## Deviations

- **Point 6, room in the head.** The room is as high as the sentence with the label of the terms field. It costs 24 px on a desktop (a line of 16 px and the gap of 8 px), and two or three lines on a phone, where the head is therefore always that much higher. A line with a very long name, or the message that the quote must be read again, can still need one line more.
- **Point 6, price message.** The message about the price in the same form still stands in its own column of 90 px. The point names only the quantity, and another worker changes that form.
- **Point 7** also touches one type in `billing/InvoiceSendComposer.tsx`, which the point needs ("types included").
- **Point 9** was a smaller defect than described, see the table.

## Checks

- Web tests of the folders changed (`billing`, `contracts`, `catalog`, `locales`, `lib/i18n`) and every web test that reads source from disk: **473 files of 473 ran, 472 passed, 1 failed** (8916 tests passed, 1 failed, 1 skipped, 1 todo). The failure is `EntityLink.wholeName.test.ts`. It names two files that this branch does not touch (see "Lines for files of others"); it was not run on the base by itself.
- After the last change of round 1: `src/components/billing/quotes`, 84 files of 84, 916 tests, all passed.
- `npx astro check`: 7251 files, 0 errors, 0 warnings.
- No API tests in round 1: it changes nothing in `A/**`.
- `pnpm pre-pr`: run once for both rounds, see "Round 2".
- One reviewer, one round: two findings about the room in the head of a quote. The buttons' box became wider (fixed), and a comment promised too much (corrected, the limit is under "Deviations"). A third, in `settings.json`, is under "Lines for files of others".

Contrast of the chip tones on a card (worst case in a hovered or selected row in brackets):

| Tone | Light | Dark |
|---|---|---|
| info (watching) | 5.09 (4.66) | 5.37 (5.15) |
| success (synced) | 5.40 (4.95) | 5.87 (5.62) |
| danger (error) | 5.46 (4.99) | 5.62 (5.38) |
| warning (tax difference) | 5.69 (5.22) | 7.51 (7.18) |
| neutral | 5.68 (5.68) | 4.72 (4.72) |

Measured in Chromium against the development server with made-up API answers (those of `e2e-tests/narrow-windows`), at 360, 768, 1024 and 1280 px, in English and German:

| What | Before | After |
|---|---|---|
| Point 1: Cancel beyond the card, German 1280 px | 84 px; page 60 px too wide | 0; 0 |
| Point 1: page too wide, German 360 px | 57 px | 0 |
| Point 1: focus after open / Cancel / Save | page body, all 8 cases | field / "Due …" / "Due …", all 8 cases |
| Point 2: deposit line on a void invoice | there, all 8 | gone, all 8 |
| Point 3: name of the replacing invoice | cut at 360 and 1280 px in both languages | whole, all 8 |
| Point 3: amounts of ten digits with a deposit | not measured | nothing beyond the card, all 8 |
| Point 5: head over the MFA notice, draft and issued, invoice and quote | 0 px, all 32 | not changed |
| Point 6: jump of the document, 1280 px | 24 px | 0 |
| Point 6: jump at 360 / 768 / 1024 px | 40 / 24 / 24 px English, 56 / 40 / 40 px German | 0, all |
| Point 6: jump at 1440 / 1680 px | 64 / 64 px English, 24 / 64 px German | 0, all |
| Point 6: quantity message from 768 px | 70 px wide, 96 px high | 540 to 608 px wide, 16 px high |
| Point 10: tables beyond their card | 0, all 8 | not changed |

In English at 1280 px Cancel did not stand outside the card with the date format of this browser; the German case did.

## Seen red

All of these failed before the change, for the reason they name:

- `InvoiceDetail.dueDateFocus.test.tsx`: opens in the field, Cancel, Save, refused save (the focus was on the page). The fourth case, focus that went elsewhere, was green before and guards the fix.
- `InvoiceDetail.deposit.test.tsx`: the deposit line stood on a void invoice.
- `InvoiceDetail.reissue.test.tsx`: both links were cut (classes only; the browser table is the proof).
- `QuoteActions.test.tsx`: no room in the head; the link stood there without `billing:manage` (two cases).
- `InvoiceActions.test.tsx`, `QuoteEditor.test.tsx`: Retry did not show that it waits.
- `ContractEditor.keyboard.test.tsx`: the list of products was open after Add and after the product was taken off.
- `wrongWords.test.ts`: the six German values, and the word "Schauspieler" in any German file.

The place of the quantity message has no unit test: jsdom has no layout.

## To look at in a browser

1. Issued invoice with an open balance, Details tab, German, 1280 px and a phone: press "Fällig …", then Cancel, then again and Save. Keyboard only once.
2. Void invoice with a deposit that was replaced by another invoice with a long number: no line about a deposit, the whole number in the link.
3. Issued invoice that was sent to QuickBooks, dark theme: the chip of the card (synced, error, and synced with a tax difference).
4. Draft quote with one visible line, two windows open: delete the line in one, change its price in the other (the save is refused). The quote must not move. Repeat on a phone.
5. Same quote, "More details", a line by hand with quantity 0: the message stands under the row. With a screen reader: it is read out.
6. Quote without Stripe connected, signed in as a person with `quotes:send` and without `billing:manage`: Send shows the sentence without a link; as an administrator with the link.
7. Draft contract with a catalog: pick a product, type the quantity, Add, then press Enter: no product is taken.

## Decisions for the owner

1. **The room in the head of a quote on a phone.** It costs up to 48 px of a head that always stays in view. Recommendation: keep it; the jump hits whoever is typing, and quotes are rarely written on a phone.
2. **The head of a draft invoice has the same jump** (`InvoiceActions.tsx`, the line "… has an unsaved change"). The point names only the quote. Recommendation: the same change there, as a small follow-up.
3. **A refunded invoice still shows its line about the deposit.** The point names only the void one. Recommendation: hide it there too.

## Lines for files of others

- `apps/web/src/locales/de-DE/settings.json`, about 1066 (`billablesExport.to`, the end of the period in the export of billable items): `"to": "Zu",` → `"to": "Bis",`. Then add `['settings', 'billablesExport.to', 'Bis'],` to the table in `apps/web/src/locales/wrongWords.test.ts`.
- `W/contracts/ContractDetail.tsx`, about 410 and 420 (not part of point 10): a note with one word of 50 letters makes the page 122 px too wide at 360 px. In both `<dd className="mt-1 whitespace-pre-wrap text-sm">` add `[overflow-wrap:anywhere]`.
- `W/billing/quotes/QuoteActions.tsx`, the Stripe link in the send window opens in the same tab, and what was typed there is lost. `InvoiceSendComposer.tsx` opens it in a tab of its own (`target="_blank" rel="noopener noreferrer"`).
- `src/components/shared/EntityLink.wholeName.test.ts` fails on files this branch does not touch: `cisHardening/CisRemediationRow.tsx` and `devices/time/TimeDeviceList.tsx`. In each, the class list with `[&_.truncate]:whitespace-normal` lacks `[&_.truncate]:line-clamp-none` and `[&_.truncate]:[word-break:normal]`; `WHOLE_ENTITY_NAME` has all of them.
- Documentation: no line has to change. No page under `D/` describes these details.

## Release note

Invoices, quotes and contracts: changing the due date of an issued invoice fits its card in every language and keeps the keyboard's place. A void invoice no longer asks for its deposit and shows the whole number of the invoice that replaced it. A quote no longer jumps while you type when a value cannot be saved. The link to connect Stripe appears only for people who may do it.

## Pull request text

**Title:** fix(web): invoice, quote and contract pages after the second walk

**Body:**

Refs #14905

Small repairs on the pages of an invoice, a quote and a contract. No amount, tax, status or rule changes.

- **Invoice:** the editor of the due date wraps inside its card, takes the focus when it opens and gives it back to "Due …" after Save and Cancel. A void invoice no longer asks for its deposit. The links to the replaced and the replacing invoice show the whole number, and the rows of that card wrap.
- **Quote:** the head of a draft keeps the room for the line that says why Send is held, so the document no longer jumps by 24 px or more. The message about the quantity of a line written by hand spans the row. The link to connect Stripe stands only for people with `billing:manage`; others read the same sentence.
- **Retry** of the device appendix and of the catalog shows that it waits and takes no second press.
- **Contract:** after Add the focus goes to the catalog search without opening its list, so an Enter no longer takes the first product.
- **German:** "Bis" for the end of a period, "Akteur", "Zuweisung".

Measured in Chromium at 360, 768, 1024 and 1280 px in English and German. Settings: none added.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01Pmtbuua1uHHrtNNMWQk4vF

## Round 2

Three leftovers of drafts and reissued invoices, on the same branch, one commit each. No pull request, no merge, no migration.

| Point | Result | Where |
|---|---|---|
| 1. Bulk delete and the lines of a quote | fixed now | `W/billing/BulkDeleteQuestion.tsx`, two new texts in all 8 languages |
| 2. Overage draft without its contract line | fixed now | `A/services/invoiceAssemblyReview.ts`, `draftsOfContracts` |
| 3. Title of a reissued invoice in the customer portal | fixed now | `A/routes/portal/invoices.ts`, `invoiceDerivedTitleSql` |

**How, and what to know**

- **Point 1.** The list of invoices says which drafts replaced an invoice, but not whether a quote is behind them. So the question reads `GET /invoices/:id` of each ticked draft that replaced one, four at a time, and uses `source.fromQuote`, as the single delete does. Delete waits for it, as it waits for the contracts. A refused read, no answer, or an older API without that field gives the sentence "It could not be checked …"; the drafts that are known are still named. Drafts have no invoice number, so they are named as in the list ("Draft invoice 1a2b3c4d").
- **Point 1.** A draft with a quote and a contract behind it gets both sentences here. The single delete shows only the one about the quote.
- **Point 2.** As asked, only the draft that the closed hours name themselves. A draft that was *reissued* from a void overage invoice, and then lost its contract line, is still not named; the single delete knows it, because `claimsPeriod` in `A/services/invoiceSource.ts` follows the reissues. The same holds for a reissued billing period.
- **Point 3.** The existing code does follow a chain (`reissuedFrom` and `resolveLiveInvoice` in `A/services/invoiceSource.ts`), so the title does too, with the same limits: ten reissues at most, and only within the organization. A quote converted into the invoice itself wins over one behind it. The names are still written by hand, and the comment still says why.

**Seen red first**

- `InvoicesPage.bulk.test.tsx`: 6 new cases failed, no sentence about a quote and no read of the drafts.
- `invoiceTakesTheRightWork.integration.test.ts`: the new case failed in EUR and JPY, `[]` instead of the draft. It also holds that the draft of a neighbour organization is not named.
- `portalInvoiceTitle.integration.test.ts`: the new case failed, no title. It also covers a chain of two, a quote of its own, another organization and a chain that closes on itself; those stood behind the first failure and were not seen red one by one.

**Checks**

- Integration suites, each on its own fresh test stack (taken down afterwards): `portalInvoiceTitle`, 1 file of 1, 2 tests passed; `invoiceTakesTheRightWork`, 1 file of 1, 38 tests passed.
- Web, `src/components/billing`, `src/lib/i18n` and `src/locales`: 227 files of 227, 4086 tests passed, 1 skipped.
- API unit tests of the changed files and the invoice routes and services beside them: 16 files of 16, 627 tests passed.
- `pnpm pre-pr` on the last commit, with both rounds: **81 passed, 1 failed**. The types of the API and of the web are among those that passed. The failure was `golangci-lint`, which could not compile for want of the header `pcap.h` in this environment. With `libpcap-dev` installed, the same lint was run again by itself: 0 issues. `pre-pr` as a whole was not repeated. This branch changes no Go file; the base does.
- The wide web run of round 1 was not repeated, and nothing of round 2 was looked at in a browser. No second reviewer.

**To look at in a browser**

1. Accept a quote, void its invoice and reissue it as a draft. Tick that draft and another one, then "Delete drafts": the question names only the first, with the sentence about the quote. In German, and on a phone.
2. Issue that draft and open the invoices in the customer portal: the title is that of the quote.

**Decision for the owner**

- Should the bulk question also know reissued drafts of a contract whose lines were removed (point 2 above)? Recommendation: yes, as a small follow-up that follows the reissues in `draftsOfContracts`.

**Release note**

Deleting several draft invoices at once now says when the lines of an accepted quote could not be billed again, and names the drafts. It also names a draft for hours over a block when its contract line was removed by hand. In the customer portal, an invoice that was voided and reissued keeps the title of its quote.

**Lines for the pull request text**

Add to the list in the body above. Its sentence about the API was taken out, since this round changes two files there.

- **Deleting several drafts:** the question names the drafts that replaced the invoice of an accepted quote and says that its lines cannot be billed again. It says so when that could not be read.
- **Overage drafts:** `draftsOfContracts` also finds a draft by the closed hours of a block, when its contract line was removed by hand.
- **Customer portal:** the title of a reissued invoice is that of the quote behind it, through at most ten reissues of the same organization.
