# `/remote/tools`: Remote tools

- Component: `components/remote/RemoteToolsPage.tsx`. Type: none of the four.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the Connect button's own states (`components/remote/ConnectDesktopButton.tsx`), the banner of active sessions, a real device. `/remote/terminal/[deviceId]` is the same component opened on the Terminal tab.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | n/a: things on a device, not a Breeze list | code |
| 7 | A view before a page | n/a: no list of Breeze objects | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | n/a: opened from a device or the launcher | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | n/a: a tool page | code |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF3 (rule 14), SF4 (rule 4), SF5 (rule 4), SF6 (rule 10), SF7 (rule 4), SF9 (rule 2).

## Tabs

| Tab | Where it differs |
|---|---|
| Processes | at most 500, and always "Running" in the list (F8, F9); hand-made end-process dialog (SF3); own date format (SF5) |
| Services | no dependent services are ever sent (F2); at most 500 (F9); a failed or unknown state is shown as Stopped (F8); the wait for a restart (F12); state and start type are English in every language (F15); three hand-made dialogs (SF3) |
| Registry | large numbers (F6); renaming makes a second value (F10); the folder looks empty after a new or deleted key (F13); hand-made dialogs (SF3). A failed read has Retry, but the table below it also says there are no values (`components/remote/RegistryEditor.tsx:1027-1042`, `:1087-1092`) |
| Event Log | 50 events (F4), one level (F5), verbose shown as Information (F8); the text "Details Title" (SF4); hand-made side panel (SF3); own date format (SF5); each letter typed in the search asks the device again (`components/remote/EventViewer.tsx:268-293`) |
| Scheduled Tasks | invented conditions and settings (F1), 50 tasks (F3), the panel stays on the previous task (F7); some English texts (F15); own date format (SF5) |
| Terminal | copy (F14). A lost connection is shown clearly, with Retry |
| File Browser | the same file manager as [`/remote/files/[deviceId]`](remote-files-deviceId.md); its findings hold here too |

## Findings

### F1. Scheduled Tasks shows conditions and settings that are not the task's own.
- Rule: 15. Mark: Fail.
- Evidence: the values are written in the page for every task: power, network, time limit 72 hours, three restarts (`components/remote/RemoteToolsPage.tsx:363-383`), and drawn as facts (`components/remote/ScheduledTasks.tsx:594-612`, `:619-658`). Verified in code.
- Cost: A. Size: S.
- Fix: remove both inner tabs until the agent sends the values. Filed: . Fixed: .
- Belongs to: this area.

### F2. Services says "Dependent services: None" for every service.
- Rule: 15. Mark: Fail.
- Evidence: `components/remote/ServicesManager.tsx:619-640` reads a field that is never set (`components/remote/RemoteToolsPage.tsx:228-237`); `grep -rn dependentServices apps/api/src/routes/systemTools agent/internal/remote/tools` finds nothing. Verified in code.
- Cost: A. Size: S.
- Fix: remove the block until the agent sends the list. Filed: . Fixed: .
- Belongs to: this area.

### F3. Scheduled Tasks shows the first 50 tasks and counts them as all.
- Rule: 15. Mark: Fail.
- Evidence: asked without a limit (`components/remote/RemoteToolsPage.tsx:860`), so 50 (`apps/api/src/utils/pagination.ts:3`, `apps/api/src/routes/systemTools/scheduledTasks.ts:159`); the footer and the folder tree are made from those (`components/remote/ScheduledTasks.tsx:226-234`, `:1109`). Verified in code.
- Cost: A. Size: S.
- Fix: page through all tasks, or show the total the device sends. Filed: . Fixed: .
- Belongs to: this area.

### F4. Event Log searches only the newest 50 events, and does not say so.
- Rule: 15. Mark: Fail.
- Evidence: asked without a limit (`components/remote/RemoteToolsPage.tsx:828-844`); the API sends the device no text and no dates (`apps/api/src/routes/systemTools/eventLogs.ts:202-211`); search, source and dates look only in what was loaded (`components/remote/EventViewer.tsx:364-416`), and the count beside the title counts those (`:484`). Verified in code.
- Cost: A. Size: M.
- Fix: the dates in the request, paging, and a line that says how far back the list goes. Filed: . Fixed: .
- Belongs to: this area.

### F5. With two levels chosen, Event Log asks the device for the first only.
- Rule: 15. Mark: Fail.
- Evidence: `components/remote/RemoteToolsPage.tsx:830`; the page allows several (`components/remote/EventViewer.tsx:352-361`). Verified in code.
- Cost: A. Size: S.
- Fix: ask once per level, or allow one. Filed: . Fixed: .
- Belongs to: this area.

### F6. Registry can show a large 64-bit number wrongly, and saving it writes the wrong number.
- Rule: 15. Mark: Fail.
- Evidence: the agent sends the digits as text (`agent/internal/remote/tools/registry_windows.go:386-390`); the API makes a JavaScript number of them (`apps/api/src/routes/systemTools/registry.ts:24-31`, `:66-71`), exact only up to 2^53; the editor saves that number (`components/remote/RegistryEditor.tsx:266-268`, `:298-300`). Read from the code, not tried. Verified in code.
- Cost: A. Size: S.
- Fix: keep 64-bit values as text. Filed: . Fixed: .
- Belongs to: this area.

### F7. When a task cannot be read, the panel and its buttons stay on the task opened before.
- Rule: 9. Mark: Fail.
- Evidence: the new row is marked first (`components/remote/ScheduledTasks.tsx:799`), a failure goes only to the console (`:816-817`), and Run, Enable and Disable act on the task still in the panel (`:1091-1101`). When only the history cannot be read, the new task shows the history of the one before (`:804-817`). Verified in code.
- Cost: A. Size: S.
- Fix: clear the panel at once and show the error there. Filed: . Fixed: .
- Belongs to: this area.

### F8. A value the page does not know is shown as a known one.
- Rule: 15. Mark: Fail.
- Evidence: service state becomes Stopped and start type Manual (`components/remote/RemoteToolsPage.tsx:206-207`, `:223-224`; the API does the same for the state, `apps/api/src/routes/systemTools/services.ts:39-40`), so a Linux service that failed (`agent/internal/remote/tools/services_systemd_parse.go:66-67`) reads Stopped; a verbose event becomes Information (`components/remote/RemoteToolsPage.tsx:249-250`), a process Running (`:175-176`). The agent sends "running" for every process in the list (`agent/internal/remote/tools/processes.go:297-309`). Verified in code.
- Cost: A. Size: S.
- Fix: an "Unknown" value; no status column for processes until it is read. Filed: . Fixed: .
- Belongs to: S1.

### F9. Processes and Services stop at 500, and the tiles count only those.
- Rule: 5. Mark: Partial.
- Evidence: `components/remote/RemoteToolsPage.tsx:620`, `:680`; the process tiles add up what was loaded, and total CPU never goes above 100 (`components/remote/ProcessManager.tsx:163-171`). Verified in code.
- Cost: B. Size: S.
- Fix: show the total the device sends, and say when the list is cut. Filed: . Fixed: .
- Belongs to: this area.

### F10. Changing the name of a registry value makes a second value and keeps the old one.
- Rule: 9. Mark: Fail.
- Evidence: the name can be edited (`components/remote/RegistryEditor.tsx:347-354`) and saving writes only the new name (`:820-827`). Verified in code.
- Cost: B. Size: S.
- Fix: lock the name when editing, or rename for real. Filed: . Fixed: .
- Belongs to: this area.

### F11. When the device cannot be read, nothing on the page says so.
- Rule: 15. Mark: Fail.
- Evidence: only the console and the error report get it (`components/remote/RemoteToolsPage.tsx:523-534`, `:548-551`); on the terminal address the name is then a placeholder and the system stays Windows (`pages/remote/terminal/[deviceId].astro:23-24`). Verified in code.
- Cost: A. Size: S.
- Fix: an error state with Retry in the header. Filed: . Fixed: .
- Belongs to: S1.

### F12. When an agent restart takes too long, the notice disappears and nothing says that the wait was given up.
- Rule: 9. Mark: Fail.
- Evidence: only the console gets it (`components/remote/RemoteToolsPage.tsx:790-796`); the services are read again, so a device that is still away shows a read error. Verified in code.
- Cost: B. Size: S.
- Fix: say that the agent has not come back. Filed: . Fixed: .
- Belongs to: this area.

### F13. After a registry key is created or deleted, the folder shows no keys at all until it is closed and opened again.
- Rule: 9. Mark: Fail.
- Evidence: the stored list is dropped and not read again (`components/remote/RegistryEditor.tsx:860-868`, `:886-891`), and the tree draws only the stored list (`:164`). Verified in code.
- Cost: B. Size: S.
- Fix: read the folder again after creating or deleting. Filed: . Fixed: .
- Belongs to: this area.

### F14. Copy in the terminal says nothing, whether or not it copied.
- Rule: 9. Mark: Fail.
- Evidence: it copies the browser's own selection and is silent without one (`components/remote/RemoteTerminal.tsx:824-831`). Verified in code.
- Cost: B. Size: S.
- Fix: use the terminal's selection and confirm with a toast. Filed: . Fixed: .
- Belongs to: this area.

### F15. Some texts are English in every language.
- Rule: 4. Mark: Partial.
- Evidence: service states (`components/remote/ServicesManager.tsx:475`, `:485`), "Next:" and "Repeats every" (`components/remote/ScheduledTasks.tsx:523`, `:529`). Verified in code.
- Cost: C. Size: S.
- Fix: translate them. Filed: . Fixed: .
- Belongs to: this area.

### F16. Only the open tab is kept in the address; the search, the filters and the open folder in a tab are lost on reload.
- Rule: 12. Mark: Partial.
- Evidence: the tab is in the hash (`components/remote/RemoteToolsPage.tsx:423`); the rest is plain state (`components/remote/EventViewer.tsx:252-256`, `components/remote/FileManager.tsx:194`). Verified in code.
- Cost: B. Size: M.
- Fix: keep them in the hash beside the tab. Filed: . Fixed: .
- Belongs to: this area.
