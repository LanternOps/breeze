# `/contracts/[id]`: Contract

- Component: `components/contracts/ContractWorkspace.tsx`. Type: Record.
- Marked in code at `613231353701d6a004dae27bce65611850a3dca5`, 2026-12-22. In the app: not run.
- Not looked at: the editor (`ContractEditor`) was read by searching for reads, limits, errors, questions and disabled controls, not from top to bottom; the inside of the deliverable dialogs, which the organization record shares; the content of a generated invoice; what each role sees.

Includes the create form that `/contracts/new` opens. Paths are under `apps/web/src/` unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | n/a: the rule covers devices, assets, tickets and alerts | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a: no list with bulk actions | code |
| 6 | One filter language | n/a: no list to filter | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Fail | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

## Shared faults

Described once in the [area's inventory](README.md#shared-faults).

- SF1, page headers are written by hand (rule 13): `components/contracts/ContractWorkspace.tsx:200-226`.
- SF3, loading and error states are written by hand, and several have no Retry (rule 15): no Retry at `components/contracts/ContractWorkspace.tsx:173-184`, `components/contracts/HourBlockPanel.tsx:161-164` and `components/deliverables/DeliverableTable.tsx:222-225`.
- SF6, dates do not follow the date format and time zone the user chose (rule 4): `components/contracts/ContractDetail.tsx:27` and `:355`.

## Findings

### F1. A user who may see only some sites cannot open an active contract that also covers other sites: the page breaks.
- Rule: 15. Mark: Fail.
- Evidence: for such a contract the API sends no billing history, `periods: null` (`apps/api/src/services/contractService.ts:553-562`), and the page reads its length (`components/contracts/ContractDetail.tsx:103` and `:503`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: accept the missing history and say why it is not shown. Filed: . Fixed: .

### F2. When the API leaves out lines the user may not see, the page shows the rest as the whole contract.
- Rule: 15. Mark: Fail.
- Evidence: the API marks the answer with `linesFilteredBySiteScope` (`apps/api/src/services/contractService.ts:553-562`); a search for that name in `apps/web/src/` finds nothing, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: one line above the table: some lines are not shown. Filed: . Fixed: .

### F3. Outside the editor, the contract does not say which organization it belongs to.
- Rule: 10. Mark: Fail.
- Evidence: `components/contracts/ContractWorkspace.tsx:200-226` and `components/contracts/ContractDetail.tsx:335-401`; a search for `EntityLink` in both files finds nothing. The editor has the link (`components/contracts/ContractEditor.tsx:999`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: the organization as a link in the header. Filed: . Fixed: .

### F4. A draft contract cannot be deleted from its own page; the user has to go back, tick it in the list and use the bulk bar.
- Rule: 13. Mark: Fail.
- Evidence: "Delete draft" is on the read-only view (`components/contracts/ContractDetail.tsx:634-644`), but a user who may write sees the editor for a draft (`components/contracts/ContractWorkspace.tsx:196`, `:286-290`); a search for `deleteContract` in `ContractEditor.tsx` finds nothing, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: offer it in the editor too. Filed: . Fixed: .

### F5. On a draft, or while editing, the "under agreement" mark in the header goes nowhere, and the signed agreements cannot be seen.
- Rule: 2. Mark: Fail.
- Evidence: the mark goes to the section `signed-agreements` (`components/contracts/ContractWorkspace.tsx:210-218`), which only the read-only view has (`components/contracts/ContractDetail.tsx:540-548`); a search for that name in `ContractEditor.tsx` finds nothing, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: show the section in the editor too, as was done for the deliverables. Filed: . Fixed: .

### F6. When the catalog cannot be read, the field that links a line to a catalog item is not there, and nothing says why.
- Rule: 15. Mark: Fail.
- Evidence: `components/contracts/ContractEditor.tsx:417-424` and `:1948`, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: keep the field, with the error and Retry. Filed: . Fixed: .

### F7. The Pax8 dialog lists the first 100 subscriptions of the organization and does not say so.
- Rule: 15. Mark: Fail.
- Evidence: `components/contracts/ContractPax8Drawer.tsx:68-71` and `:134-135`; the API can send up to 500 (`apps/api/src/routes/pax8.ts:123`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: read all of them, or say that the list is cut. Filed: . Fixed: .

### F8. The catalog search of the editor covers the first 200 items only; for a later item it says "No matching catalog items."
- Rule: 15. Mark: Fail.
- Evidence: `components/contracts/ContractEditor.tsx:418` loads 200, `components/catalog/CatalogItemPicker.tsx:59-65` searches those, and the text is `locales/en/common.json:1013`, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: search on the server. Filed: . Fixed: .

### F9. "Generate invoice now" makes an invoice on one click, without asking.
- Rule: 9. Mark: Partial.
- Evidence: `components/contracts/ContractDetail.tsx:607-618` and `:179-193`; cancelling the contract and deleting a draft do ask (`:775-795`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: ask, with the period and the estimate. Filed: . Fixed: .

### F10. When a change of currency is refused, the rows that block it are listed by their internal id.
- Rule: 2. Mark: Fail.
- Evidence: `components/contracts/ContractDetail.tsx:732-742`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: the invoice number, the period or the line instead of the id. Filed: . Fixed: .

### F11. In the billing history every invoice is called "View invoice", so an invoice number cannot be found on the page.
- Rule: 2. Mark: Fail.
- Evidence: `components/contracts/ContractDetail.tsx:515-522` and `components/contracts/HourBlockPanel.tsx:193-194`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: send the number and use it as the link. Filed: . Fixed: .

### F12. The site and the device group of a line are plain text.
- Rule: 2. Mark: Fail.
- Evidence: `components/contracts/ContractDetail.tsx:454-470`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: links to the site and to the group. Filed: . Fixed: .

### F13. When the outcome of a period cannot be read, the page says "Could not load the device list."
- Rule: 4. Mark: Partial.
- Evidence: `components/contracts/PeriodOutcomeRow.tsx:122-126` uses a text of the invoice page (`locales/en/billing.json:2190`), verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: a text of its own, with Retry. Filed: . Fixed: .

### F14. "Create contract" is off without saying what is missing.
- Rule: 9. Mark: Partial.
- Evidence: `components/contracts/ContractEditor.tsx:2057-2063` and `:545`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say what is missing next to the button. Filed: . Fixed: .

### F15. The dialog that changes the currency is a second one: invoices and quotes share another.
- Rule: 8. Mark: Partial.
- Evidence: `components/contracts/ContractDetail.tsx:648-765` against `components/billing/ChangeCurrencyDialog.tsx`, used by `InvoiceDetail.tsx` and `QuoteDetail.tsx`, verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: extend the shared dialog with the confirmation and the blocking rows. Filed: . Fixed: .

### F16. A new contract does not start with the organization chosen at the top of the page; a new quote and a new invoice do.
- Rule: 10. Mark: Fail.
- Evidence: `components/contracts/ContractWorkspace.tsx:43-46` takes it only from the link, and `components/contracts/ContractEditor.tsx:234` starts empty; a search for `currentOrgId` in both files finds nothing. The quote dialog reads it (`components/billing/quotes/QuotesPage.tsx:259`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: start with the chosen organization. Filed: . Fixed: .

### F17. The editing state of an active contract is not in the URL: a reload goes back to the read-only view.
- Rule: 12. Mark: Partial.
- Evidence: `components/contracts/ContractWorkspace.tsx:54` and `:249-257`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: keep it in the hash. Filed: . Fixed: .
