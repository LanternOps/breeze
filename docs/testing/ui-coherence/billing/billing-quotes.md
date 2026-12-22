# `/billing/quotes`: Quotes

- Component: `components/billing/quotes/QuotesPage.tsx`. Type: List.
- Marked in code at `613231353701d6a004dae27bce65611850a3dca5`, 2026-12-22. In the app: not run.
- Not looked at: what each role sees; the live sending of mail.

The organization record shows the same list for one organization. Paths are under `apps/web/src/` unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | n/a: the rule covers devices, assets, tickets and alerts | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Fail | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described once in the [area's inventory](README.md#shared-faults).

- SF1, page headers are written by hand (rule 13): `components/billing/quotes/QuotesPage.tsx:425-443`.
- SF2, lists, their search box and their filters are written by hand (rules 6 and 13): `components/billing/quotes/QuotesPage.tsx:471-491` and `:553`; status is the only filter.
- SF4, the organization of a row is plain text (rule 2): `components/billing/quotes/QuotesPage.tsx:610`.
- SF5, when the organization names cannot be read, the Organization column shows something that is not a name (rule 15): `components/billing/quotes/QuotesPage.tsx:159-162`.
- SF6, dates do not follow the date format and time zone the user chose (rule 4): `components/billing/quotes/QuotesPage.tsx:642`.
- SF7, some text is English in every language (rule 4): the word "failed" at `components/billing/quotes/QuotesPage.tsx:398`.
- SF8, search text and sort order are lost on reload and on Back (rule 12): `components/billing/quotes/QuotesPage.tsx:138-139`.

## Findings

### F1. The list shows the newest 50 quotes and does not say so; there is no next page, and a search for an older quote says "No quotes match these filters."
- Rule: 13. Mark: Fail.
- Evidence: `components/billing/quotes/QuotesPage.tsx:198-205` asks without a limit; the API stops at 50 (`packages/shared/src/validators/quotes.ts:489`, `apps/api/src/services/quoteService.ts:1236-1246`). Search and sort run over those rows (`components/billing/quotes/QuotesPage.tsx:348-369`), and the text is at `:519-522`, verified in code.
- Cost: A. Size: M.
- Belongs to: F4.
- Fix: search, sort and page on the server. Filed: . Fixed: .

### F2. "Out for signature" and "Drafts" count only the 50 quotes on screen, and disappear or change with the status filter.
- Rule: 13. Mark: Fail.
- Evidence: `components/billing/quotes/QuotesPage.tsx:328-336` and `:446-466`, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: totals from the server for all quotes. Filed: . Fixed: .

### F3. "Start from" in the create dialog offers only the quotes the list has loaded: with a status filter on, the quote to copy is not there.
- Rule: 15. Mark: Partial.
- Evidence: `components/billing/quotes/QuotesPage.tsx:789-793` uses the filtered list read at `:198`; nothing says that it is cut, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: a choice that searches all quotes. Filed: . Fixed: .

### F4. A title typed in the create dialog is still there after Cancel, and goes into the next quote if nobody notices.
- Rule: 9. Mark: Partial.
- Evidence: `components/billing/quotes/QuotesPage.tsx:256-266` clears every field except the title, which is cleared only after a quote was made (`:289`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: clear the title when the dialog opens. Filed: . Fixed: .

### F5. In the list, Duplicate shows only with the mouse over the row or with keyboard focus, so it cannot be seen on a touch screen; the quote's own page has Clone.
- Rule: 9. Mark: Partial.
- Evidence: `components/billing/quotes/QuotesPage.tsx:645-652`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: always show it, or put it in a row menu. Filed: . Fixed: .

### F6. The "Out for signature" card is not a link, although the "Drafts" card next to it filters the list.
- Rule: 5. Mark: Partial.
- Evidence: `components/billing/quotes/QuotesPage.tsx:449-455` against `:462`, verified in code.
- Cost: B. Size: M.
- Belongs to: F4.
- Fix: a filter for sent and viewed quotes, set by the card. Filed: . Fixed: .
