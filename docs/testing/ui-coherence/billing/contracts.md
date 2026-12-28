# `/contracts`: Contracts

- Component: `components/contracts/ContractsTabs.tsx`. Type: List.
- Marked in code at `613231353701d6a004dae27bce65611850a3dca5`, 2026-12-22. In the app: not run.
- Not looked at: what each role sees; the live behaviour of the bulk actions.

The marks are for the shell and its tabs together. The organization record shows the same list for one organization. Paths are under `apps/web/src/` unless they start with `apps/` or `packages/`.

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
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Fail | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Contracts (opens first) | The list with its totals: F1, F2, F5. |
| Currency mismatches | A report with "load more", opened from a banner; there is no visible tab for it. Rules 5, 11 and 15: F3, F4, F6. |

## Shared faults

Described once in the [area's inventory](README.md#shared-faults).

- SF1, page headers are written by hand (rule 13): `components/contracts/ContractsList.tsx:347-350` and `components/contracts/CurrencyMismatchesTab.tsx:94-97`.
- SF2, lists, their search box and their filters are written by hand (rules 6 and 13): `components/contracts/ContractsList.tsx:396-409`; status is the only filter.
- SF3, loading and error states are written by hand, and several have no Retry (rule 15): no Retry at `components/contracts/CurrencyMismatchesTab.tsx:99-104`.
- SF4, the organization of a row is plain text (rule 2): `components/contracts/ContractsList.tsx:551` and `components/contracts/CurrencyMismatchesTab.tsx:140`.
- SF5, when the organization names cannot be read, the Organization column shows something that is not a name (rule 15): `components/contracts/ContractsList.tsx:129-132`.
- SF6, dates do not follow the date format and time zone the user chose (rule 4): `components/contracts/ContractsList.tsx:560` and `:570`.
- SF7, some text is English in every language (rule 4): "cancelled" and "deleted" at `components/contracts/ContractsList.tsx:602` and `:612`.
- SF8, search text and sort order are lost on reload and on Back (rule 12): `components/contracts/ContractsList.tsx:121-122`.

## Findings

### F1. The list shows the newest 50 contracts and does not say so; there is no next page, and a search for an older contract says "No contracts match these filters."
- Rule: 13. Mark: Fail.
- Evidence: `components/contracts/ContractsList.tsx:153-161` asks without a limit; the server stops at 50 (`apps/api/src/services/contractService.ts:642-645`). Search and sort run over those rows (`components/contracts/ContractsList.tsx:198-230`), and the text is at `:449-452`, verified in code.
- Cost: A. Size: M.
- Belongs to: F4.
- Fix: search, sort and page on the server. Filed: . Fixed: .

### F2. "Est. monthly recurring" and the number of active contracts count only the 50 contracts on screen, and change with the status filter: with "Draft" chosen, recurring income is zero.
- Rule: 13. Mark: Fail.
- Evidence: `components/contracts/ContractsList.tsx:244-259` and `:412-429`, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: a total from the server for all active contracts. Filed: . Fixed: .

### F3. When the currency report cannot be read, it shows the error and below it "No currency mismatches. Every contract is stamped in its organization's billing currency."
- Rule: 15. Mark: Fail.
- Evidence: `components/contracts/CurrencyMismatchesTab.tsx:99-114`, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: the error with Retry in place of the empty text. Filed: . Fixed: .

### F4. The only way to the currency report is a banner; when its check fails there is no banner, and the search does not know the report.
- Rule: 11. Mark: Partial.
- Evidence: `components/contracts/ContractsList.tsx:320-332` and `:382`; `lib/paletteIndex.ts:75` has no word for it, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a lasting link on the page and a palette entry. Filed: . Fixed: .

### F5. In the bulk bar, "Cancel" cancels the selected contracts; it reads like a way to leave the selection.
- Rule: 4. Mark: Partial.
- Evidence: `components/contracts/ContractsList.tsx:591`; the question that follows does name the action (`:603-605`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "Cancel contracts". Filed: . Fixed: .

### F6. The report gives the number of draft invoices that block a contract, but not which ones they are.
- Rule: 5. Mark: Partial.
- Evidence: `components/contracts/CurrencyMismatchesTab.tsx:160-165`; the row has their ids, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: open the draft invoices from the number. Filed: . Fixed: .
