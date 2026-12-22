# Handoff: remote true states, second round (task B)

PR #15032, branch `fix/remote-true-states`. The branch of #15035 (task A) and `main` are merged in with merge commits.

## Verdict per point

| Point | Verdict |
|---|---|
| 1. Folder picker | Done. "Select folder" is off, with the reason, while the target is the folder of the chosen items, for copy and move. It is checked again on the path the device reports. The old test now uses another folder; new tests say that nothing is sent for the same one. |
| 2. Existing names | Done. The target folder is read first. Names that exist there are listed with "Replace", "Skip these" and "Cancel". A target that cannot be read, or that holds more than the device can list, says so and gets nothing. |
| 3. Registry, two keys | Done. An answer is compared with the open key before any value is shown, dialogs are locked while a write runs and close when another key opens. Delete sends the value it was shown and the API answers 409 when the device holds another one. |
| 4. `REG_MULTI_SZ` | Done. The agent reports `exact` for a list by comparing the raw bytes with what a write would store. Without that report the page does not offer editing and says why, and the API refuses the write. Blank entries, outer white space and line breaks are a 400. |
| 5. Save, names, reading again | Done. One write at a time; a name that exists, in any case, is refused in the page; the API takes `expected: null`; a 409 reads the key again; after a creation or a deletion of a key the parent is really read again. |
| 6. Unknown outcomes, cut lists | Done for registry writes, copy, move, delete, upload, new folder and the trash. A 5xx without a code of ours, or no answer, is "not known". The lists of keys and values carry `truncated` and the page says so. |
| 7. Tests not seen red | Done. The 64-bit page test fails with the fix taken out. Of the six integration cases for retract states four fail; the other two expect "confirmed", which was the answer before as well. |

## Checks

| Check | Result |
|---|---|
| API contract tests, before the last two small fixes and the last merge of `main` | 9464 passed, 3 skipped |
| API system tools, endpoint messages, sessions | 988 passed |
| Web `components/remote` with the mutation guard | 1086 passed |
| Web guards, locales, i18n | 2304 passed, 1 todo |
| Integration file for endpoint messages | 19 passed |
| Agent package tests, `gofmt`, `go vet` for Windows, `golangci-lint` for Linux and Windows | passed, 0 issues |
| `pnpm pre-pr` | 60 passed, 1 failed: the API typecheck was killed for lack of memory |
| API typecheck in parts | source half passes; the changed test files checked on their own pass |

New tests were seen red first. One independent review of the diff was made; two of its findings are fixed, the others are under "Decisions for the owner".

## Not verified

- The test half of the API typecheck as a whole. CI has to show it.
- The whole API and web suites: left to CI.
- Nothing was run on a real Windows device or in a browser.

## Steps for the run on a Windows machine

Use a test key such as `HKLM\SOFTWARE\BreezeTest`.

1. **List that is whole.** Create a `REG_MULTI_SZ` with `one`, `two`. With the new agent, edit it, add `three`, save, and compare in regedit.
2. **List with an empty entry.** Create one with the raw bytes of `a`, empty, `b`, empty (as in `PendingFileRenameOperations`; do not use the real value). The page must not offer editing and must give the reason. A `PUT` to the API must answer 409. The bytes must be as before.
3. **Old agent.** On a device that still has the agent in use today, every `REG_MULTI_SZ` is shown and not editable. Text, DWORD and QWORD can still be edited, and a new value can be created and deleted.
4. **Value changed by someone else.** Open a value for editing, change it in regedit, save: refused, nothing written, the new value shown. The same with Delete.
5. **New value with an existing name.** Create it in regedit after the page has loaded the key, then create it on the page in another case: refused.
6. **Two keys.** Save in key A and open key B at once with a slow connection. Only values of B may show.
7. **Large key.** A key with more than 256 values and one with more than 256 subkeys must say that the list is cut.
8. **Large value.** A value above 64 KB is shown as left out, cannot be edited, and can be deleted.
9. **Files.** Copy a file and a folder to a folder that has the same names, in another case too: the question comes, "Skip these" leaves them alone, "Replace" replaces. Do the same with Move, and note what the device does with a folder that is moved onto an existing one.
10. **Same file.** Copy a file onto itself through a hard link and through a junction to its own folder: refused, content as before.

## Decisions for the owner

- **Gap between check and write, files.** The page reads the target folder and then sends the copy. A file that appears in between is replaced without a question, and the agent leaves an entry it cannot read out of a listing. A check in the agent (`overwrite: false` on copy and move, refused when the destination exists) would close it.
- **Gap between check and write, registry.** The same: the API reads the value and then writes. A compare in the agent would close it.
- **Targets with more than 5,000 items** are refused, because not all names can be known. With `overwrite: false` in the agent they could be allowed.
- **Older agents and a new value.** They give the same text for "no such value" and for any other failed read of it. The API takes that text as "does not exist". The new agent tells the two apart.
- **A new `REG_MULTI_SZ`** can still be created on an older agent, since nothing is written over. It cannot be edited afterwards until the agent is updated.
- **Release notes.** The branch of #15035 moved its line to a separate pull request. The lines of this PR are still in it; move them too if they get in the way.
- **New folder without an answer** was told as "failed", which an existing test pinned. It now says that the outcome is not known, as for the other file actions, and that test is changed.

One private note for the orchestrator.
