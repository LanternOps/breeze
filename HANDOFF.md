# Drafts of invoices and quotes, second step

Branch `fix/drafts-second-step`, from `origin/fix/shared-parts-joined-54` at `a5033f35fa`. No pull request was opened.

| Point | Result |
|---|---|
| 1. The head of a draft invoice jumps | fixed now |
| 2. Deleting several drafts does not know a reissued draft | fixed now |
| 3. The single delete says only the quote | fixed now |
| 4. The message about a price in a column of 90 px | fixed now |
| 5. A long word at 360 px | fixed now: 7 places. On the invoice and the agreement it was fixed already: `billing/InvoiceDetail.tsx:844`, `contracts/ContractDetail.tsx:409` and `:419`. `W/agreements/` has no `whitespace-pre-wrap` |

There is one commit for each point and one with two wordings from the review.

## Measured

Made-up answers from `e2e-tests/narrow-windows`, real pages, Chromium. Pixels.

**Point 1**, how far the tabs under the head move while a change is saved / after it was refused. "Short": a line named "Consulting". "Long": a name of 49 characters.

| Width | English before | English after | German before | German after |
|---|---|---|---|---|
| 360, short | 24 / 40 | 0 / 0 | 40 / 56 | 0 / 0 |
| 360, long | 24 / 56 | 0 / 16 | 40 / 72 | 0 / 16 |
| 768, short | 24 / 24 | 0 / 0 | 24 / 40 | 0 / 0 |
| 768, long | 24 / 40 | 0 / 16 | 24 / 40 | 0 / 0 |
| 1024, short | 24 / 24 | 0 / 0 | 24 / 40 | 0 / 0 |
| 1024, long | 24 / 24 | 0 / 0 | 24 / 40 | 0 / 0 |
| 1280, both | 24 / 24 | 0 / 0 | 24 / 24 | 0 / 0 |
| 1680, both | 58 / 58 | 0 / 0 | 58 / 58 | 0 / 0 |

At 1680 px the line also pushed all buttons under the title; they stay beside it now. The price: the head of a draft is 24 to 56 px higher all the time.

**Point 4**, width of the message about the price:

| Width | Before | After |
|---|---|---|
| 360 | 236 (German 268), one line | the same |
| 768 | 90, two lines (German three) | 544, one line |
| 1024 | 90, two lines (German three) | 608, one line |
| 1280 | 90, two lines (German three) | 540, one line |
| 1680 | 90, two lines (German three) | 940, one line |

**Point 5**, how far the page or the dialog goes beyond its edge, with one word of 104 letters. Before, at 360 px in English: terms 391, text block 374, agreement 391, callout 394, reason for declining 403, signature in the two send dialogs 349 each. After: 0 everywhere at 360 in English and German, and at 768, 1024 and 1280 in German. Not measured: English at 768 and wider after the change, and German before it.

## Deviations

- Point 1: the kept room fits a line with a short name, as the quote does with its usual sentence. A long name can still need one line more (16 px at 360, and at 768 in English), and so can the message that the page could not be read again.
- Point 2: `reissuedFrom` in `invoiceSource.ts` is not exported and that file was not mine, so the chain is followed in the query of `draftsOfContracts` itself. The integration test compares both answers, so that they cannot drift apart unseen.
- Point 3: one new text, `invoiceActions.deleteConfirm.quoteContractMessage`, in all 8 languages. The two texts that exist each begin and end with the same sentences and could not stand one after the other. Nobody who speaks the languages has read the translations.
- Point 5 has no unit test: it is a matter of layout, and it is measured above.

## Checks

- Web: 420 files run (all of `components/billing` and `lib/i18n`, and every web test that a search found to read files from disk): 419 passed, 1 failed; 8410 tests passed, 1 failed. After the last wording the invoice action, locale and i18n tests ran again: 69 files of 69, 1631 tests.
- `npx astro check`: 7284 files, 0 errors, 0 warnings.
- API: 270 files run (the invoice services and routes, every contract test outside the integration folder, and each test that names the changed service): 269 passed, 1 failed; 9231 tests passed, 1 failed.
- Integration, on a fresh test stack of its own: 23 files of 23 (every `invoice*` suite and the contract auto-issue suite), 279 tests. The suite of point 2: 46 of 46.
- `pnpm pre-pr`: 79 passed, 1 failed. The failure is `golangci-lint`: the header `pcap.h` is not installed here. No Go file was changed.
- The two failed tests fail on the starting branch too, and no file they cover was changed: `components/backup/backupTexts.test.tsx` ("keeps every tab in the strip and brings the one a link opens into view"), and one API contract test, see the private note.
- One reviewer read the difference: no fault in the function, one unclear "It" in the English text of point 3, which is fixed.

One private note for the orchestrator: `services/deviceEventFeed.ts`

## Seen red

- Point 1: "has the same words in the same place before, during and after": the room was not there.
- Point 2: 8 of 8 new cases (billing period and closed hours, in EUR and JPY): `expected [] to deeply equal [ Array(1) ]`. With eleven steps instead of ten, 4 of them are red again. Each also asks for a draft of a neighbour organization, which is not named. The organization is checked at two places in the query; taking away the check on the chain alone turns no test red.
- Point 3: "says both": the dialog did not have the sentence about the contract.
- Point 4: "under the whole row of that form": the message stood inside the column of its field.

## To look at in a browser

1. A draft invoice with one line "Consulting", at 360 and 1680 px, English and German. Change the quantity and leave the field: the tabs and the lines stay where they are. Then do it offline, so that the save fails: the line "… has an unsaved change" appears and nothing moves.
2. A void invoice of an accepted quote that also billed the period of a contract, reissued as a draft. **Delete draft**: the question says that the lines of the quote cannot be billed again and that the period stays billed.
3. The same draft after its contract line was removed, ticked in the list together with a plain draft. **Delete drafts**: the question names it among the drafts that involve a contract, and not the plain one.
4. A draft quote, add a line by hand, quantity 0 and price 1.005, **Add**: both messages stand under the whole row at 768 px and wider. At 360 px each stands under its field.
5. At 360 px, a quote with a word of 100 letters in the terms, a text block, a callout and an agreement, on the **Detail** tab; the same word as the reason for declining, and in the email signature of the partner with the send dialog open: nothing scrolls sideways.

## Decisions for the owner

1. **The void question has the same gap as point 3.** With a quote and a contract behind an invoice, it says only the contract (`W/billing/InvoiceDetail.tsx`, `madeByContract`). Recommendation: say both there too.
2. **A heading with a long word still widens the Detail tab of a quote** (560 px at 360 px, and 160 px at 1024). It is not drawn with `whitespace-pre-wrap`, so it was outside point 5. Recommendation: add `[overflow-wrap:anywhere]` to the `h2` in `BlockView` of `W/billing/quotes/QuoteDetail.tsx`.
3. **In German at 360 px the editor of a quote is 16 px too wide** with amounts in the millions (`quote-live-totals`). It was so before this branch. Recommendation: let the sums wrap.

## Lines for files of others

- `packages/document-ui/src/DocumentNotes.tsx:8`: `whitespace-pre-wrap` → `whitespace-pre-wrap [overflow-wrap:anywhere]`, and build the HTML fixtures of that package again. The paper around it has `overflow-hidden`, so a long word in the terms or notes would be cut off in the preview and for the customer. Read in the code, not measured.
- `D/features/invoices.mdx`, after "Deleting a contract's draft with **Delete draft** doesn't release its period either, so correct the draft instead of deleting it.": `If the draft also replaced the invoice of an accepted quote, the question says both: the period stays billed, and the lines of the quote can't be billed again with **Reissue as a new draft**.`

## Release note

- The page of a draft invoice no longer jumps while you type.
- Deleting a draft invoice that replaced the invoice of a quote and also bills a contract now warns about both. Deleting several drafts also recognizes a contract's draft that was reissued and lost its contract line.
- On a quote, the message about a wrong price spans the row, and very long words no longer widen the page on a phone.

## Pull request text

**fix: drafts of invoices and quotes, second step**

Refs #14905

- The head of a draft invoice keeps the room for the line that says why Issue is held. Before, the document under it moved by 24 to 72 px with every save.
- The question before several drafts are deleted also finds a draft that was reissued from a void invoice and lost its contract line, by the billing period or the closed hours of an earlier invoice. It goes ten steps back at most and stays inside the organization, as the single delete does.
- The question for one draft with a quote and a contract behind it says both consequences. One new text, in all 8 languages.
- In the form for a quote line written by hand, the message about the price stands under the whole row instead of in a column of 90 px.
- A long word in the terms, text blocks, agreement, callout or decline reason of a quote, or in the signature of the send dialogs, no longer widens the page at 360 px.

No migration, no new setting, and no change to who may do what.

Tests: new unit tests for the invoice head, the delete question and the quote form; new integration tests for the reissued drafts, including a neighbour organization and the limit of ten steps. The layout was measured in Chromium at 360, 768, 1024 and 1280 px.
