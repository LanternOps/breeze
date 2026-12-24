# `/tickets/import`: Import tickets

- Component: `apps/web/src/components/ticketImport/TicketImportPage.tsx`. Type: None of the four: a workflow of eight steps with its own list of sources.
- Marked in code at `059e574d53`, 2026-12-22. In the app: not run.
- Not looked at: a real import: there is no source to connect to in code. The run steps, reports and windows were read, not run.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a, sources, runs and windows are listed only here | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | n/a, no device, asset, ticket or alert row | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | n/a, a workflow | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | n/a, a workflow, none of the four types | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

Paths below start at `apps/web/src/` unless they name another folder.

What the marks without a finding rest on:

- Type: the inventory said Editor. The page has no single form and no single Save, so it is marked as none of the four.
- Rule 8: dry run, bulk run and delta run are one component (`components/ticketImport/TicketImportPage.tsx:297-304`).
- Rule 10: the window step lists the organizations it covers (`components/ticketImport/WindowStep.tsx:210`, `:236`).
- Rule 14: disconnecting, deleting, cancelling, removing contacts and closing a window all use `ConfirmDialog` (`components/ticketImport/ConnectStep.tsx:376`, `RunStep.tsx:202`, `CreatedContactsPanel.tsx:165`, `MigrationWindows.tsx:79`).

## Findings

### F1. After an import nothing on the page opens the imported tickets
- Rule: 5. Mark: Partial.
- Evidence: the counts are plain numbers (`components/ticketImport/MigrationWindows.tsx:35`, `:42`), and the last step has no link (`components/ticketImport/CloseStep.tsx:39-58`). A search of `components/ticketImport` for `imported=1` finds nothing, although the queue has that filter (`components/tickets/ticketsPageHash.ts:73-74`). Verified in code.
- Cost: B. Size: M.
- Fix: link the counts to the queue. `#imported=1` alone opens the Open tab (`components/tickets/TicketsPage.tsx:134`), which hides closed tickets, and the hash has no organization (`components/tickets/ticketsPageHash.ts:98-110`), so the queue needs both in its link first. Filed: . Fixed: .

### F2. When Breeze's ticket categories fail to load, the mapping step shows an empty choice and no message
- Rule: 15. Mark: Partial.
- Evidence: `components/ticketImport/MappingsStep.tsx:152-154` turns the failure into an empty list; the selects at `:273-277` then offer only "no category". Verified in code.
- Cost: A. Size: S.
- Fix: a message with Retry above the group mapping. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: the group mapping says that the categories could not be loaded, with Retry, and Save waits for them.

### F3. When the list of source systems fails to load, Connect can never be pressed and nothing says why
- Rule: 15. Mark: Partial.
- Evidence: `components/ticketImport/TicketImportPage.tsx:149` turns the failure into an empty list; the select is then empty (`components/ticketImport/ConnectStep.tsx:161-163`), and the button needs a choice from it (`:101`). Verified in code.
- Cost: A. Size: S.
- Fix: `ErrorState` with Retry in place of the form. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: the step says in place of the choice that the help desks could not be loaded, with Retry; what was typed stays.

### F4. A source organization without an exact name match is chosen in a plain select with every organization in it
- Rule: 6. Mark: Partial.
- Evidence: `components/ticketImport/MappingsStep.tsx:230-239`, options at `:213-217`; no search, and one select per source organization. Exact name matches are filled in the first time (`:66-67`). Verified in code.
- Cost: B. Size: S.
- Fix: the searchable `OrgCombobox` (`components/billing/shared/OrgCombobox.tsx`). Filed: . Fixed: .

### F5. A reload on Mappings asks to run the preflight again and drops unsaved choices
- Rule: 12. Mark: Partial.
- Evidence: the step and source are in the hash (`components/ticketImport/ticketImportHash.ts:37-41`), but the preflight result lives in memory (`components/ticketImport/TicketImportPage.tsx:78`), and without it the step shows only a button (`components/ticketImport/MappingsStep.tsx:173-183`). Verified in code.
- Cost: B. Size: M.
- Fix: keep the last preflight on the server with the source; until then an unsaved-changes question on the mapping form. Filed: . Fixed: .

### F6. Five failures have no Retry, and a failed refresh of the runs is silent
- Rule: 15. Mark: Partial.
- Evidence: sources (`components/ticketImport/TicketImportPage.tsx:227`), windows (`components/ticketImport/MigrationWindows.tsx:110`), issues (`components/ticketImport/RunReport.tsx:194`), created contacts (`components/ticketImport/CreatedContactsPanel.tsx:128`), existing service principals (`components/ticketImport/ConnectStep.tsx:228`); runs (`components/ticketImport/TicketImportPage.tsx:140-142`). Loading one source does offer it (`:274-282`). Verified in code.
- Cost: B. Size: S.
- Fix: `ErrorState` with Retry. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: sources, runs, windows, issues, created contacts and service principals each say what failed, with Retry.

### F7. Connect is grey without saying which field is missing
- Rule: 9. Mark: Partial.
- Evidence: `components/ticketImport/ConnectStep.tsx:101-102`, `:233`. The run steps do explain themselves (`components/ticketImport/RunStep.tsx:156-164`). Verified in code.
- Cost: C. Size: S.
- Fix: a title naming the missing field. Filed: . Fixed: .

### F8. Organizations in the window tables and reports are plain text
- Rule: 2. Mark: Partial.
- Evidence: `components/ticketImport/MigrationWindows.tsx:34`, `components/ticketImport/CreatedContactsPanel.tsx:148`, `components/ticketImport/RunReport.tsx:118`. Verified in code.
- Cost: C. Size: S.
- Fix: `EntityLink`. Filed: . Fixed: .

### F9. Numbers and sizes have their own formatters
- Rule: 4. Mark: Partial.
- Evidence: `components/ticketImport/importUi.tsx:67-80`; the shared ones are in `lib/i18n/format.ts:18`. Verified in code.
- Cost: C. Size: S.
- Fix: `formatNumber` for the counts; sizes need a shared formatter. Filed: . Fixed: .

### F10. The palette does not find the page by "import"
- Rule: 11. Mark: Partial.
- Evidence: the page is reached from a button on the queue (`components/tickets/TicketsPage.tsx:941-949`); the palette's words for Tickets do not include it (`lib/paletteIndex.ts:71`), and a search of `components/layout` and `lib` for `tickets/import` finds no entry. Verified in code.
- Cost: C. Size: S.
- Fix: a palette entry, shown to those who see the button. Filed: . Fixed: .
