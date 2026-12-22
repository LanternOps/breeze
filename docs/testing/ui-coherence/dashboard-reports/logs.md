# `/logs`: Event Logs

- Component: `components/logs/LogSearch.tsx`. Type: List.
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Not looked at: how far the estimated total is from the true one; what each role sees; searches saved by other people.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | n/a, a log line has no actions | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, log lines have no bulk action | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | n/a, starts no action on an object | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/logs/LogSearch.tsx:154-157` and `:402-406`; no Retry beside the error, though the search button can be pressed again.
- SF2 (rule 10), with all organizations in view, a row or a card does not say whose it is. Here: the columns are `components/logs/LogSearch.tsx:425-430`, and the device cell is told to leave the organization out (`:448-452`).
- SF3 (rule 12), filters, sorting, page or tab are lost on reload and are not in a shared link. Here: the whole search (`components/logs/LogSearch.tsx:61-76`).
- SF4 (rule 2), names of organizations, sites, devices, users or reports are plain text. Here: the site (`components/logs/LogSearch.tsx:453`); the device is a link.
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/logs/LogSearch.tsx:275-278`.
- SF6 (rule 4), fixed English words, and names from the code, are shown in every language. Here: level and category (`components/logs/LogSearch.tsx:441` and `:444`) and the headers of the file (`:236-245`).

## Findings

### F1. A search that fails says "0 shown of 0 total" and "No logs matched the current filters." under the error.
- Rule: 15. Mark: Partial.
- Evidence: the rows and the total are set to empty before the search (`components/logs/LogSearch.tsx:114-119`) and stay so when it fails (`:167-170`); the texts are at `:412-418` and `:458-464`, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: no count and no empty text while there is an error, and Retry beside it. Filed: . Fixed: .

### F2. The total is often an estimate and is shown as an exact number.
- Rule: 15. Mark: Partial.
- Evidence: the page asks for an estimate (`components/logs/LogSearch.tsx:143`); the server counts a part of the time range and multiplies (`apps/api/src/services/logSearch.ts:497-519`) and says so in its answer (`:522-534`), which the page does not read. It is exact on the last page and for a short range, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: "about 12,000" when the answer says estimated. Filed: . Fixed: .

### F3. Pressing Search again never shows newer logs, because the end time stays at the moment the page was opened.
- Rule: 15. Mark: Partial.
- Evidence: `components/logs/LogSearch.tsx:75-76` and `:137-140`, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: an end time of "now" that moves, until the person sets one. Filed: . Fixed: .

### F4. A saved search keeps fixed dates, so next week it still shows this week's logs.
- Rule: 9. Mark: Partial.
- Evidence: `components/logs/LogSearch.tsx:203-214`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: save "last 24 hours" as such; the server needs a relative range. Filed: . Fixed: .

### F5. Saving a search gives no message when it works.
- Rule: 9. Mark: Partial.
- Evidence: `components/logs/LogSearch.tsx:187-228`; the request does not go through `runAction`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `runAction` with a success text. Filed: . Fixed: .

### F6. Choosing a saved search hides the filter form, so nobody can see what it searches for or change it.
- Rule: 6. Mark: Partial.
- Evidence: `components/logs/LogSearch.tsx:297-300`; a search for `DELETE` and `PUT` in the file finds nothing, so it cannot be removed or renamed either, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: fill the form from the saved search, and add rename and delete. Filed: . Fixed: .

### F7. Export writes only the lines on the page, 250 at most, and does not say so.
- Rule: 15. Mark: Partial.
- Evidence: `components/logs/LogSearch.tsx:230-271`, with the page sizes at `:353-355`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: name the button "Export this page", or export the whole search on the server. Filed: . Fixed: .

### F8. The search cannot be narrowed to a device, a site or a category, though each line shows them.
- Rule: 6. Mark: Partial.
- Evidence: the form has text, source, times, number of rows and level (`components/logs/LogSearch.tsx:300-371`); the columns are `:425-430`, verified in code.
- Cost: B. Size: M.
- Belongs to: F1.
- Fix: the shared filter bar. Filed: . Fixed: .

### F9. Each typed letter empties the list and starts a new search, so the Search button only repeats it.
- Rule: 9. Mark: Partial.
- Evidence: `components/logs/LogSearch.tsx:174-179` with `:114-119`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: search on the button and on Enter only. Filed: . Fixed: .

### F10. The name of a saved search is asked in a browser window.
- Rule: 14. Mark: Partial.
- Evidence: `components/logs/LogSearch.tsx:188`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `Dialog`. Filed: . Fixed: .

### F11. The logs have Previous and Next; a log uses "load more".
- Rule: 13. Mark: Partial.
- Evidence: `components/logs/LogSearch.tsx:469-489`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: "Load more". Filed: . Fixed: .
