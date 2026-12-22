# `/billing/invoices/[id]`: Invoice

- Component: `components/billing/InvoiceWorkspace.tsx`. Type: Record.
- Marked in code at `613231353701d6a004dae27bce65611850a3dca5`, 2026-12-22. In the app: not run.
- Not looked at: the pages the customer sees; a real payment, refund or charge; the accounting system behind the sync card; what each role sees.

The marks are for the shell and its tabs together. Paths are under `apps/web/src/` unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a: the lists on this page are parts of the invoice | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | n/a: the rule covers devices, assets, tickets and alerts | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a: no list with bulk actions | code |
| 6 | One filter language | n/a: no list to filter | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Editor (drafts only) | Stays on the page while another tab is open, so nothing typed is lost. Rule 15: F4. Rule 2: F8. It names the customer. |
| Preview | The document as the customer sees it, with Retry. No difference. |
| Detail | Opens first once the invoice is issued. Rules 2, 10 and 15: F2, F5 to F7, F9, F10. |

## Shared faults

Described once in the [area's inventory](README.md#shared-faults).

- SF3, loading and error states are written by hand, and several have no Retry (rule 15): no Retry at `components/billing/InvoiceWorkspace.tsx:165-176`.
- SF6, dates do not follow the date format and time zone the user chose (rule 4): `components/billing/InvoiceDetail.tsx:599`.
- SF9, the tab strip is written by hand (rule 13): `components/billing/shared/DocumentWorkspace.tsx:164-190`.

## Findings

### F1. When the invoice cannot be read again after an action, nothing is said: after a payment or a void the page keeps the old balance and status under a success message.
- Rule: 15. Mark: Fail.
- Evidence: `components/billing/InvoiceWorkspace.tsx:105-113` leaves out every error of such a read; it runs after each action (`components/billing/InvoiceDetail.tsx:232`), verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: say that the page is not up to date, with Retry; the quote editor already does. Filed: . Fixed: .

### F2. The payments card says "No payments recorded." while it is still reading, and also when the request fails on the way.
- Rule: 15. Mark: Fail.
- Evidence: the list starts empty (`components/billing/InvoiceDetail.tsx:163`), only an answer from the server can set the error (`:215-228`), and the text is at `:816-817`, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: a loading state, and the existing error with Retry for a request that fails. Filed: . Fixed: .

### F3. In "Issue & send", the box for the device appendix can be off while the invoice goes out with the appendix.
- Rule: 15. Mark: Fail.
- Evidence: a failed read of the partner's default counts as "off" (`components/billing/InvoiceActions.tsx:117-129`); the box shows that (`components/billing/InvoiceSendComposer.tsx:396-406`), an unchanged box is not sent (`:251`), and the server then uses the real default (`apps/api/src/services/invoiceService.ts:1878`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: say that the default could not be read, or always send the choice shown. Filed: . Fixed: .

### F4. The catalog search of the editor covers the first 200 items only; for a later item it says "No matching catalog items."
- Rule: 15. Mark: Fail.
- Evidence: `components/billing/InvoiceEditor.tsx:332` loads 200, `components/catalog/CatalogItemPicker.tsx:59-65` searches those, and the text is `locales/en/common.json:1013`, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: search on the server. Filed: . Fixed: .

### F5. Once an invoice is issued, the page names the customer only inside the preview: the header and the Detail tab do not, and nothing links to the organization.
- Rule: 10. Mark: Fail.
- Evidence: the header has the number and the status only (`components/billing/InvoiceWorkspace.tsx:202-235`) and Detail shows the sender (`components/billing/InvoiceDetail.tsx:721-725`); a search for `billTo` and `EntityLink` in `InvoiceDetail.tsx` finds nothing. Only the editor of a draft has it (`components/billing/InvoiceEditor.tsx:931-937`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: the customer as a link in the header, on every tab. Filed: . Fixed: .

### F6. The invoice does not say which contract or quote it came from, although both of those link to the invoice.
- Rule: 13. Mark: Partial.
- Evidence: a search for `contractId`, `quoteId` and `sourceQuote` in `InvoiceWorkspace.tsx` and `InvoiceDetail.tsx` finds nothing; the links the other way are at `components/contracts/ContractDetail.tsx:515-522` and `components/billing/quotes/QuoteDetail.tsx:335-337`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: send the source with the invoice and link it. Filed: . Fixed: .

### F7. The ticket number on a line is plain text on the Detail tab; in the editor the same number is a link.
- Rule: 2. Mark: Fail.
- Evidence: `components/billing/InvoiceDetail.tsx:539-548` against `components/billing/InvoiceEditor.tsx:1269-1278`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `EntityLink` with kind `ticket` in both places. Filed: . Fixed: .

### F8. For a customer without a billing contact, the link "Add one in Organization settings" opens the list of all organizations.
- Rule: 2. Mark: Fail.
- Evidence: `components/billing/InvoiceEditor.tsx:946-949`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: open the billing settings of this organization. Filed: . Fixed: .

### F9. The devices an invoice line billed are plain text, so a disputed device has to be searched for by name.
- Rule: 2. Mark: Fail.
- Evidence: `components/billing/InvoiceLineDevices.tsx:117-123`; the row has the device id, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `EntityLink` with kind `device` while the device exists. Filed: . Fixed: .

### F10. When the billed devices cannot be read there is no Retry, and closing and opening the line does not read again; when a later page fails, the devices already shown disappear.
- Rule: 15. Mark: Fail.
- Evidence: `components/billing/InvoiceLineDevices.tsx:84`, `:94-101` and `:149-159`, verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: the error with Retry, below the rows already read. Filed: . Fixed: .

### F11. "Issue" gives the invoice its number on one click; next to it, "Issue & send" opens a dialog first.
- Rule: 9. Mark: Partial.
- Evidence: `components/billing/InvoiceActions.tsx:431-437`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: ask before a number is given. Filed: . Fixed: .

### F12. The box that keeps an invoice out of autopay can be off without saying why.
- Rule: 9. Mark: Partial.
- Evidence: `components/billing/InvoiceDetail.tsx:600-602`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a title with the reason. Filed: . Fixed: .
