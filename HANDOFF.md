# Handoff: remote true states, fourth round

PR #15032, branch `fix/remote-true-states`. `main` was merged during the round, and once more after the checks. After the last merge the contract, system tools, command queue, guard and language tests and the API source typecheck were run again.

## Verdict per point

| Point | Verdict |
|---|---|
| 1. Junction to itself | Done. `isInFolder` uses `resolveForContainment`. Tests with a real `mklink /J` for copy and move. |
| 2. Source inside the target | Done, for copy and move, folders and files, by name and through a link. The agent refuses before anything is written ("the source lies in the destination it would replace"), the API with `source_inside_target`, and the page in the folder picker and again after it has read the target. The loss of `z.txt` was seen in the red test. |
| 3. Trash id of dots and spaces | Done. The API answers 400 for purge and restore. The agent refuses the id, also `..`, `/` and any other id that names the trash folder or the one around it. In a purge the other ids are still handled, and the refused one is in `errors`. |
| 4. Trash warning | Done, in the error state and in the empty state. Retry takes it away, as Refresh did before. |
| 5. Uploads that end while the folder is read | Done. The names are taken before the request and after it. |
| 6. Link to a folder | Done in the agent: "a link to a folder is not copied". An older agent still answers that it copied. |
| 7. Links inside the target | Done. Every name that the target already has is checked before the first write, so a refused copy leaves nothing behind. A link in the target to a **file** in the source is refused as well: the copy wrote over that file. |
| 8. Ends of Windows names | Done, with one helper for the page and the API (`trimWindowsNames`). The page cut dots and spaces only at the end of the whole path, not of each part, and the shared helper did not do it at all; both sides now do. |
| 9. Upload with an unknown outcome | Done, also when the page gives up after 2 minutes. |
| 10. Busy database | Done. `executeCommand` marks errors from before the command was written and throws them unchanged, so other callers see no difference. A route takes a marked pool timeout as a failure: "The server is busy. Nothing was sent to the device." It writes a log line and no error-tracker event. The same timeout while waiting for the answer stays "not known". |

## Answered by reading

- **A junction inside a copied folder.** Go does not follow it and does not call it a symbolic link or a folder. The copy took it for a file: it opened the folder behind it, made an empty file in the target and failed on the first read, so the whole copy stopped halfway. Fixed: a copy leaves it out and counts it in `skippedLinks`. Moving a folder to the trash of another volume, and back, still fails on a junction instead of leaving it out, because the source is removed afterwards.
- **An upload named like the short name of another file.** The folder does not list `REPORT~1.TXT`, so the page did not ask, and Windows opened and replaced the long-named file. Fixed in the agent for upload, copy and move: if the name looks like a short name and the folder lists the entry under another one, the answer is a conflict that names the other file. An older agent still replaces it.

## Checks

| Check | Result |
|---|---|
| API contract tests (two shards) | 9464 passed, 3 skipped |
| API system tools, command queue, endpoint messages, sessions | 1337 passed |
| Web `components/remote`, `endpointMessages`, `extensions` | 959 passed |
| Web guards (`lib/__tests__`), all languages (`locales`), `lib/i18n` | 1799 passed, 1 todo |
| Shared `deviceFileName` | 14 passed |
| Integration `endpointMessagesFlow` on Postgres, in the second round; its code has not changed since | 19 passed |
| Agent: `internal/remote/tools` and `internal/wire` with `-race`, without the restart, reboot and shutdown tests | passed |
| Agent on Windows, in CI: copy, move and upload with real junctions and short names | 5 passed, 0 skipped |
| Agent: `gofmt`, `GOOS=windows go vet`, `golangci-lint` for Linux and Windows on the changes | passed, 0 issues |
| ESLint on the changed web files | passed |
| `pnpm pre-pr` | 61 passed, 1 failed: the API typecheck, which ran out of memory here |
| API typecheck | in parts here: the source half and the changed test files pass. As a whole in CI (Type Check): passed |
| CI before the last merge of `main`: Test Agent (Linux, Windows), Test API (all shards) | passed |

New tests were seen red first. The page test for point 2 was seen red with the check taken out. The Windows tests were not seen red: they first ran in CI, with the fix in place. The Windows job runs this package only by name, so the PR adds a step to `ci.yml` with exactly these five tests; a skip or a missing test fails it.

## Not verified

- The restart, reboot and shutdown tests of the agent, left out here as asked. Test Agent in CI passed.
- The whole web suite, and CI on the last commit: not looked at.
- Nothing was run on a managed Windows device or in a browser. The Windows steps of the earlier handoffs still apply.

## Careful defaults taken

- The agent refuses a copy with an unsafe link in the target as a whole, and does not leave out only that part.
- A write to an existing file by its short name is refused for every caller of the agent's file write, not only for the page.
- A pool timeout is answered as a 500 with the code `AGENT_EXECUTION_FAILED`, like other failures of these routes, and not as a 503 with `Retry-After`, so that a request with many items still reports the others.
- When the place a target leads to cannot be determined, the copy goes on, as before.

The decisions of the third round (`handoff/cloud-remote-true-states-r3`) still stand.

## Release note

- **Registry editor: large 64-bit numbers are no longer changed** (#14922). Until now a `REG_QWORD` above 9,007,199,254,740,992 (2^53) was shown rounded in Remote Tools, and saving it wrote the rounded number to the device. It is now shown and written digit for digit. If someone edited such a value in Remote Tools before this release, compare it with a known good device. Data that does not fit its type is refused, a value that was not read exactly cannot be edited, and an edit is refused when the value on the device changed in the meantime. API: `PUT .../registry/value` refuses a JSON number above 2^53 for a `REG_QWORD` (send the digits as text) and takes an optional `expected`; reads carry `exact` and `dataText`. With the agent of this release this also covers text and numbers whose stored bytes say more than their type can hold (no terminator, a NUL inside, extra bytes): they are shown but not edited, and a write with `expected` over one is answered with 409.
- **Remote Tools show what the device answered** (#14922). Event Log filters go to the device and cover the whole log, with a button for older events (needs agent v0.104.0 or later); scheduled tasks, services and processes no longer show details the device does not send; Copy and Move of files work on Windows, a refused file action gives the device's reason, and a folder copy says how many links it left out, junctions on Windows included. A link that itself leads to a folder is not copied, and the answer says so. With the agent of this release a scheduled task whose last result was 0 shows it; earlier agents show "Not reported".
- **Registry editor: lists and changes made by someone else** (#14922). A `REG_MULTI_SZ` can hold empty entries that mean something, as in `PendingFileRenameOperations`, and the agent dropped them when it read or wrote the list. Such a value can now be edited only when the agent says that it read every entry, which needs the agent of this release; until a device has it, its lists can be seen but not edited, and a write is answered with 409. If someone edited such a list in Remote Tools before this release, compare it with a known good device. A new value is refused when one of that name exists, a delete when the value is no longer the one that was shown, and the page says when the device listed only a part of a key. Creating a key that is there already says that it exists. API: `PUT .../registry/value` takes `expected: null` for "must not exist", `DELETE .../registry/value` an optional body with `expected`, a list with a blank entry, outer white space or a line break is a 400, and the lists of keys and values carry `truncated`.
- **Copy, Move and Upload ask before they replace** (#14922). The file browser reads the target folder first, names what exists there, compared the way the device compares names, and offers to replace it or to leave it out. A target that cannot be read, or that holds more than the 5,000 items the device can list, gets nothing. The folder the items are in cannot be chosen, and a folder cannot be copied or moved into itself, also under another spelling, through a link or through a junction. A copy or move that would replace the folder its source lies in is refused: a folder copy of that kind used to write over its own source. API: it fails with the code `source_inside_target`. With the agent of this release a copy is also refused, before anything is written, when a link in the target leads back into the source, and the short name of another file (`REPORT~1.TXT`) is not replaced on Windows.
- **An action without an answer is no longer called failed** (#14922). When the device could not be reached after a command was written, the command waits and can still run at the next check-in. File actions, registry changes, and process, service and task actions now say that the outcome is not known and what to check before trying again. API: such answers carry `unverified: true`. When the server was too busy to write the command at all, the answer is a failure that says that nothing was sent.
- **API: emptying the trash needs `purgeAll: true`** (#14922). `POST .../files/trash/purge` with an empty list or without a list used to empty the whole trash and is now a 400. Scripts that relied on it must send `purgeAll: true`. A trash ID made only of dots and spaces, which could name the trash folder itself, is a 400 for purge and restore.
- **Session history covers every session** (#14922). Totals, search, type and date filters are answered by the server instead of over the newest 100 rows, dates and "Today" follow the viewer's time zone, and the page says that it lists your own ended sessions. `GET /remote/sessions/history` takes `search`, returns `stats.totalBytesTransferred`, and answers 400 to a date it cannot read.
- **Endpoint messages say "Retracted" only when the device answered** (#14922). Until then a message shows that the retract was sent, failed, or has no known answer. `GET /endpoint-messages` and `GET /endpoint-messages/:id` carry `retractOpen`, and each delivery `retractState`.
- **Quick support, network proxy, VNC and extension pages say what went wrong** (#14922). A failed read is an error with Retry; a proxy tunnel that did not open gives its reason; a refused VNC password is named and can be typed again; a VNC session that drops no longer leaves the page without a word.
