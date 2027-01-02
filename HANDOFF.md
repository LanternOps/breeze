# Repairs after the fourth walk: tickets, quotes and invoices

Branch `fix/fourth-walk-money-and-tickets`, from `origin/fix/shared-parts-joined-68` (`2fed5f93e3`). No pull request is open. `W/` is `apps/web/src/components/`, `D/` is `apps/docs/src/content/docs/`.

| # | Point | Result | Commit |
|---|---|---|---|
| 1 | The picked due date is lost when the save fails | fixed now | `d9f28f29a3`, `a34bc4f45b` |
| 2 | The pinned head takes half a phone window | fixed now, below `sm` only; low windows are decision 1 | `4d3a6f1a92` |
| 3 | "Remove" of an invoice line is outside the table at 1280 px | fixed now | `0953f7f00e`, `72dc1442fe` |
| 4 | The first "Saved 09:20" moves everything below it | fixed now, quote and invoice | `150ec528c1` |
| 5 | Ticket statuses stay English | fixed now | `45759f0293` |
| 6 | The amount due on acceptance breaks inside the number | fixed now in `QuoteDetail`; the heads of an invoice and a contract did not break, left | `f0a95e3a45` |
| 7 | Review queue, bulk delete question, contract mark, selects | fixed now, all four | `3eb1a5befc` |

All seven points still stood in the start state.

## Room and place, measured

Production build in Chromium with made-up answers, an organization name of 69 letters and amounts of 1,250,000.00. Windows are 740 px high, and below 1024 px wide they have a touch screen. Each cell is "before → after". Before and after were both measured in the light and the dark theme, except where noted under the table. The values are the same in both themes, except where noted.

| Point, what is measured | Language | 360 | 768 | 1024 | 1280 |
|---|---|---|---|---|---|
| 2 quote: px covered by the head after scrolling | en | 358 → 0 | 286 → 286 | 286 → 286 | 240 → 240 |
| | de | 420 → 0 | 302 → 302 | 302 → 302 | 286 → 286 |
| 2 invoice: the same | en | 416 → 0 | 298 → 298 | 298 → 298 | 252 → 252 |
| | de | 430 → 0 | 314 → 314 | 314 → 314 | 298 → 298 |
| 2 quote in a window 600 px high | en | 358 → 0 | 286 → 286 | 286 → 286 | 240 → 240 |
| | de | 420 → 0 | 302 → 302 | 302 → 302 | 286 → 286 |
| 3 px of the remove button outside the visible table | en | 420 → 310 (*) | 92 → 0 | 28 → 0 | 96 → 0 |
| | de | 441 → 315 (*) | 113 → 0 | 49 → 0 | 117 → 0 |
| 3 the price 1250000.00 in its field | en, de | cut → whole | cut → whole | cut → whole | cut → whole |
| 4 invoice: px that the lines move at the first save | en | 24 → 0 | 0 → 0 | 0 → 0 | 0 → 0 |
| | de | 24 → 0 | 24 → 0 | 24 → 0 | 0 → 0 |
| 4 quote: the same | en | 24 → 0 | 0 → 0 | 24 → 0 | 0 → 0 |
| | de | 102 → 0 | 32 → 0 | 0 → 0 | 0 → 0 |
| 6 quote: lines that the amount takes | en, de | 2 → 1 | 1 → 1 | 1 → 1 | 2 → 1 |
| 6 heads of an invoice and a contract: the same | en, de | 1 → 1 | 1 → 1 | 1 → 1 | 1 → 1 |
| 7 queue: size of "Convert to ticket" | en | 79x40 → 135x44 | 111x20 → 135x44 | 111x20 → 135x30 | 111x20 → 135x30 |
| | de | 101x40 → 157x44 | 134x20 → 157x44 | 134x20 → 157x30 | 134x20 → 157x30 |
| 7 queue: size of "Dismiss" | en | 51x20 → 73x44 | 51x20 → 73x44 | 51x20 → 73x30 | 51x20 → 73x30 |
| | de | 68x20 → 91x44 | 68x20 → 91x44 | 68x20 → 91x30 | 68x20 → 91x30 |
| 7 delete question: the name of the organization | en, de | cut → whole | cut → whole | cut → whole | cut → whole |
| 7 contract mark: pieces | en | 1 → 1 | 1 → 1 | 2 → 1 | 1 → 1 |
| | de | 2 → 1 | 1 → 1 | 2 → 1 | 1 → 1 |
| 7 selects: px that the value needs / has | en | 90/256 → same | 90/267 → same | 90/299 → same | 90/89 → 90/228 |
| | de | 145/256 → same | 145/267 → same | 145/299 → same | 145/89 → 145/228 |

(*) The table is still wider than a phone and scrolls sideways. The name of the line now stays at the left while it does, and the button is 44 px.

Notes on the table:

- The "before" values of the button and price in point 3 and of point 7 come from a second run in the light theme only, after the measuring script was corrected. Their "after" values were measured in both themes.
- The themes differed "before" in two cells. The head of the quote in the low window at 1024 px, German, was 302 px in the light and 286 px in the dark theme. The German quote at 360 px moved by 102 px at the first save in the light theme and by 0 in the dark one, so do not lean on that one value: something else on the page may have loaded late.
- Points 2, 4, 5, 6, the queue, the mark and the selects were measured "after" on `3eb1a5befc`, without the two corrections from the review. Point 3 and the delete question were measured again with them.
- A device, an organization and a ticket have no pinned record head, and a contract has none either. None of the four gets scroll padding, before or after.
- Point 5 has no place to measure. In the browser, a German list showed "New, Pending" before and "Neu, Ausstehend" after. The status choice of a ticket showed the German words, and a partner's own status names unchanged.

Point 1 was also tried in the browser at 360, 768 and 1280 px in English. After a refused save (409) the picked day stays, "This date is not saved yet." and "Retry" show. The same holds after a retry whose answer is lost. Escape takes the saved day back.

## Deviations

- **Point 1, more than one save:** days go out one at a time. A newer day waits for the answer to the older one, so the order is also right on the server. Leaving the page while a save is under way now asks, because the day is compared with the saved one.
- **Point 1, another ticket:** opening the next ticket in the queue, or going back to the board, does not ask, and the unsaved day goes with the field. Steps within the page never asked before either. See decision 2.
- **Point 3:** the columns also have less padding, and the arrows of the two number fields are gone, because the price was cut. The parts of a bundle keep their names in view too.
- **Point 5, files:** the helper is `W/tickets/ticketStatusName.ts`. "Every place that draws a ticket status" also led to `W/layout/CommandPalette.tsx`, `W/settings/TicketRoutingRuleDrawer.tsx` and `W/settings/TicketRoutingTestPanel.tsx`. The page where the names are edited (`W/settings/TicketStatusesTab.tsx`) is unchanged and shows the stored names.
- **Point 5, command palette:** the search answer has only the name of a status. A partner's own status that is called exactly like another product word (a "Pending" status named "Open") is translated there, and only there. Mending it needs the API.
- **Point 7, delete question:** the list is a shared part, so the name wraps through a wrapper in `W/billing/BulkDeleteQuestion.tsx`. See "Lines for files of others".
- After the review, two corrections came as commits of their own, because the branch was already pushed.

## Checks

- **Web tests:** 1111 of 1111 files ran: every test in `tickets`, `billing`, `contracts`, `layout`, `settings` and `shared` under `W/`, in `src/locales` and `src/lib/i18n`, and the 256 web tests that read the source from disk. 1110 files passed and 1 failed; 20330 tests passed, 1 failed, 1 was skipped and 1 is a todo. The other web tests (3921 files in all) did not run.
- **The one failure is not from this branch:** `W/settings/UserList.test.tsx`, "the organizations a member reaches open their records, and are text for a viewer who may not open them". It fails the same way on the start state: two links are named "Acme". Left alone, because it is not one of the files of this task, but it will make CI red.
- **`npx astro check`:** 7505 files, 0 errors, 0 warnings.
- **`pnpm pre-pr`:** 73 passed, 0 failed, 0 skipped.
- **API, contract and integration tests:** not run, no route and no service changed.
- **`translationCoverage.test.ts`:** passed without a new count, because the one new text differs from English in every language.

### Seen red

- Point 1: 5 tests on the old code. The waiting day on another ticket: 1 test ("expected … to not be called at all, but actually been called 1 times").
- Point 2: 2 tests. Point 3: 1 test (the button had the word and no sign). Point 4: 2 tests.
- Point 5 and the buttons of the review queue: 3 tests with the old sources.
- Measured in the browser only: point 6, and in point 7 the delete question, the mark and the selects. No test guards them, because jsdom has no layout.

### Review

One reviewer read the finished difference, one round.

- Fixed: a waiting due date could be saved on the next ticket that was opened; the names of bundle parts scrolled away; the scroll padding was hardly as wide as the name column.
- Not changed, recorded above: the unsaved day when another ticket is opened, and the command palette.
- The reviewer also noted that several places of point 5 have no test of their own: the focus header, the merge dialog, the ticket choice, the "others" line, the routing settings and the device tab.

## To look at in a browser

1. Ticket, due date, with a slow connection: pick a day and press Enter, pick another at once. The second stays, also after the first answer. Data: a ticket with a due date.
2. The same, but open the next ticket in the queue before the first answer. The first ticket gets the second day, the next ticket none. Data: two tickets in the queue.
3. Draft quote and draft invoice on a real phone: the head scrolls away, and a field that gets the focus is not covered. Turn the phone to landscape: above 640 px the head is pinned again. Data: a draft with several lines.
4. Draft invoice on a phone: scroll the lines sideways, and go back through the fields with Shift+Tab on a keyboard. No field lies under the name. Data: a bundle with parts and one line from a ticket.
5. Draft invoice at 1280 px in Turkish, Spanish and French: the remove button is inside the table. Only English and German were measured. Data: a line of a million or more.
6. Ticket list, filter, bulk bar, merge dialog, device tab and command palette in German. Data: one status with the product's name, one renamed.
7. Review queue on a phone: both buttons stand below the email. Data: one email held for review and one that failed.
8. A screen reader on the remove button (it says the name of the line) and on a failed due date (it says that the date is not saved).

## Decisions for the owner

1. **The pinned head in a low window.** At 1280 by 600 px the head of a quote still covers 240 px in English (40 %) and 286 px in German. The brief decided on phones only. Recommendation: let it scroll away below 700 px of height too, in the same place.
2. **An unsaved due date when another ticket is opened.** Recommendation: ask, as on leaving the page. It belongs into the step between tickets in `W/tickets/TicketsPage.tsx`, so that it also covers the other unsaved fields of a ticket.

## Lines for files of others

- `W/billing/quotes/QuoteEditor.tsx`, the amount with `data-testid="quote-total-due-on-acceptance"` in the side panel has the same break as point 6. Only the "Saved" lines were allowed in this file. Replace
  `ml-auto min-w-0 break-words text-right text-2xl font-semibold tabular-nums` with
  `ml-auto whitespace-nowrap text-right text-xl font-semibold tabular-nums sm:text-2xl`. The row already wraps.
- `W/billing/shared/AskedRecords.tsx`: `<span className="min-w-0 truncate">` becomes `<span className="min-w-0 [overflow-wrap:anywhere]">`, and the `li` gets `max-sm:flex-wrap`. That shows the whole name in the other bulk questions as well, and the wrapper in `W/billing/BulkDeleteQuestion.tsx` can go.
- `D/features/ticketing.mdx`, "Category, due date, and tags", after "Escape takes the old one back.": "If a due date can't be saved, it stays in the field with **Retry** until you save it or press Escape."
- `D/features/ticketing.mdx`, in the section on statuses, after "Statuses are partner-wide and apply across all your customer organizations.": "A built-in status that still has its original name is shown in each person's language. Once you rename it, everyone sees your name."

## Release note

- A due date that could not be saved stays in the field, with Retry.
- Ticket statuses that still have their original name are shown in your language.
- On a phone, the head of a quote and an invoice scrolls away, and the page no longer jumps at the first save.
- On an invoice, the button that removes a line is in view at ordinary window widths, and the name of the line stays in view while you scroll sideways.
- The review queue has proper buttons, and the question before drafts are deleted shows the whole name of each organization.

## Pull request text

**fix(web): repairs after the fourth walk: tickets, quotes and invoices**

Refs #14905

Small repairs found while walking through tickets, quotes and invoices in a browser.

- **Due date:** a picked day stays as unsaved, with Retry, when its save is refused or the answer is lost. Days go out one at a time, so a slow answer never replaces a newer day. A waiting day is saved on the ticket it was picked for.
- **Head of a quote and an invoice:** it scrolls away below 640 px. The scroll padding is set only while the head is really pinned.
- **Invoice lines:** the remove button is an icon named after its line, and it is inside the table from 768 px up. The name of a line stays in view while the table scrolls sideways.
- **First save:** the "Saved" line of a quote and an invoice has its room from the start.
- **Ticket statuses:** they are shown in the reader's language while the stored name is the product's English one, otherwise as stored. The page where the names are edited shows the stored ones.
- **Amount due on acceptance:** it never breaks inside the number.
- **Also:** buttons in the review queue (44 px for a finger), whole organization names in the question before drafts are deleted, the contract mark in one piece, and selects in the invoice side panel that show their value.

No change to the API, no migration, no change to who may do what. One new text, in all 8 languages.

Tests cover the due date, the pinned head, the remove button, the "Saved" line, the status names and the queue buttons. The room was measured in Chromium at 360, 768, 1024 and 1280 px in English and German.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01Pmtbuv6kqcrMDHugXH87nF
