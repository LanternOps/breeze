# Long invoices, quotes and contracts open at once

Branch `fix/long-documents-open-fast`, from `origin/fix/shared-parts-joined-66` (`03bcaa633d`). No pull request is open.

| Point | Result |
|---|---|
| 1. A draft invoice with many lines | **Fixed now.** 2,000 lines: 44.6 s before, 3.5 s after |
| 2. The same in a quote | **Fixed now** for the description boxes, with the same helper. The second place (`ClampedBlurb`, about 276) is **left**: it only reads heights and writes none, so the browser lays the page out once for all of them (read in the code, not measured) |
| 3. A contract with 300 lines | **Fixed now.** The number of lines and a link "Add line" stand above the table. A contract in force did not show the number; now it does |
| 4. Time without a rate | **Fixed now**, except that the number of the ticket waits for one field from the API: see "Lines for files of others" |

## Measured before and after

Made-up answers of the large company, CPU not slowed down, single runs, nothing else running. "Layouts" is how often the browser laid out the page. One description in ten was made 12 sentences long, so that heights differ.

| What | 1280 en | 1280 de | 360 en | 360 de |
|---|---|---|---|---|
| 1. Invoice, 1,000 lines: time before | 9.8 s | 11.9 s | 10.0 s | 11.2 s |
| time after | 2.3 s | 2.9 s | 2.2 s | 3.3 s |
| layouts before → after | 1,014 → 12 | 1,015 → 16 | 1,012 → 13 | 1,014 → 17 |
| 1. Invoice, 2,000 lines: before → after | 44.6 s → 3.5 s | – | – | – |
| 2. Quote, 300 lines: time before | 3.9 s | 4.6 s | 3.8 s | 5.0 s |
| time after | 2.7 s | 2.7 s | 2.8 s | 3.1 s |
| layouts before → after | 350 → 14 | 350 → 19 | 343 → 16 | 347 → 20 |
| 3. Contract, 300 lines: table to form | 20,270 px | 21,190 px | 24,178 px | 23,366 px |
| way to the form before → after | scroll → one press | same | same | same |
| first field after the press, from the top of the window | 414 px | 414 px | 384 px | 384 px |
| 4. 140 entries: box before → after | 192 → 400 px | 192 → 400 px | 192 → 370 px | 192 → 370 px |
| whole rows in view before → after | 6 → 7 | 6 → 7 | 2 → 5 | 2 → 5 |
| the head says how many | no → yes | no → yes | no → yes | no → yes |

- On opening, every description box has the same height before and after, in all runs of 1 and 2.
- Point 4 at 1280 px: with the ticket number in the row, "Set rate" goes to a second line in the 512 px window. That is why only one row more is in view. The made-up answer has the number; without it the rows stay lower.
- No page was wider than its window in points 3 and 4.

## Deviations

- **Heights now follow the width, and paper.** The brief says that print, width and language keep the right heights. They did not before: a box kept the height of its first width. On a sheet 400 px wide, every long description of an invoice lost its last line, and a long description of a quote was cut to its first lines. Both are now printed to the end. The helper does this, so no other file changed for it.
- A width change refits a box that was made larger by hand. Typing in it always did that. Printing keeps its height.
- Points 1 and 3 have a second commit each, and point 4 a commit with one test, all after the review. The branch was pushed already, so I did not rewrite it.
- The key `billing:missingRate.listLabel` is gone. Its place has the text with the number, which is also the name of the list for a screen reader.
- The other three lists in `MissingRateList.tsx` (older, waiting, running) keep their box of 192 px. The point names only time without a rate, and up to four boxes can stand in one window.
- The link "Add line" is not there when the contract has no lines, or when the person or the state of the contract allows no new line.

## Checks

- Web tests: 503 of 3,878 files, all green (9,562 tests passed, 1 skipped, 1 todo). These are all files in `components/billing`, `components/contracts`, `locales` and `lib/i18n`, the two ticket tests that make an invoice, and the 252 files found by a search for tests that read the source from disk. The first run found two guard tests and one test of the bar with the totals red; the causes were in my code and are fixed.
- `npx astro check`: 0 errors, 0 warnings in 7,449 files.
- `pnpm pre-pr`: 79 of 80 steps passed. The Go lint failed because a system header (`pcap.h`) was missing where it ran. With the header installed, I ran that one step again with the same base: 0 issues. This branch changes no Go file.

Not run: API, contract and integration tests. No API file is changed.

**Seen red** on the old code, for the right reason (8 tests):
- `InvoiceEditor.longDraft.test.tsx` (2) and `QuoteEditor.longQuote.test.tsx` (1): the first box was read while the others were not yet at `auto`
- `InvoicesPage.leftOut.test.tsx` (2): no number of entries, no ticket link
- `ContractDetail.names.test.tsx` (1), `ContractEditor.editline.test.tsx` (2): no number of lines, no link

Not seen red: the tests of the new helper (`measureTogether.test.ts`), the link that waits while a line is saved, and the ticket on screen that is not linked. They test code that did not exist before.

**Review:** one reviewer, one round, five findings. Four are fixed: the width was read while the page had no scroll bar; the place on the page and a height made by hand after printing; the first field out of view on a small screen; the link while a line is saved. The fifth needs a file of others (the third block below).

## To look at in a browser

Seen in a browser already, with made-up answers: all numbers above, the place on the page after a change of the width and after printing, a scroll bar that takes 15 px, and typing in the last row. Chromium only.

1. Safari and Firefox: open a draft invoice with 300 or more lines, go to the middle, make the window narrower and wider. The row stays in view and no text is cut. Data: a draft with 300 lines, some with long descriptions.
2. The same draft: print it (also from Safari). Each description is whole, and the page stands where it stood.
3. A draft quote with long descriptions: press "Show more", then "Show less"; click into a cut description; print.
4. A draft contract with many lines, on a phone: press "Add line" above the table. The line type has the focus and is in view. Also with the line type "Block of hours". Data: a contract with 50 or more lines.
5. The same with a screen reader: the link is read as "Add line", and after the press the field "Line type".
6. "New invoice" → assemble, for an organization with many billable entries without a rate: the head says how many, and the list scrolls with the keyboard.

## Decisions for the owner

1. **Pages of 50 or 100 lines in the editor?** 2,000 lines still make a very long page. Recommendation: not now; opening it is no longer the problem.
2. **Larger boxes for the three other lists of left-out work?** Recommendation: leave them, for the reason under "Deviations".

## Lines for files of others

**API, the ticket number in the answer** (a field that is added). The answer has `ticketId` and no number. The web part is ready for `ticketNumber`.

`apps/api/src/services/invoiceAssembly.ts`
```ts
import { aiUsageCharges, tickets, timeEntries, ticketParts, users } from '../db/schema';
import { invoiceTicketNumberSql } from './invoiceRenderHelpers';
// MissingRateSpec, after technicianName:
  ticketNumber?: string;
// TimeEntryRow, after technicianName:
  ticketNumber?: string | null;
// partitionTimeEntries, in missingRate.push, after technicianName:
        ...(r.ticketNumber ? { ticketNumber: r.ticketNumber } : {})
// gatherOrgTimeEntries and gatherTicketBillables, in the select of the time entries:
    ticketNumber: invoiceTicketNumberSql(),
// and after .leftJoin(users, …):
  .leftJoin(tickets, eq(tickets.id, timeEntries.ticketId))
```
`apps/api/src/services/invoiceService.ts`
```ts
// MissingRateEntry:
  ticketNumber?: string;
// summarizeMissingRate, in the object of an entry:
    ...(m.ticketNumber ? { ticketNumber: m.ticketNumber } : {}),
```
These lines were not built or tested.

`apps/web/src/components/tickets/ticketWorkbenchTypes.ts`, in `MissingRateEntry`; after that the addition to the type in `MissingRateList.tsx` can go:
```ts
  /** Absent on an older API. */
  ticketNumber?: string;
```

`apps/web/src/components/tickets/TicketInvoiceAction.tsx`, about line 219. Together with the API lines, otherwise each row links to the ticket that is open:
```tsx
<MissingRateList entries={invoiceMissingRate} testIdPrefix="ticket-invoice" onTicketId={ticketId} />
```

Documentation, `apps/docs/src/content/docs/features/contracts.mdx`, step 5 of creating a contract, at its end:
```
Above the lines stands how many there are, with an **Add line** link that goes straight to the form.
```
`apps/docs/src/content/docs/features/invoices.mdx`, about line 55, after "They stay off the draft, and Breeze lists them with a link to set the rate." Only together with the API lines:
```
Each entry also links to its ticket.
```

## Release note

Draft invoices and quotes with many lines open much faster: a draft invoice with 2,000 lines now takes a few seconds, not most of a minute. Long descriptions are no longer cut when the window changes or the page is printed. A contract shows how many lines it has, and a link above the lines leads straight to the form for a new one. The list of time without an hourly rate says how many entries there are and shows more of them at once.

## Pull request text

**Long invoices, quotes and contracts open at once**

Refs #14905

A draft invoice with 2,000 lines took 44.6 s to open. Each row set the height of its description box and read it back, so the browser laid out the whole page once for each line. The boxes of an invoice and of a quote are now measured together (`billing/shared/measureTogether.ts`): all to `auto`, read all, write all. The same draft opens in 3.5 s, with the same heights. The box that has the focus is still measured alone, at once.

- Heights follow a change of the width (window, language, a panel beside the page), and on paper each description is whole.
- The contract editor shows the number of lines and a link "Add line" above the table. The link puts the focus into the first field of the form. A contract in force shows the number too.
- The list of time without an hourly rate says how many entries there are, may be half as high as the window, and links the ticket when the answer has its number.

No change of the API, no migration. New texts in all 8 languages.

Tests: 503 web test files, `astro check` and `pnpm pre-pr` (the Go lint step run again by itself after a missing system header was installed). New tests check that all heights are read after all boxes are reset, and that the link and the numbers are there.

UI statement: no new page, table, overlay or tab strip. The link uses `HashLink` and `scrollWithinNearest`.
