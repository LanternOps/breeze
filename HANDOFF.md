# Repairs before main: printing and small places

Branch `fix/repairs-print-and-small`, made from `origin/fix/shared-parts-joined-58`. No pull request, no migration.

| Point | State | In short |
|---|---|---|
| 1. Subtotal at the foot of every sheet | fixed now | `tfoot` is an ordinary row group on paper (`print.css`). The other tables with a foot (AI usage, AI quality, client AI usage, order breakdown, quote editor) gain by the same rule. |
| 2. Grey box for an uploaded agreement | fixed now | On paper: no frame, no grey box, no download link, but one sentence with the name of the document. It is there also when nobody pressed "Read" and while the file is still loading. |
| 3. Charts of a device run off the sheet | fixed now, for the three charts of `DevicePerformanceGraphs` | They are drawn 620 px wide for the print and go back afterwards; the lines no longer animate. The Storage chart on the same tab is another file: see "Lines for files of others". |
| 4. `/ai/chat` below a notice | fixed now | The page uses `useFillAvailableHeight`. |
| 5. Title of the ticket window | fixed now | "Add alert to an existing ticket" when that choice is made; also the name that a screen reader says. |
| 6. Last column of the block history | fixed now | At least 10 rem wide. |
| 7. German quantities with a point | fixed now, in `laborBreakdown` | "0,42 Std." Two more places in other files: see below. |
| 8. Label touches its select | fixed now | A gap of 8 px on both labels, measured at 360 and 1280. |
| 9. A long word widens a document | fixed now | Terms with headings, headings, text blocks, callouts and authored agreements. Tables inside a text block: see "Deviations". |
| 10. Five texts of the audit log | fixed now | Texts below. |
| 11. Focus after "Try again" and "Discard" | fixed now | UniFi was left alone, as asked. |

## Deviations
- **3:** `isAnimationActive={false}` alone brings the lines back but not the width: Chromium does not measure the chart again for a print. So there is a small new hook, `components/devices/usePrinting.ts`, that redraws at a fixed width on `beforeprint`. 620 px fits upright A4 and Letter. Where the browser shrinks the page, or in landscape, white stays to the right of the chart. The charts also no longer animate on the screen.
- **4:** two additions. The measuring part is a component of its own, because the page draws nothing until the permissions are known. A chat without messages keeps 576 px, because its suggestions do not scroll and the text field would be cut off in a low window; there the page scrolls.
- **4:** the height is taken off again on paper, or a long conversation would be cut to one window.
- **9:** text blocks, callouts and authored agreements have `break-words`, not `[overflow-wrap:anywhere]`: with that, a table inside the text would break its ordinary words. A long word inside such a table still widens it, as before.
- **10, `ai.script.executed`:** it is written for a script that the AI wrote (also when a person runs it), for a run that the AI asked for, and for a run that a flow started. So the text is "Requested a script run (AI or flow)".
- **10, `device.dev_push`:** "Requested a development build push". It is written also when the device was not connected.
- **11:** the line from the brief was narrowed to windows that do not hold the region themselves.
- **2:** when the file could not be loaded, paper still says "Agreement file unavailable".
- Commits end with the `Co-Authored-By` line only, as the brief says.

## Checks
- Web: every test of the changed folders, `src/lib`, `src/layouts`, `src/locales` and every test that reads the source: **1758 of 1758 files** (30204 tests; the web application has 3785 test files). After that only the text of `ai.script.executed` changed; its tests and all language tests ran again: 69 of 69 files.
- `packages/document-ui`: 7 of 7 files. The snapshots were written again: two files differ, only in `class`.
- Portal: 162 of 162 files.
- API, each test that reads the event feed or the language files, with the contract tests among them: 7 of 7 files. The tests of the events route: passed.
- Integration tests of the event feed and of the AI script entry, on a private test database: 4 of 4 files (29 tests). The database was removed again.
- `npx astro check`: 0 errors, 0 warnings, 7306 files.
- `pnpm pre-pr`: 82 passed, 0 failed, 0 skipped, on the last commit of the branch. The run before it failed only in `golangci-lint`, for want of the system header `pcap.h`; with that installed it passed. No Go file is changed.
- **Not run:** the suite "no page wider than a phone" (`e2e-tests/narrow-windows`): its own packages are not installed here. Its made-up answers were used for the measurements below.
- One reviewer read the difference, one round. Taken over: the text of `ai.script.executed`. The rest is under decisions and lines for others.

Measured in Chromium, development server, made-up answers:
- Device page as PDF (A4) from windows of 1280, 1600 and 1920: before, the charts ran off the sheet at every width; now all three are whole.
- The same after `emulateMedia({ media: 'print' })`: before, the three lines read right after the print were still in their animation, at every width; now none is.
- `/ai/chat` with a notice of 52 px: at 1280 x 800 the text field ends at 776 of 800. At 1280 x 720 and 360 x 740 a new chat scrolls by 34 to 38 px instead of losing its field.
- Quote preview with an address of about 210 characters in headings, texts, callouts and terms, at 360 and 1280: nothing leaves the paper. With the rule switched off: 2037 px in 310.
- A quote of 60 lines as PDF: 5 sheets, the subtotal once. A quote with an uploaded agreement as PDF: the sentence, no frame. The first two runs of this script ended with "Could not load the customer view" in at least one window; the third passed after the script's made-up route was written differently. The cause was not found.
- Not seen in a browser: points 5, 6, 7, 10 and 11, languages other than English, a real print window, browsers other than Chromium, and the real notices above the chat.

## Seen red
Each test failed first for the reason of its point:
1. no `display` for `tfoot`
2. the sentence was not there
3. charts stayed 1566 px wide; with the animation switched on again the lines had `stroke-dasharray`
4. no height on the page; also for the late permissions, the notice that goes, and paper. The test for the chat without messages was written together with its repair and not seen red; its cause was measured in the browser.
5. no window with the new name
6. class missing on the column
7. `0.42` in place of `0,42`
8. class missing on the label
9. class missing on the heading, the texts and the agreement. The assertion for the terms with headings stands behind another one in the same test and was not seen red by itself.
10. all five old texts, and the search of the device feed did not find three of them
11. the region did not have the focus after "Discard"

## To look at in a browser
1. Quote with about 60 lines and a subtotal, **Preview**, print: the subtotal stands once, below the last line.
2. Quote with an uploaded PDF agreement that nobody opened, **Preview**, print: one sentence with its name, no grey box. Cancel the print: the row is closed again.
3. Online device with a day of metrics, tab **Performance**, print from a wide window in Chrome, Firefox and Safari: three whole charts with their lines. Close the print window: the charts are as wide as before. Only Chromium was measured.
4. The same device, tab **Overview**, print.
5. `/ai/chat` at 1280 x 800 as a person who sees a notice (for example the one about MFA): the text field is whole in view. Dismiss the notice: the page grows.
6. `/ai/chat` with a long conversation, print: the whole conversation.
7. An alert without a ticket, **Create ticket**, switch between the two choices: the title follows; a screen reader says the new name.
8. Contract with an hour block, a closed period with hours over and its draft invoice deleted, at 1024 and 360: the sentence in the last column has few lines, the box scrolls.
9. German, ticket with a rated, billable entry of 25 minutes, **Time & Billing**: "0,42 Std.".
10. Organization, **Contacts**, in German and French at 360: the labels of both filters stand apart from their selects.
11. A form with unsaved text and a part that failed to load, where "Try again" asks first: after "Discard" the focus is on the part, and the next Tab goes on from there.

## Decisions for the owner
1. **The sentence on a printed quote says "is attached as a file of its own".** Printing attaches nothing, and **Download PDF** puts the pages of the agreement into the same file. Recommendation: "is part of this proposal and is provided separately". Built as decided.
2. **The language of that sentence** is the one of the person who prints. The rest of the document follows its own language (English or Brazilian Portuguese). Recommendation: later move it to the document labels in `packages/shared/src/documents/labels`, beside `fileUnavailable`.
3. **The audit text of `ai.script.executed`** names both possible sources. Recommendation: keep it; the list shows who did it.

## Lines for files of others
- `apps/web/src/components/time/timesheetShared.tsx` (about 68) and `components/tickets/TicketTimeBilling.tsx` (about 102 and 444) still show hours with a point. Around each `laborHours(…)` that is shown, not around the comparison of the two:
  ```ts
  formatNumber(Number(laborHours(minutes)), { minimumFractionDigits: 2, maximumFractionDigits: 2 }) // from '@/lib/i18n/format'
  ```
- `components/devices/storage/StorageVolumeBlock.tsx` (157, the Storage chart on the Performance tab), `DeviceCompare.tsx` (1055) and `DeviceBootPerformanceTab.tsx` (400) are drawn the same way. The Storage chart was seen running off the sheet; the other two were not looked at:
  ```tsx
  const chartWidth = usePrinting() ? 620 : '100%';        // from components/devices/usePrinting
  <ResponsiveContainer width={chartWidth} height="100%">  // and isAnimationActive={false} on each Line and Area
  ```
- `apps/portal/src/components/portal/documentHostComponents.tsx`, `AgreementFile`: a customer who prints still gets the frame. Put `print:hidden` on the box with the frame and the same sentence beside it with `hidden print:block`.
- `apps/portal/src/styles/globals.css`: the portal has no print rules, so the subtotal is repeated there:
  ```css
  @media print { tfoot { display: table-row-group; } }
  ```
- `alerts.json`, `createTicketFromAlertDialog.createTicketFromAlert`: fr-CA says "ticket" and the rest of the window "billet"; de-DE says "Benachrichtigung" and the rest "Warnung". Suggested: "Créer un billet depuis l’alerte", "Ticket aus Warnung erstellen".
- Documentation, `apps/docs/src/content/docs/features/quotes.mdx` (about 281). After "An agreement that was uploaded as a PDF is not in this print": "; a sentence names it in its place". Then write the index of the documentation again.

## Release note
- Printed quotes show the subtotal once and name an uploaded agreement in place of an empty box.
- The performance charts of a device fit the sheet when the page is printed.
- The text field of the AI chat page stays in view when a notice stands above it.
- Very long words in the terms, headings and texts of a quote wrap.
- Several entries of the audit log now say "requested" where the outcome is not known.
- Smaller repairs: the title when an alert is added to an existing ticket, hours with a decimal comma in the calculation of time entries, the filters of contacts, the history of hour blocks, and the keyboard focus after "Try again".

## Pull request text
**Title:** fix(web): printed quotes and device charts, the AI chat below a notice, and small repairs

**Body:**

Refs #14905

- Print: a table's total stands once; an uploaded agreement is named by a sentence in place of its frame; the performance charts of a device are redrawn as wide as a sheet, without animation.
- `/ai/chat` ends at the bottom of the window below a notice. A chat without messages keeps the height that its text field needs.
- Documents: long words wrap in terms with headings, headings, text blocks, callouts and authored agreements.
- Audit log: five entries say no more than is known when they are written. The search of a device's activities knows the same words.
- The ticket window of an alert is named after the chosen tab. Hours of a labour line use the decimal mark of the language. The filters of contacts and the last column of the block history have room.
- `StateRegion` keeps the focus when "Try again" first asks about unsaved changes.

No migration, no new setting, no change of permissions.

Tests: web 1758 files, portal 162, document-ui 7, API 7, integration 4, all passed. Printing was measured in Chromium at windows of 1280, 1600 and 1920.
