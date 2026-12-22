# `/billing/quotes/[id]`: Quote

- Component: `components/billing/quotes/QuoteWorkspace.tsx`. Type: Record.
- Marked in code at `613231353701d6a004dae27bce65611850a3dca5`, 2026-12-22. In the app: not run.
- Not looked at: the dialog for a decline on behalf of the customer (`DeclineOnBehalfDialog`); parts of the dialog for an acceptance on behalf (`AcceptOnBehalfDialog`) and of the header dialogs (`QuoteActions`); the editor (`QuoteEditor`), its section cards and its line rows were read by searching for reads, limits, errors and disabled controls, not from top to bottom; the pages the customer sees; what each role sees.

The marks are for the shell and its tabs together. Paths are under `apps/web/src/` unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a: the lists on this page are parts of the quote | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | n/a: the rule covers devices, assets, tickets and alerts | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a: no list with bulk actions | code |
| 6 | One filter language | n/a: no list to filter | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Editor (drafts only) | Stays on the page while another tab is open, so nothing typed is lost. Rule 15: F1 to F6. |
| Preview | The document as the customer sees it, with Retry. No difference. |
| Detail | Opens first once the quote is sent. Names the customer as a link and links the invoice, the contracts and the revisions. Rules 2, 9 and 15: F7 to F11. |

## Shared faults

Described once in the [area's inventory](README.md#shared-faults).

- SF3, loading and error states are written by hand, and several have no Retry (rule 15): no Retry at `components/billing/quotes/QuoteWorkspace.tsx:200-211`; a refused read looks like a failure (`:118-120`).
- SF6, dates do not follow the date format and time zone the user chose (rule 4): `components/billing/quotes/QuoteDetail.tsx:274` and `:708`.
- SF7, some text is English in every language (rule 4): "Dynamic" and "Static" at `components/billing/quotes/QuoteBlockCard.tsx:935`.
- SF9, the tab strip is written by hand (rule 13): `components/billing/shared/DocumentWorkspace.tsx:164-190`.

## Findings

### F1. When the agreement templates cannot be read, the editor says, after a passing message, "No agreement templates yet. Create one", and does not read them again until the page is reloaded.
- Rule: 15. Mark: Fail.
- Evidence: `components/billing/quotes/QuoteEditor.tsx:1202-1213` marks the list as read before the answer is there; the text is at `:2431-2450`, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: the shared error with Retry in place of the empty text. Filed: . Fixed: .

### F2. Above 200 catalog items the editor says "Showing the first 200 catalog items — search to find the rest.", but the search covers those 200 only.
- Rule: 15. Mark: Fail.
- Evidence: `components/billing/quotes/QuoteBlockCard.tsx:781-785` and `locales/en/billing.json:1056`; the list is read at `components/billing/quotes/QuoteEditor.tsx:697`, and `components/catalog/CatalogItemPicker.tsx:59-65` searches what was read, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: search on the server; until then, a text that is true. Filed: . Fixed: .

### F3. When the device groups or the sites cannot be read, the form for a new line shows empty choices without an error; for the sites only "all sites" is left, so the line can be priced for too many devices.
- Rule: 15. Mark: Fail.
- Evidence: `components/billing/quotes/QuoteBlockCard.tsx:148-158`, `:935` and `:940`; the same choices on an existing line do show an error (`components/billing/quotes/QuoteLineRows.tsx:317-319`, `:353`), verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: the same error as on an existing line, with Retry. Filed: . Fixed: .

### F4. When the price of a Pax8 product cannot be read, the product looks as if it has no price: "Import & add" stays off without a reason, and searching again does not read the price again.
- Rule: 15. Mark: Fail.
- Evidence: `components/billing/quotes/Pax8ProductLookup.tsx:56-69` keeps an empty answer for a refused or failed read, and `:172` turns the button off, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: say that the price could not be read, with Retry. Filed: . Fixed: .

### F5. A Pax8 search without a match shows nothing at all, so the user cannot tell whether it ran.
- Rule: 15. Mark: Fail.
- Evidence: `components/billing/quotes/Pax8ProductLookup.tsx:84-86` and `:119-121`; the distributor search next to it does say so (`components/billing/quotes/DistributorLookup.tsx:249-253`), verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: the same empty text as the distributor search. Filed: . Fixed: .

### F6. The nightly distributor search stops at 25 products and does not say so.
- Rule: 15. Mark: Fail.
- Evidence: `components/billing/quotes/DistributorLookup.tsx:34`, `:110` and `:255`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "Showing the first 25, keep typing to narrow". Filed: . Fixed: .

### F7. "Mark ordered" leaves out selected lines that are already fully on order, without saying so.
- Rule: 9. Mark: Partial.
- Evidence: `components/billing/quotes/QuoteOrderBreakdown.tsx:284-299`; such a line can still be ticked (`:428-438`). Only when every line is left out does the dialog say it (`components/billing/quotes/QuoteOrderTracking.tsx:155-158`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: name the lines that are left out. Filed: . Fixed: .

### F8. "Cancel line" cancels a recorded order on one click, next to "Mark received", and the page has no way to undo it.
- Rule: 9. Mark: Partial.
- Evidence: `components/billing/quotes/QuoteOrderTracking.tsx:399-411`; after that the row has no buttons (`:369`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: ask with `ConfirmDialog`. Filed: . Fixed: .

### F9. When the quote cannot be read again after a change on the Detail tab, the page keeps the old state and says nothing.
- Rule: 15. Mark: Fail.
- Evidence: `components/billing/quotes/QuoteWorkspace.tsx:306-308` ignores the answer that says whether the read worked (`:104-108`, `:128`), verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: the message the editor already shows. Filed: . Fixed: .

### F10. In the order dialog, "Record order" is off without saying which field is wrong.
- Rule: 9. Mark: Partial.
- Evidence: `components/billing/quotes/QuoteOrderTracking.tsx:248-255`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: say what is missing next to the button. Filed: . Fixed: .

### F11. The agreement in a quote is named as plain text; it does not open the template.
- Rule: 2. Mark: Partial.
- Evidence: `components/billing/quotes/QuoteDetail.tsx:566-584`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: link the name to the template. Filed: . Fixed: .
