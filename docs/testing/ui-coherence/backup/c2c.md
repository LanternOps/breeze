# `/c2c`: Cloud Backup

- Component: `components/c2c/C2CDashboard.tsx`. Type: List.
- Marked in code at `613231353701d6a004dae27bce65611850a3dca5`, 2026-12-22. In the app: not run.
- Not looked at: the page in use: it is behind a feature switch and answers 404 when that is off (`pages/c2c/index.astro`), so all of this is from code; what each role sees; the consent flow at the provider.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a: the only action on many rows, restore, is switched off (F3) | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF5 (rule 13), SF6 (rule 9), SF7 (rule 12), SF8 (rule 14).

## Tabs

| Tab | Where it differs |
|---|---|
| Connections (opens first) | The only tab with a way to add something. F2, F5, F8, F10. |
| Configs | Read only. F2, F5, F11. |
| Jobs | F2, F6, F9, F12. |
| Items | The only tab with search and filters. F1 to F4, F6, F7, F11 to F13. |

## Findings

### F1. Typing in the item search takes the box away: each key press replaces the whole page with a spinner.
- Rule: 15. Mark: Fail.
- Evidence: `components/c2c/C2CDashboard.tsx:194-214` reads again on every change and sets the page's loading flag, `:235-244` returns only the spinner, the input is at `:434-440`, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: Keep the page, wait for a pause in typing, and show loading in the table. Filed: . Fixed: .

### F2. When a read fails, a banner is followed by "no connections", "no jobs" or "no items", and the banner stays after a later read worked.
- Rule: 15. Mark: Fail.
- Evidence: Reads at `components/c2c/C2CDashboard.tsx:161-208`, banner `:286-290`, empty texts `:317-322`, `:364-369`, `:406-411` and `:490-495`, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: The error state with Retry in the tab that failed, cleared by the next good read. Filed: . Fixed: .

### F3. "Restore Selected" is offered though no item can be selected, and in the dialog the restore can never be started while a green badge says "Restore set ready".
- Rule: 9. Mark: Fail.
- Evidence: `components/c2c/C2CDashboard.tsx:468-474`; `components/c2c/C2CRestoreDialog.tsx:142` turns it off for good, the note is at `:452`, the badge at `:286-291`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Until restore works, hide the button, or call it Browse items and drop the badge. Filed: . Fixed: .

### F4. The type filter for calendar and chat cannot be right in both places: the page asks for `calendar` and `chat`, the restore dialog for `calendar_event` and `chat_message`.
- Rule: 6. Mark: Partial.
- Evidence: `components/c2c/C2CDashboard.tsx:450` and `:452`, `components/c2c/C2CRestoreDialog.tsx:239` and `:241`; the API compares the exact word (`apps/api/src/routes/c2c/items.ts:41`). Which one is stored was not found: apart from tests, no code in `apps/api/src` writes these rows, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: One shared list of item types for the page, the dialog and the API. Filed: . Fixed: .

### F5. A connection cannot be tested or removed, and a backup configuration cannot be made, changed or removed.
- Rule: 3. Mark: Partial.
- Evidence: The Configs tab is a table without a button (`components/c2c/C2CDashboard.tsx:362-390`), a connection has only a disabled Sync (`:334-341`). The API has the actions (`apps/api/src/routes/c2c/configs.ts:52`, `:81` and `:114`, `apps/api/src/routes/c2c/connections.ts:117` and `:150`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: Test and Remove on a connection; New, Edit and Delete on a configuration. Filed: . Fixed: .

### F6. The lists stop at 100 jobs and 50 items without saying so, and the restore dialog counts the 50 or 100 it has loaded as if they were all.
- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/c2c/jobs.ts:38`, `apps/api/src/routes/c2c/items.ts:35`; the total that the API sends (`:62`) is not read. The dialog starts with the page's items (`components/c2c/C2CRestoreDialog.tsx:79`), asks for 100 on its own reads (`:96`), and counts at `:283`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: Show "50 of N" and page through the rest. Filed: . Fixed: .

### F7. The user filter finds only a whole, exact address and does not say so.
- Rule: 6. Mark: Partial.
- Evidence: `apps/api/src/routes/c2c/items.ts:40`; the box says "Filter by user email" (`components/c2c/C2CDashboard.tsx:454-460`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Match a part of the address, as the name search does. Filed: . Fixed: .

### F8. Sync is always grey, and the reason is only in a tooltip on an icon without a visible label.
- Rule: 9. Mark: Fail.
- Evidence: `components/c2c/C2CDashboard.tsx:334-341`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Hide it until sync works; the notice at the top of the page already says so. Filed: . Fixed: .

### F9. A job is named by 8 characters of its id: not which connection or configuration it was for, and a failed one does not say why.
- Rule: 2. Mark: Partial.
- Evidence: `components/c2c/C2CDashboard.tsx:413-422`; `errorLog` is read (`:59`) and never drawn, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: The configuration's name, and the reason on a failed job. Filed: . Fixed: .

### F10. A failed check for the platform app is shown as if manual setup were the only way.
- Rule: 9. Mark: Fail.
- Evidence: `components/c2c/C2CConnectionWizard.tsx:58-68`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Say that the check failed and offer Retry. Filed: . Fixed: .

### F11. Types, scopes and permissions are shown as the codes of the server.
- Rule: 4. Mark: Partial.
- Evidence: `components/c2c/C2CDashboard.tsx:501` and `:374`; `components/c2c/C2CConnectionWizard.tsx:412` and `:444`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: The translated names, which the filter already has. Filed: . Fixed: .

### F12. A size that is not known is drawn as 0 B.
- Rule: 4. Mark: Partial.
- Evidence: `components/c2c/C2CDashboard.tsx:111-117`, `components/c2c/C2CRestoreDialog.tsx:44-50`, verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `MissingValue`, and the shared size format. Filed: . Fixed: .

### F13. When Reset in the restore dialog fails, it says that no item matched, or keeps the old items, and never shows an error.
- Rule: 15. Mark: Fail.
- Evidence: `components/c2c/C2CRestoreDialog.tsx:265-268` does not look at whether the answer was an error; the text is at `:314-319`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Use the same read as the search. Filed: . Fixed: .
