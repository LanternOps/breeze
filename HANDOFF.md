# Print a quote or an invoice: handoff

Branch `fix/print-a-quote-or-an-invoice`, from `origin/fix/shared-parts-joined-45`. No pull request is open.

| Point | State | What |
|---|---|---|
| WB2 printing | fixed now | The layout marks each part of its frame with `data-frame`; the new `styles/print.css` names each one. On paper the frame is as high as its content, clips nothing, and only the page is left. The previews of an invoice and a quote print the document alone (`data-print-alone`). The dark theme is given to the screen only. |
| WB4 message after "Copy link" | fixed now | `min-w-0 [overflow-wrap:anywhere]` on the text of a message. |
| WA15 message with an action | fixed now | The action stands under the text when there is a detail (as before) or when message and action together have more than 50 letters. |
| WB18 calendar sign in the dark theme | was fixed already | `styles/globals.css`, the `.dark` block: `color-scheme: dark`, on `<html>`, so every field inherits it. `globals.darkFields.test.ts` holds it. Looked at 12 pages, nothing changed. |

## Deviations

- WB2 has two commits: the repair, and what the review found in it. The branch was pushed in between, and I did not rewrite it.
- The rules for the compact and dense settings in `globals.css` stand inside `@media not print` now. They use `!important`, and would have overruled the distances on paper. No rule was changed.
- Tables outside a document are changed on paper beyond "no row breaks": the cells stand closer, words wrap, the pinned column with the buttons of a row goes (one with a switch or a field stays), the sort buttons become plain words. Without this, columns were cut at the right edge, and Chromium left the column names out on the second sheet.
- The words "Hide" and the arrow beside the terms of a document are not printed. The terms are printed open, as before.
- `dashboardScrollContainer.test.ts` allows the wrapper that stands around the top bar now.
- No Playwright spec: the job that has made-up answers (`playwright.narrow-windows.config.ts`) is not started by `ci.yml`, and no other job opens these pages without an API.
- No text was added, so no language file changed. Nothing under `apps/api` changed.

## Checks

- Web tests: 512 of 512 files passed (9674 tests, 1 skipped, 1 todo). That is every test file in `src/layouts`, `src/styles`, `components/shared` and `components/billing`, and every web test that reads the source from disk. The web application has about 3700 test files; the others were not run.
- `npx astro check`: 0 errors, 0 warnings.
- `pnpm pre-pr`: 80 passed, **1 failed: `golangci-lint`**. It compares with `main`, so it reads the Go changes that the base branch brings. This branch changes no Go file. The log does not say which finding failed it.
- No API, contract or integration test was run: nothing under `apps/api` changed.
- One reviewer read the difference. Four findings were right and are repaired: a folded section of the quote editor ran over the next one on paper, the on/off column of the PAM rules was left out, columns pinned from the small width up kept their buttons, and the compact and dense settings overruled the distances.

### Measured in Chromium

The built web application, before and after, with the made-up answers of `e2e-tests/narrow-windows`. The quote had 24 lines, terms and the signature field, the invoice 30 lines, the list 50 devices.

Sheets of A4, the same in light and dark:

| Page | before | after | In the text of the PDF after |
|---|---|---|---|
| Quote, Preview | 1 (1 of 24 lines, no total) | 5 | 24 of 24 lines, total, signature field, terms to their end; no tab, button or menu |
| Invoice, Preview | 1 (2 of 30 lines, no total) | 5 | 30 of 30 lines, total, balance, terms; no tab, button or menu |
| Devices | 1 (14 of 50 rows) | 2 | 50 of 50 rows, column names on both sheets |
| A device, Overview | 1 | 2 | down to the activity list |
| A device, Software | 1 | 1 | |
| Invoices (list) | 1, columns cut | 1 | all columns with balance and status |

After the repairs from the review all of them were printed again, with the setting "dense": the same number of sheets. The editor of a quote (3 sheets) and the alerts (1) were looked at too. The PAM rules were not printed; a test holds their switch column.

- In German, on Letter paper, with a message, the dock and (on the device page) the tour and the line about the organization open: none of them is in the PDF, in both themes.
- On the screen: 6 pages at 360, 768, 1024 and 1280 px, English and German, light and dark, before against after: 95 of 96 pictures are the same to the pixel. The last one (a device, English, dark, 1024 px) differs in 32 pixels inside the top bar.
- Messages, same widths, languages and themes. Width of the text in the message with a link of 400 letters: 3483 px before, 308 px after (244 px at 360 px), close button in view. Message with a long text and an action: 91 px before, 273 px after (127 and 244 px at 360 px). A short message with an action is as before.
- WB18: on 12 pages every field, select, tick box and the scroller of the page has `color-scheme: dark` in the dark theme and `normal` in the light one.

### Seen red

- `dashboardPrint.test.ts` against the old layout and style sheet: parts without a mark, rules for marks that are not there, the dark colours not limited to the screen.
- The parity tests of both previews: no `data-print-alone` around the document.
- Four tests for the findings of the review, against the first version of the print rules.
- `Toast.test.tsx`: the class for WB4 missing; for WA15 the action not inside the text.

## To look at in a browser

1. A real quote of more than one sheet with a logo, pictures on its lines and a cover with a picture: Preview, print, in Chrome, Firefox and Safari. Only Chromium was tried, and no picture was loaded.
2. A quote with an uploaded agreement (a PDF in a viewer): Preview, print. Not tried.
3. A page with charts, printed from a wide window: a chart keeps the width that it has on the screen or less. On the device page it filled about two thirds of the sheet.
4. `/agreements/signed#status=pending`, menu of a request, "Copy link" with the clipboard refused: the message shows the whole link.
5. AI for Office, tab Sessions, dark theme, 360 px, with one organization: the calendar sign of the date fields is light. The made-up answers hold no session, so this tab itself was not opened; the same kind of field was, on a quote and on the event logs.

## Decisions for the owner

1. **What is printed while a dialog or a side panel is open?** It is drawn over the page on each sheet, because it stands outside the frame. Recommendation: leave it; a person closes it first.
2. **Undo in a message with a long text** stays beside the text (160 px of 400 in German). The point named only the action. Recommendation: put it under the text in the same way.
3. **Names of 50 letters without a place to break** can still push the last column of a wide table off the sheet (seen in the software of a device). Recommendation: leave it.

## Lines for files of others

None. The sentence for the documentation is in `features/quotes.mdx` already, where printing was mentioned.

## Release note

Printing a page from the browser now prints all of it, without the menu, top bar and notices around it. The preview of an invoice or a quote prints the document alone, and the dark theme prints dark text on white. Long links in messages no longer run out of the window.

## Pull request text

**fix(web): print a page without its frame, on as many sheets as it needs**

Printing a page from the browser gave the sidebar, the top bar and the first sheet only. A quote ended in its price table, without total and signature, because the page scrolls inside a frame as high as the window.

- The layout marks each part of its frame with `data-frame`, and the new `styles/print.css` says for each one what becomes of it on paper. A test fails when a part has no mark or a mark has no rule.
- The previews of an invoice and a quote print the document alone. Rows, totals and the signature field do not break across sheets.
- The dark theme and the density settings apply to the screen only.
- Tables wrap to the width of a sheet and repeat their column names.
- A long link in a message breaks inside the message, and the action of a long message stands under its text.

On the screen nothing changes apart from messages: 95 of 96 pictures of six pages are the same to the pixel, and the last one differs in 32 pixels.

Checked with Chromium's PDF in light and dark: a quote of 24 lines and an invoice of 30 lines (1 sheet before, 5 after, all lines and the total in the text), a list of 50 devices and a device page.

Refs #14905
