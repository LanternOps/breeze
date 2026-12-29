# `/remote/sessions`: Session history

- Component: `components/remote/SessionHistoryPage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the recording part of the details, a hidden feature. The list is `components/remote/SessionHistory.tsx`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Fail | code |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF3 (rule 14), SF4 (rule 4), SF5 (rule 4), SF6 (rule 10), SF8 (rule 11).

## Findings

### F1. When the sessions cannot be read, the page shows no sessions and totals of zero.
- Rule: 15. Mark: Fail.
- Evidence: an answer that is not OK is dropped without a word and an exception goes only to the console (`components/remote/SessionHistory.tsx:326-333`); then the empty row (`:491-496`) and the tile `0` (`:378`) are drawn. Verified in code.
- Cost: A. Size: S.
- Fix: an error state with Retry, and no totals. Filed: . Fixed: .
- Belongs to: S1.

### F2. The totals, the search and the dates cover only the newest 100 sessions, and the page does not say so.
- Rule: 15. Mark: Fail.
- Evidence: `limit` is 100 (`components/remote/SessionHistory.tsx:322`); the tiles are added up from those rows (`:295-313`) and the filters look only in them (`:244-287`); the API sends the real total and sums (`apps/api/src/routes/remote/sessions.ts:724-729`), which are not used. Verified in code.
- Cost: A. Size: M.
- Fix: paging and totals from the server; the filters in the request. Filed: . Fixed: .
- Belongs to: this area.

### F3. The page calls itself an audit log, but lists only your own sessions that have ended.
- Rule: 15. Mark: Fail.
- Evidence: the subtitle (`components/remote/SessionHistory.tsx:356`); the list holds the caller's own sessions (`apps/api/src/routes/remote/sessions.ts:594-596`) that ended or failed (`:644-647`). The User filter (`components/remote/SessionHistory.tsx:436-449`) then offers one name. Verified in code.
- Cost: A. Size: S.
- Fix: say "Your ended sessions" and drop the User filter where there is one user. Filed: . Fixed: .
- Belongs to: this area.

### F4. Start times are in UTC, and nothing says so.
- Rule: 4. Mark: Partial.
- Evidence: the list formats in `en-US` and UTC (`components/remote/SessionHistory.tsx:28-29`, `:149-188`) and "Today" is the UTC day (`:268`), while the details use the user's own format (`components/remote/SessionHistoryPage.tsx:116-119`). Verified in code.
- Cost: A. Size: S.
- Fix: the shared date format in both places. Filed: . Fixed: .
- Belongs to: this area.

### F5. The "File Transfer" type finds only sessions that never connected, and VNC and proxy sessions are not listed.
- Rule: 6. Mark: Partial.
- Evidence: the option is `components/remote/SessionHistory.tsx:433`; file transfer sessions never go live (`apps/api/src/routes/remote/deviceActiveSessions.ts:40`); VNC and proxy sessions are kept as tunnels and the API takes no such type (`apps/api/src/routes/remote/schemas.ts:24`). Verified in code.
- Cost: B. Size: M.
- Fix: drop the option; decide whether tunnels belong in this list. Filed: . Fixed: .
- Belongs to: needs a spec.

### F6. The average duration counts a session without a duration as zero.
- Rule: 5. Mark: Partial.
- Evidence: `components/remote/SessionHistory.tsx:297-298`. Verified in code.
- Cost: B. Size: S.
- Fix: use the average the API sends. Filed: . Fixed: .
- Belongs to: this area.

### F7. Export says nothing when it fails, and exports other rows than the screen shows.
- Rule: 9. Mark: Fail.
- Evidence: the error goes only to the console (`components/remote/SessionHistoryPage.tsx:111-113`); the request does not carry the filters (`:59`). Verified in code.
- Cost: B. Size: S.
- Fix: a toast, and the filters in the request. Filed: . Fixed: .
- Belongs to: this area.

### F8. The filters, the page and the open session are lost on reload and cannot be shared.
- Rule: 12. Mark: Fail.
- Evidence: plain state: `components/remote/SessionHistory.tsx:225-229`, `components/remote/SessionHistoryPage.tsx:45`. Verified in code.
- Cost: B. Size: M.
- Fix: keep them in the hash. Filed: . Fixed: .
- Belongs to: this area.

### F9. There is no filter by status, so failed sessions cannot be picked out.
- Rule: 6. Mark: Partial.
- Evidence: the filters are type, user and date (`components/remote/SessionHistory.tsx:423-465`). Verified in code.
- Cost: B. Size: M.
- Fix: the shared filter bar. Filed: . Fixed: .
- Belongs to: F1.

### F10. A row offers only the details; connecting again takes a visit to the device.
- Rule: 3. Mark: Partial.
- Evidence: `components/remote/SessionHistory.tsx:505` opens the details; the details have View Device (`components/remote/SessionHistoryPage.tsx:287-297`). Verified in code.
- Cost: B. Size: S.
- Fix: the device cell with its row actions. Filed: . Fixed: .
- Belongs to: this area.

### F11. The table cannot be sorted.
- Rule: 13. Mark: Fail.
- Evidence: plain headings (`components/remote/SessionHistory.tsx:471-483`). Verified in code.
- Cost: C. Size: S.
- Fix: `SortableTh`. Filed: . Fixed: .
- Belongs to: this area.

### F12. The user, and the device in the details, are plain text.
- Rule: 2. Mark: Partial.
- Evidence: `components/remote/SessionHistory.tsx:524`, `components/remote/SessionHistoryPage.tsx:224`. Verified in code.
- Cost: C. Size: S.
- Fix: links to both. Filed: . Fixed: .
- Belongs to: this area.
