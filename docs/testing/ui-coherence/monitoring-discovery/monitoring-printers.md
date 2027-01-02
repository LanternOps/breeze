# `/monitoring/printers`: Printers

- Component: `components/monitoring/printers/PrintersPage.tsx`. Type: List.
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Marked again after #15713 (Supplies is the shared list of network assets), 2026-12-29: in code, and in a browser with mocked answers at 1366 and 390 px. The evidence lines of a fixed finding name the code as it was.
- Not looked at: the exported CSV in the hand of a reader; a fleet above the limits that cut the list; how the page behaves for each role.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass: Supplies is `NetworkAssetListView`; Usage is a report | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Pass: Open Web UI and the row menu | app |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Pass: each export holds every printer that matches, over all pages | app |
| 6 | One filter language | Pass: one filter bar for both tabs | app |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Pass: the row menu changes an asset, and the list is read again | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass: tab, period, site, filter, search, order, page and rows per page | app |
| 13 | One skeleton per page type | Pass | code |
| 14 | One overlay grammar | Pass: the row menu, its question and the column chooser are the shared ones | code |
| 15 | Every state is designed | Partial | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Supplies | Opens first, with what needs attention at the top. The shared list: pages, an order for each column, columns to choose, a row menu. |
| Usage | A report by organization, with a period. The filter bar and the cards narrow it as they do Supplies. No pages and no columns to choose. Its own error with Try again. |

Shared faults (see [the area README](README.md#shared-faults)): SF7 (rule 4). SF2, SF3, SF4 and SF6 are gone from this page.

## Findings

### F1. When the supply history is too long to read, every run-out estimate disappears, "Runs out in 14 days" reads 0, and the page says only that the list of printers is cut, which it is not.
- Rule: 15. Mark: Partial.
- Evidence: `apps/api/src/services/networkPrinterFleet.ts:332` and `:390`; the card counts from the estimates (`:449-451`); one flag stands for both cuts (`:454`); the page: `components/monitoring/printers/PrintersPage.tsx:457-461`; the export is marked as cut too (`:210-212`); the empty cell says "Needs at least 7 days of readings" (`components/monitoring/printers/PrinterSuppliesTable.tsx:150-151`), verified in code.
- Cost: A. Size: M.
- Fix: A flag of its own, and `PartialFailureNotice` that says the estimates are missing. Filed: . Fixed: #15036.
- Belongs to: S1.

### F2. On the Usage tab a pressed summary card is highlighted, and nothing in the report changes.
- Rule: 5. Mark: Partial.
- Evidence: `components/monitoring/printers/PrintersPage.tsx:454-456` sets a filter that only the Supplies rows use (`:178-181`); the Usage content does not read it (`:412-432`), verified in code.
- Cost: B. Size: S.
- Fix: Go to the Supplies tab with the filter, or leave the cards out of Usage. Filed: . Fixed: #15707.
- Belongs to: this area.

### F3. The summary cards count only the printers that were loaded, and do not say so when the list is cut.
- Rule: 5. Mark: Partial.
- Evidence: the list is cut first (`apps/api/src/services/networkPrinterFleet.ts:249-250`) and the cards count what is left (`:443-452`); the notice below the cards speaks of the list (`components/monitoring/printers/PrintersPage.tsx:457-461`), verified in code.
- Cost: B. Size: S.
- Fix: Count before the cut. Filed: . Fixed: #15476 (the notice says that the figures count only these printers; the count is still of the printers that were read).
- Belongs to: this area.

### F4. The usage report cannot be narrowed to a printer or a state, or searched.
- Rule: 6. Mark: Partial.
- Evidence: the Usage tab has the period only: `components/monitoring/printers/PrintersPage.tsx:361-398`, verified in code.
- Cost: B. Size: S.
- Fix: The same search and site filter on both tabs. Filed: . Fixed: #15707.
- Belongs to: this area.

### F5. For a printer that stopped reporting, the lowest level and the run-out estimate are drawn as current; the state cell says it stopped, and the bars are dimmed.
- Rule: 15. Mark: Partial.
- Evidence: `components/monitoring/printers/PrinterSuppliesTable.tsx:110` dims the bars; `:122-126` and `:132-148` do not look at the state, verified in code.
- Cost: B. Size: S.
- Fix: Dim all three. Filed: . Fixed: #15476 (the last value is muted, with its day).
- Belongs to: this area.

### F6. The notice about a cut list tells the user to pick an organization, also when one is chosen already.
- Rule: 15. Mark: Partial.
- Evidence: `components/monitoring/printers/PrintersPage.tsx:457-461` with the text `printers.truncated` in `locales/en/monitoring.json`, verified in code.
- Cost: C. Size: S.
- Fix: Another text when an organization is chosen. Filed: . Fixed: #15476.
- Belongs to: this area.

### F7. A usage report over too long a period says only that it could not be loaded, with a Try again that cannot help; the API says to narrow it.
- Rule: 15. Mark: Partial.
- Evidence: `apps/api/src/routes/monitoringPrinters.ts:152-153`; `components/monitoring/printers/PrintersPage.tsx:156` drops the reason, drawn at `:416-426`, verified in code.
- Cost: B. Size: S.
- Fix: Show the reason, with a button to a shorter period. Filed: . Fixed: #15476.
- Belongs to: this area.

### F8. A user without access gets a sentence in a red box, not the shared page for it.
- Rule: 15. Mark: Partial.
- Evidence: `components/monitoring/printers/PrintersPage.tsx:443-452`, `:416-426`, verified in code.
- Cost: C. Size: S.
- Fix: `AccessDenied`. Filed: . Fixed: .
- Belongs to: S1.
