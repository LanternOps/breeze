# `/integrations/psa`: PSA connections

- Component: `components/psa/PsaConnectionsPage.tsx`, `components/psa/PsaConnectionList.tsx`, `components/psa/PsaConnectionForm.tsx`, `components/psa/PsaTicketList.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a real PSA, the adapters other than ConnectWise (only searched for the default queue), the last part of the import preview, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Pass | code |
| 6 | One filter language | n/a (one search field per list and a status filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). On its own route; inside `/integrations` it has the panel header. `components/psa/PsaConnectionsPage.tsx:397-405`.
- 4, dates in the browser's format (rule 4). `components/psa/PsaTicketList.tsx:59-63`.
- 8, no access shown as a failed load (rule 15). The alert-ticketing card disappears without a word instead. `components/psa/PsaConnectionsPage.tsx:360-373`; `components/psa/PsaAlertTicketingCard.tsx:127-133`.
- 9, state that is not in the address (rule 12). `components/psa/PsaConnectionList.tsx:150-151`; `components/psa/PsaTicketList.tsx:56-57`.
- 11, names that are plain text (rule 2). The organization that owns a connection is not named either, though the API sends it. `components/psa/PsaConnectionList.tsx:204-215`.
- 12, no sorting, no pages (rule 13). `components/psa/PsaConnectionList.tsx:204-233`; `components/psa/PsaTicketList.tsx:130-155`.
- 13, buttons the server refuses (rule 9). Add, Edit, Pause, Delete and Import. `components/psa/PsaConnectionsPage.tsx:375-421`; `apps/api/src/routes/psa.ts:547,718,867,1071`.
- 14, not found by common words (rule 11). "psa" opens Tickets. The page also has a second home, as a tab of `/integrations`. `lib/paletteIndex.ts:71`; `lib/orgReadiness.ts:445`.

## Findings

### F1. "Default project or queue" is explained as "Used when creating tickets from Breeze alerts", but nothing reads it.

- Rule: 9. Mark: Fail.
- Evidence: `components/psa/PsaConnectionForm.tsx:354-367`; `components/psa/PsaConnectionsPage.tsx:102-104`; `apps/api/src/services/psaAlertTicketing/config.ts:128-142`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: remove the field; the board is chosen in the alert-ticketing card. Filed: . Fixed: .

### F2. "Pause" stops nothing: alert tickets, tests and the import of companies keep working on a paused connection.

- Rule: 9. Mark: Fail.
- Evidence: `components/psa/PsaConnectionList.tsx:305-317`; `apps/api/src/routes/psa.ts:1100-1107,294-300`; `apps/api/src/services/psaAlertTicketing/config.ts:128-142`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: make Pause real, or remove it. Filed: . Fixed: .

### F3. When the details of a connection cannot be read, Edit opens an empty Jira form without a message, and what is typed there is saved into the stored connection.

- Rule: 15. Mark: Fail.
- Evidence: `components/psa/PsaConnectionsPage.tsx:177-206,462-493`; `apps/api/src/routes/psa.ts:755-762`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: do not open the form; a message with Retry. Filed: . Fixed: .

### F4. When the tickets cannot be read, the page says there are no alert tickets (shared fault 7).

- Rule: 15. Mark: Fail.
- Evidence: `components/psa/PsaConnectionsPage.tsx:165-175`; `components/psa/PsaTicketList.tsx:142-163`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: an error with Retry. Filed: . Fixed: .

### F5. The connection test says success and hides the server's warning that alert ticketing could not be resumed; the banner for a paused connection asks for this very test.

- Rule: 9. Mark: Fail.
- Evidence: `components/psa/PsaConnectionsPage.tsx:38-42,547-568`; `apps/api/src/routes/psa.ts:1028-1050`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: show the warning. Filed: . Fixed: .

### F6. "Test connection" in the Add window does nothing when clicked.

- Rule: 9. Mark: Fail.
- Evidence: `components/psa/PsaConnectionsPage.tsx:461`; `components/psa/PsaConnectionForm.tsx:440-455`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: hide it until the connection is saved. Filed: . Fixed: .

### F7. The provider can be changed while editing, but the change is dropped without a word.

- Rule: 9. Mark: Fail.
- Evidence: `components/psa/PsaConnectionForm.tsx:315-330`; `components/psa/PsaConnectionsPage.tsx:292-296`; `apps/api/src/routes/psa.ts:97-110`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: read-only while editing. Filed: . Fixed: .

### F8. Clearing a field such as the user name while editing does not clear it.

- Rule: 9. Mark: Fail.
- Evidence: `components/psa/PsaConnectionsPage.tsx:88-108`; `apps/api/src/routes/psa.ts:755-762`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: send the cleared field as empty. Filed: . Fixed: .

### F9. The alert tickets list holds the newest 25 but says "x of 25 tickets", and the search looks only at those.

- Rule: 13. Mark: Partial.
- Evidence: `components/psa/PsaConnectionsPage.tsx:165-168`; `components/psa/PsaTicketList.tsx:78-105`; `apps/api/src/routes/psa.ts:1186-1215`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: search and pages on the server, with the real total. Filed: . Fixed: .

### F10. A ticket that was never created is still listed as "Ticket" with a number made from Breeze's own row ID.

- Rule: 4. Mark: Partial.
- Evidence: `apps/api/src/routes/psa.ts:400-406`; `components/psa/PsaTicketList.tsx:185-189`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "Not created" and the reason. Filed: . Fixed: .

### F11. The ticket activity counts states such as "Rejected" or "Ambiguous company link", then lists only three states and can say none need attention.

- Rule: 15. Mark: Fail.
- Evidence: `components/psa/PsaAlertTicketingActivity.tsx:34-42,95-108`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: list every state it counts. Filed: . Fixed: .

### F12. Adding, editing, pausing and deleting a connection give no message when they work.

- Rule: 9. Mark: Fail.
- Evidence: `components/psa/PsaConnectionsPage.tsx:210-216,306-309,329-334`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `successMessage` in `runAction`. Filed: . Fixed: .

### F13. Testing from the edit window closes it and loses unsaved changes to the name or the queue.

- Rule: 14. Mark: Partial.
- Evidence: `components/psa/PsaConnectionsPage.tsx:256-275,532`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: show the result in the form. Filed: . Fixed: .
