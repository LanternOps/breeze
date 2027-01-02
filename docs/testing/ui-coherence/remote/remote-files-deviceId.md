# `/remote/files/[deviceId]`: File manager of a device

- Component: `components/remote/RemoteFilesPage.tsx`. Type: none of the four.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: a real transfer and a real device; the agent's file code beyond the listing and the trash. The same file manager is the File Browser tab of [`/remote/tools`](remote-tools.md).

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | n/a: files on a device, not a Breeze list | code |
| 7 | A view before a page | n/a: no list of Breeze objects | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | n/a: opened from a device or the launcher | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | n/a: a tool page | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF2 (rule 15), SF4 (rule 4), SF5 (rule 4), SF6 (rule 10), SF7 (rule 4).

## Findings

### F1. Copy and Move fail for every file on a Windows device.
- Rule: 9. Mark: Fail.
- Evidence: the name is taken with `split('/').pop()` first, which returns the whole `C:\…` path (`components/remote/FileManager.tsx:671-674`, `:693-696`); `joinRemotePath` refuses a name with a backslash (`components/remote/filePathUtils.ts:105-108`); the agent sends native paths (`agent/internal/remote/tools/fileops.go:819`). Verified in code.
- Cost: A. Size: S.
- Fix: take the last part with a helper that knows both separators. Filed: . Fixed: .
- Belongs to: this area.

### F2. A copy, move or delete that failed looks as if nothing happened.
- Rule: 9. Mark: Fail.
- Evidence: the result goes only to the Activity list (`components/remote/FileManager.tsx:676-684`, `:698-706`, `:716-724`), which is closed at the start (`:214`); its button shows only a count (`:1021`). Verified in code.
- Cost: A. Size: S.
- Fix: a toast through `runAction` for failure and for partly done. Filed: . Fixed: .
- Belongs to: this area.

### F3. A restore from the trash that failed is written in the Activity list as a success.
- Rule: 9. Mark: Fail.
- Evidence: `onRestore()` runs before the result is looked at (`components/remote/TrashView.tsx:117-125`) and writes `restore … success` (`components/remote/FileManager.tsx:1083`); the trash view itself does show the failure (`components/remote/TrashView.tsx:121-125`). Verified in code.
- Cost: B. Size: S.
- Fix: pass the result on and record it. Filed: . Fixed: .
- Belongs to: this area.

### F4. A folder is cut at 1,000 entries and the trash at 500, and the page does not say so.
- Rule: 15. Mark: Fail.
- Evidence: the API asks without a limit (`apps/api/src/routes/systemTools/fileBrowser.ts:55-57`), the agent stops at 1,000 (`agent/internal/remote/tools/fileops.go:34`, `:776`) and reports `truncated` (`:858`), and the API answers without it (`apps/api/src/routes/systemTools/fileBrowser.ts:72`). The trash does the same (`agent/internal/remote/tools/fileops.go:36`, `:1678-1680`, `apps/api/src/routes/systemTools/fileBrowser.ts:650`). Verified in code.
- Cost: A. Size: M.
- Fix: pass `truncated` on and say how many are shown, with a way to the rest. Filed: . Fixed: .
- Belongs to: this area.

### F5. Items that could not be deleted from the trash are not reported.
- Rule: 9. Mark: Fail.
- Evidence: the agent answers with success and a list of errors (`agent/internal/remote/tools/fileops.go:1858-1862`); the API passes on only the count (`apps/api/src/routes/systemTools/fileBrowser.ts:787`) and the page ignores it (`components/remote/TrashView.tsx:150-157`). Verified in code.
- Cost: B. Size: S.
- Fix: pass the errors on and show them. Filed: . Fixed: .
- Belongs to: this area.

### F6. The open folder, the sort order and the trash view are lost on reload and cannot be shared.
- Rule: 12. Mark: Partial.
- Evidence: plain state: `components/remote/FileManager.tsx:194`, `:206-207`, `:213`. Verified in code.
- Cost: B. Size: M.
- Fix: keep them in the hash. Filed: . Fixed: .
- Belongs to: this area.

### F7. The boxes that select files cannot be reached with the keyboard.
- Rule: 5. Mark: Partial.
- Evidence: a `div` with a click handler (`components/remote/FileManager.tsx:1108-1125`). Verified in code.
- Cost: C. Size: S.
- Fix: real checkboxes. Filed: . Fixed: .
- Belongs to: this area.
