# Handoff: remote true states, third round (task B)

PR #15032, branch `fix/remote-true-states`. The branch of #15045 (task A) is merged in with a merge commit; `main` was merged last, after the checks; the locale tests, one page suite and the API source typecheck were run again on it.

## Verdict per point

| Point | Verdict |
|---|---|
| 1. Names that are one file | Done. On Windows and macOS names are compared as NFC, lower, upper, NFC. Dots and spaces at the end of a Windows name are left out of the comparison, because Windows drops them. |
| 2. Upload | Done. The open folder is read on the device, names that exist are asked about (Replace, Skip these, Cancel), and a folder that cannot be read gets nothing. Two files of one request with one name, and a name that an earlier upload is still writing, are asked about too. |
| 3. Device not reachable | Done. A change with `provenance: 'server_outcome'` is `unverified`, whatever the reason; the page says that it is not known, may still happen, and to check first. Other provenances answer as before. `commandQueue.ts` is not changed. |
| 4. Folder into itself | Done in the page, the API and the agent. The agent compares the folders themselves, so another case, a link or a short name does not get past it. |
| 5. Tasks, processes, services | Done, with the list read again. There is no "stop a task" in the page or the API, so nothing was changed for it. |
| 6. Folder picker | Done. Late answers are dropped, a folder that could not be read cannot be chosen, and Retry asks for that folder. |
| 7. Exceptions, purge | Done. `trashIds: []`, no field, or both fields are a 400; the page sends `purgeAll: true` to empty the trash. |
| 8. Backslash in a Linux name | Done. It is sent as it is. |
| 9. Existing key, links | Done. The API answers `existed: true` with status 200 and the page says that nothing was changed. `skippedLinks` is counted per item and told in a message and in the Activity list. |
| 10. `exact` for text and numbers | Done. The page offers no editing and a write with `expected` is a 409 (`registry_value_not_exact`). Agents without the report behave as before. |
| 11. Two guards | Done. Each new test fails when its guard is taken out. |
| 12. Release notes | Done. The file is as on `main`; the lines are below. |

One independent review of this round's diff was made. Its five findings are fixed: names Windows shortens and uploads on their way (point 2), files chosen while a folder is read, a lost answer in the process, service, task and registry routes, and an answer of the device that the server could not record.

## Checks

| Check | Result |
|---|---|
| API contract tests (two shards) | 9464 passed, 3 skipped |
| API system tools, endpoint messages, sessions | 1071 passed |
| Web `components/remote`, `endpointMessages`, `extensions` | 942 passed |
| Web `lib/__tests__`, `locales`, `lib/i18n` | 1799 passed, 1 todo |
| Shared `deviceFileName` | 8 passed |
| Integration `endpointMessagesFlow` on Postgres, in the second round; its code has not changed since | 19 passed |
| Agent: tests for files, trash and registry with `-race`; `internal/wire`; `gofmt`; `GOOS=windows go vet ./internal/remote/tools`; `golangci-lint` for Linux and Windows on the changes | passed, 0 issues |
| Agent: whole `internal/remote/tools` package | fails only in the restart tests named below |
| `pnpm pre-pr` | 61 passed, 1 failed: the API typecheck, which ran out of memory |
| API typecheck in parts | source half passes; the changed test files checked on their own pass |

New tests were seen red first; the two of point 11 were seen red with the guard taken out.

## Not verified

- The test half of the API typecheck as a whole. CI has to show it.
- The whole API and web suites: left to CI.
- The restart guard tests of the agent (`TestAgentRestartRefusedDuringSection`, `TestRebootAndShutdownAreRefusedDuringASection` and two `TestForceReboot…`) fail where the checks ran, in a set that varies between runs. On `main` without this branch three of the four failed too. The cause was not looked for.
- Nothing was run on a real Windows device or in a browser. The Windows registry code is compiled and vetted only.

## Steps for the run on a Windows machine

The ten steps of the second round still apply. In addition:

1. **Text with odd bytes.** In a test key, create a `REG_SZ` without a terminator and one with a NUL inside (raw bytes), and a `REG_DWORD` of 8 bytes. None may be offered for editing, and the bytes stay as they are.
2. **Key that exists.** Create a key in regedit, then the same one on the page, in another case: "already exists", its values unchanged.
3. **Folder into itself.** Copy and move a folder into its own subfolder, typed in another case and through a junction: refused, nothing created.
4. **Upload.** Upload a file whose name exists in another case: the question comes. Upload `report.txt.` from a computer that allows such a name, where `report.txt` exists: the question comes.
5. **Links.** Copy a folder with two symbolic links: the message says 2.
6. **Device that drops.** Cut the connection, delete a file, connect again: the page says "not known", and the file may be gone after the next heartbeat.

## Release note

- **Registry editor: large 64-bit numbers are no longer changed** (#14922). Until now a `REG_QWORD` above 9,007,199,254,740,992 (2^53) was shown rounded in Remote Tools, and saving it wrote the rounded number to the device. It is now shown and written digit for digit. If someone edited such a value in Remote Tools before this release, compare it with a known good device. Data that does not fit its type is refused, a value that was not read exactly cannot be edited, and an edit is refused when the value on the device changed in the meantime. API: `PUT .../registry/value` refuses a JSON number above 2^53 for a `REG_QWORD` (send the digits as text) and takes an optional `expected`; reads carry `exact` and `dataText`. With the agent of this release this also covers text and numbers whose stored bytes say more than their type can hold (no terminator, a NUL inside, extra bytes): they are shown but not edited, and a write with `expected` over one is answered with 409.
- **Remote Tools show what the device answered** (#14922). Event Log filters go to the device and cover the whole log, with a button for older events (needs agent v0.104.0 or later); scheduled tasks, services and processes no longer show details the device does not send; Copy and Move of files work on Windows, a refused file action gives the device's reason, and a folder copy says how many links it left out. With the agent of this release a scheduled task whose last result was 0 shows it; earlier agents show "Not reported".
- **Registry editor: lists and changes made by someone else** (#14922). A `REG_MULTI_SZ` can hold empty entries that mean something, as in `PendingFileRenameOperations`, and the agent dropped them when it read or wrote the list. Such a value can now be edited only when the agent says that it read every entry, which needs the agent of this release; until a device has it, its lists can be seen but not edited, and a write is answered with 409. If someone edited such a list in Remote Tools before this release, compare it with a known good device. A new value is refused when one of that name exists, a delete when the value is no longer the one that was shown, and the page says when the device listed only a part of a key. Creating a key that is there already says that it exists. API: `PUT .../registry/value` takes `expected: null` for "must not exist", `DELETE .../registry/value` an optional body with `expected`, a list with a blank entry, outer white space or a line break is a 400, and the lists of keys and values carry `truncated`.
- **Copy, Move and Upload ask before they replace** (#14922). The file browser reads the target folder first, names what exists there, compared the way the device compares names, and offers to replace it or to leave it out. A target that cannot be read, or that holds more than the 5,000 items the device can list, gets nothing. The folder the items are in cannot be chosen, and a folder cannot be copied or moved into itself, also under another spelling.
- **An action without an answer is no longer called failed** (#14922). When the device could not be reached after a command was written, the command waits and can still run at the next check-in. File actions, registry changes, and process, service and task actions now say that the outcome is not known and what to check before trying again. API: such answers carry `unverified: true`.
- **API: emptying the trash needs `purgeAll: true`** (#14922). `POST .../files/trash/purge` with an empty list or without a list used to empty the whole trash and is now a 400. Scripts that relied on it must send `purgeAll: true`.
- **Session history covers every session** (#14922). Totals, search, type and date filters are answered by the server instead of over the newest 100 rows, dates and "Today" follow the viewer's time zone, and the page says that it lists your own ended sessions. `GET /remote/sessions/history` takes `search`, returns `stats.totalBytesTransferred`, and answers 400 to a date it cannot read.
- **Endpoint messages say "Retracted" only when the device answered** (#14922). Until then a message shows that the retract was sent, failed, or has no known answer. `GET /endpoint-messages` and `GET /endpoint-messages/:id` carry `retractOpen`, and each delivery `retractState`.
- **Quick support, network proxy, VNC and extension pages say what went wrong** (#14922). A failed read is an error with Retry; a proxy tunnel that did not open gives its reason; a refused VNC password is named and can be typed again; a VNC session that drops no longer leaves the page without a word.

## Decisions for the owner

- **Gap between check and write.** Files and registry values are read first and written in a second command. What changes on the device in between is not noticed. `overwrite: false` for copy, move and upload, and a compare for registry writes, both in the agent, would close it, and would also allow targets with more than 5,000 items, which are refused now.
- **Broad comparison of names.** On Windows some names are asked about, or refused, that Windows itself tells apart (`strasse` and `straße`). The API also refuses a move that changes only the case of a name on Windows and macOS.
- **`purgeAll`.** A call with `{}` emptied the trash until now and is a 400 from this release on. It is in the release note.
- **`exact` is strict.** Text with extra NULs after its end, which some installers write, cannot be edited here either.
- **An existing key answers 200** with `existed: true`, not 409, so that scripts that create a key to be sure it is there keep working. An older agent does not say it, and the key counts as created.
- **A failed audit entry** after a process, service, task or registry action is reported to the error tracker and no longer turns the answer into a failure, as for the file actions.
- **Older agents and a new value.** They give the same text for "no such value" and for any other failed read of it. The API takes that text as "does not exist". The new agent tells the two apart.
- **A new `REG_MULTI_SZ`** can still be created on an older agent. It cannot be edited afterwards until the agent is updated.

One private note for the orchestrator.
