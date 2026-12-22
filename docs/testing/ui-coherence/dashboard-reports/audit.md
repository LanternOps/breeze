# `/audit`: Audit Trail

- Component: `components/audit/AuditLogViewer.tsx`. Type: List.
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Not looked at: the same list as the Activity tab of an organization, beyond its organization setting; what each role sees; `components/audit/AuditExport.tsx` and `components/audit/UserActivityReport.tsx`, which this page does not mount.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | n/a, a log line has no actions | code |
| 4 | One name per thing | Pass | code |
| 5 | Act on the set you see | n/a, log lines have no bulk action | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | n/a, starts no action on an object | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/audit/AuditLogViewer.tsx:152-154` and `:285-309`; Retry is there, no access is not told apart.
- SF2 (rule 10), with all organizations in view, a row or a card does not say whose it is. Here: the columns are `components/audit/AuditLogViewer.tsx:101-108`; the answer of the list has no organization (`apps/api/src/routes/auditLogs.ts:268-291`).
- SF3 (rule 12), filters, sorting, page or tab are lost on reload and are not in a shared link. Here: filters, sorting and page (`components/audit/AuditLogViewer.tsx:109-121`).
- SF4 (rule 2), names of organizations, sites, devices, users or reports are plain text. Here: user and resource (`components/audit/AuditLogViewer.tsx:433-434` and `:453`).
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/audit/AuditLogViewer.tsx:314-362`, and again for loading and error (`:268-275`, `:288-295`).

## Findings

### F1. The export stops at 10,000 lines and does not say so.
- Rule: 15. Mark: Partial.
- Evidence: `apps/api/src/routes/auditLogs.ts:956`; the page saves the file without a word about its size (`components/audit/AuditLogViewer.tsx:259`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: return the full count and say when lines are missing. Filed: . Fixed: .

### F2. The list does not show whether an action succeeded, failed or was denied.
- Rule: 15. Mark: Partial.
- Evidence: the answer for the list leaves the result out (`apps/api/src/routes/auditLogs.ts:268-291`), though the record has it (`:314`); the columns are `components/audit/AuditLogViewer.tsx:101-108`, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: send the result and show it as a chip. Filed: . Fixed: .

### F3. A filter by date only is not shown as a filter: no mark on the button, no count and no Clear.
- Rule: 6. Mark: Partial.
- Evidence: `components/audit/auditFilterParams.ts:89-98` leaves the dates out; the button and Clear read it (`components/audit/AuditLogViewer.tsx:324-352`), so a list of one day looks like the whole trail, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: count the date range as a filter. Filed: . Fixed: .

### F4. The filter panel says "Last 7 days" while the list has no date limit; applying any other filter then adds those 7 days.
- Rule: 6. Mark: Partial.
- Evidence: the panel starts at 7 days (`components/audit/AuditFilters.tsx:46`) while the page starts with no filter (`components/audit/AuditLogViewer.tsx:121`); Apply sends the range along (`components/audit/AuditFilters.tsx:111-122`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: start the panel at "any time". Filed: . Fixed: .

### F5. Sorting orders only the 25 lines on the page.
- Rule: 13. Mark: Partial.
- Evidence: `components/audit/AuditLogViewer.tsx:123` and `:176-186`; the request has no sort (`:130-145`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: sort on the server, or offer only the order by time. Filed: . Fixed: .

### F6. When the users cannot be read, the user filter says "No users found".
- Rule: 15. Mark: Partial.
- Evidence: `components/audit/AuditFilters.tsx:64-84` drops the failure; the text is at `:219-221`, verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: tell the failure and offer Retry. Filed: . Fixed: .

### F7. Every page and every filter change replaces the whole page with a spinner, filter button included.
- Rule: 15. Mark: Partial.
- Evidence: `components/audit/AuditLogViewer.tsx:265-283`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: keep the header and the old lines while the new ones load. Filed: . Fixed: .

### F8. With a filter that matches nothing the page says "No audit logs found.", as for an empty trail, and offers no way to clear it.
- Rule: 15. Mark: Partial.
- Evidence: `components/audit/AuditLogViewer.tsx:391-396`, verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `EmptyState` with a text for "no match" and Clear. Filed: . Fixed: .

### F9. The trail has numbered pages; a log uses "load more".
- Rule: 13. Mark: Partial.
- Evidence: `components/audit/AuditLogViewer.tsx:555-609`, verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: "Load more". Filed: . Fixed: .

### F10. The details window is written by hand.
- Rule: 14. Mark: Partial.
- Evidence: `components/audit/AuditLogDetail.tsx:52`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `Drawer`, so the list stays in view. Filed: . Fixed: .
