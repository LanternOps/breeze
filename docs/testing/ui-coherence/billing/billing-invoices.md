# `/billing/invoices`: Invoices

- Component: `components/billing/InvoicesPage.tsx`. Type: List.
- Marked in code at `613231353701d6a004dae27bce65611850a3dca5`, 2026-12-22. In the app: not run.
- Not looked at: the push to an accounting system after it was queued; the content of the export; what each role sees.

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

- SF1, page headers are written by hand (rule 13): `components/billing/InvoicesPage.tsx:524-557`.
- SF2, lists, their search box and their filters are written by hand (rules 6 and 13): `components/billing/InvoicesPage.tsx:596-642` and `:704`.
- SF4, the organization of a row is plain text (rule 2): `components/billing/InvoicesPage.tsx:763` and `:856`.
- SF5, when the organization names cannot be read, the Organization column shows something that is not a name (rule 15): `components/billing/InvoicesPage.tsx:188-191`.
- SF6, dates do not follow the date format and time zone the user chose (rule 4): `components/billing/InvoicesPage.tsx:764-767`.
- SF7, some text is English in every language (rule 4): the word "failed" at `components/billing/InvoicesPage.tsx:395`.
- SF8, search text and sort order are lost on reload and on Back (rule 12): `components/billing/InvoicesPage.tsx:157-158`.

## Findings

### F1. The filter "Issued from / Issued to" does nothing: the list stays the same, and the page shows it as filtered.
- Rule: 6. Mark: Fail.
- Evidence: the page sends both dates (`components/billing/InvoicesPage.tsx:229-230`), the API accepts them (`packages/shared/src/validators/invoices.ts:115-116`), and the read does not use them (`apps/api/src/services/invoiceService.ts:1235-1257`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: filter on the issue date in the read. Filed: . Fixed: .

### F2. The list shows the newest 50 invoices and does not say so; there is no next page, and a search for an older invoice says "No invoices match these filters."
- Rule: 13. Mark: Fail.
- Evidence: `components/billing/InvoicesPage.tsx:226-240` asks without a limit; the API stops at 50 (`packages/shared/src/validators/invoices.ts:117`, `apps/api/src/services/invoiceService.ts:1255-1256`). Search and sort run over those rows (`components/billing/InvoicesPage.tsx:466-486`), and the text is at `:672-679`, verified in code.
- Cost: A. Size: M.
- Belongs to: F4.
- Fix: search, sort and page on the server. Filed: . Fixed: .

### F3. "Outstanding", "Drafts" and "Overdue" count only the 50 invoices on screen, and change with the status filter: with "Draft" chosen, outstanding is zero.
- Rule: 13. Mark: Fail.
- Evidence: `components/billing/InvoicesPage.tsx:489-500` and `:560-591`, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: totals from the server for the whole book. Filed: . Fixed: .

### F4. When the organizations cannot be read, the export dialog offers only "All organizations" and shows no error.
- Rule: 15. Mark: Partial.
- Evidence: `components/billing/BillablesExportCard.tsx:33-37` and `:94-97`, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: say so, with Retry. Filed: . Fixed: .

### F5. Bulk Issue gives numbers to all selected invoices on one click; Void and Delete ask first.
- Rule: 9. Mark: Partial.
- Evidence: `components/billing/InvoicesPage.tsx:876-879`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: ask, with the number and the total. Filed: . Fixed: .

### F6. The "Outstanding" card is not a link, although the two cards next to it filter the list.
- Rule: 5. Mark: Partial.
- Evidence: `components/billing/InvoicesPage.tsx:562-568` against `:574` and `:585`, verified in code.
- Cost: B. Size: M.
- Belongs to: F4.
- Fix: a filter for open invoices, set by the card. Filed: . Fixed: .
