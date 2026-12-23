# Handoff: remote true states, fifth round

PR #15032, branch `fix/remote-true-states`. Started from the branch as it was on the remote (`4e72f1ebce`). `origin/main` was merged first and once more before the final checks. API and web only.

## Verdict per point

| Point | Verdict |
|---|---|
| 1. An agent that stops during a change and says so itself | Done. `classifyCommandFailure` has one rule for both texts. A change gets the same result as one without an answer (`AGENT_TIMEOUT`, 503, `unverified`, "may have completed"), a read the same as a device that is not reachable (`DEVICE_UNREACHABLE`, 503). The whole text has to match, and only in an answer of the agent (`provenance` is `agent_result`, and the agent's own status is `failed`). |
| 2. The question before a move | Done. The text now depends on the action: copy as before, move "A folder is not moved onto an existing folder of the same name", upload only the sentence on replaced files. A folder that the target has already is left out of the move and named in a message and in the Activity list; the rest goes on. All 8 locales. |

## Places that decide on "failed" or "not known"

The one rule is `classifyCommandFailure`, `apps/api/src/routes/systemTools/fileBrowserHelpers.ts:270`. Its wrappers in the same file: `mapCommandFailure` 417, `buildBulkItemFailure` 432, `buildSingleItemUploadBody` 452, `buildCommandFailureResponse` 488, `auditErrorMessage` 511.

| Change (`apps/api/src/routes/systemTools/`) | Response | Audit entry |
|---|---|---|
| Upload | `fileBrowser.ts:283` | `fileBrowser.ts:279` |
| Copy, per item | `fileBrowser.ts:355` | `fileBrowser.ts:381` |
| Move, per item | `fileBrowser.ts:439` | `fileBrowser.ts:462` |
| New folder | `fileBrowser.ts:529` | `fileBrowser.ts:522` |
| Delete, to the trash and for good, per item | `fileBrowser.ts:586` | `fileBrowser.ts:608` |
| Trash: restore, per item | `fileBrowser.ts:683` | `fileBrowser.ts:716` |
| Trash: purge and empty | `fileBrowser.ts:750` | `fileBrowser.ts:767` |
| Registry: create or save a value | `registry.ts:359` | `registry.ts:355` |
| Registry: delete a value | `registry.ts:461` | `registry.ts:457` |
| Registry: create a key | `registry.ts:529` | `registry.ts:525` |
| Registry: delete a key | `registry.ts:597` | `registry.ts:593` |
| Service: start, stop, restart | `services.ts:236`, `284`, `332` | `services.ts:232`, `280`, `328` |
| Scheduled task: run, enable, disable | `scheduledTasks.ts:350`, `398`, `446` | `scheduledTasks.ts:346`, `394`, `442` |
| Process: end | `processes.ts:144` | `processes.ts:163` |

All of them already went through the rule. One thing stood beside it: the audit entry for ending a process keeps the raw status in its details. It now carries `unverified` there too, as the file actions do. The read before a registry write (`registry.ts:326`, `435`) counts as a read: nothing was written yet.

Pages (`apps/web/src/components/remote/`). The one rule is `isUnverifiedWrite`, `fileOperations.ts:46`.

| Page | Where | After "not known" |
|---|---|---|
| File manager: copy, move, delete | `FileManager.tsx:712`, `756`, and per item in the same function | reads the folder again, nothing stays picked |
| File manager: upload | `FileManager.tsx:609` | reads the folder again |
| File manager: new folder | `FileManager.tsx:939` | closes the dialog, reads the folder again |
| Trash: restore, purge, empty | `TrashView.tsx:115` | reads the trash again, shows a warning |
| Registry | `RemoteToolsPage.tsx:982`, `1002`, `1017`, `1039`, and `RegistryEditor.tsx:975` | closes the dialog, reads the key again |
| Processes | `RemoteToolsPage.tsx:624`, `ProcessManager.tsx:187` | closes the dialog, reads the list again |
| Services | `RemoteToolsPage.tsx:697`, `716`, `734` | reads the list again |
| Scheduled tasks | `RemoteToolsPage.tsx:872`, `915`, `932`, `ScheduledTasks.tsx:741`, `765`, `789` | reads the list and the open panel again |

The pages needed no change for point 1: they act on `unverified`, which the API did not send in this case.

## Agent code

`git diff --stat 4e72f1ebce HEAD -- agent`: 120 files changed, 10190 insertions(+), 769 deletions(-).

- **From `origin/main`: all of it.** The diff of `agent/` between the merge base and `origin/main` has the same `git patch-id` as the diff above.
- **From this round: nothing.** `git show --stat <commit> -- agent` is empty for each of the three commits.

`main` did bring agent changes, so an agent built from the tip is not the one of the device run. In the package with the file and registry tools (`internal/remote/tools`) they are one test file. In `internal/heartbeat` they touch how commands are taken in, journaled and answered. The two texts of point 1 are unchanged, and a test now reads them from the agent source.

<details><summary>The whole output</summary>

```
 agent/cmd/breeze-backup/auto_vault_test.go         |  43 ++
 agent/cmd/breeze-backup/main.go                    |   4 +-
 agent/cmd/breeze-backup/result_build.go            |  15 +-
 agent/internal/agentapp/helper_panic.go            |  79 +++
 agent/internal/agentapp/helper_panic_test.go       | 128 ++++
 agent/internal/agentapp/main.go                    |  43 +-
 agent/internal/backup/auto_name_merge_test.go      | 427 ++++++++++++
 agent/internal/backup/auto_name_rules_test.go      | 229 +++++++
 agent/internal/backup/auto_names_test.go           | 452 ++++++++++++
 agent/internal/backup/auto_names_windows_test.go   |  28 +
 agent/internal/backup/auto_selection_test.go       | 388 +++++++++++
 agent/internal/backup/auto_vault_test.go           |  59 ++
 agent/internal/backup/backup.go                    |  91 ++-
 agent/internal/backup/backup_scratch.go            |   2 +-
 agent/internal/backup/bare_drive_root_test.go      | 412 +++++++++++
 .../backup/bare_drive_root_windows_test.go         | 223 ++++++
 agent/internal/backup/base_spool.go                |  25 +-
 agent/internal/backup/drive_root.go                |  73 ++
 agent/internal/backup/incremental.go               | 261 ++++++-
 agent/internal/backup/journal.go                   |   1 +
 agent/internal/backup/journal_spool.go             |  10 +-
 agent/internal/backup/journal_verification.go      |  16 +-
 agent/internal/backup/seed_checkpoint.go           | 112 ++-
 agent/internal/backup/seed_gaps.go                 | 347 +++++++++-
 agent/internal/backup/seed_publish.go              |  10 +-
 agent/internal/backup/seed_reconcile.go            |  52 +-
 agent/internal/backup/seed_reporting.go            |  14 +-
 agent/internal/backup/seed_root_kind_test.go       | 762 +++++++++++++++++++++
 agent/internal/backup/seed_root_kind_unix_test.go  |  49 ++
 .../internal/backup/seed_root_kind_windows_test.go |  38 +
 agent/internal/backup/seed_series_test.go          |  12 +-
 agent/internal/backup/seedinventory/reconcile.go   |  21 +-
 agent/internal/backup/seedinventory/walk.go        |  14 +-
 agent/internal/backup/snapshot.go                  |  17 +-
 agent/internal/backup/spool_dir.go                 |   1 +
 agent/internal/backup/stream_pass.go               |  30 +-
 agent/internal/backup/stream_run_norace_test.go    |   5 +-
 agent/internal/backup/stream_run_race_test.go      |   9 +-
 agent/internal/backup/stream_run_test.go           |  17 +-
 agent/internal/backup/vault.go                     |   4 +
 agent/internal/backup/vault_manifest.go            |  28 +-
 .../heartbeat/assist_revisions_input_test.go       |   6 +-
 agent/internal/heartbeat/command_journal.go        |  15 +-
 agent/internal/heartbeat/command_store.go          |  10 +-
 .../heartbeat/control_plane_block_flap_test.go     |   2 +-
 .../heartbeat/control_plane_block_review_test.go   |  26 +-
 .../control_plane_blocked_liveness_test.go         |   6 +-
 agent/internal/heartbeat/desktop_handoff_darwin.go |  65 +-
 agent/internal/heartbeat/desktop_handoff_order.go  | 188 +++++
 .../heartbeat/desktop_handoff_order_test.go        | 167 +++++
 .../heartbeat/desktop_session_preference_test.go   |   6 +-
 agent/internal/heartbeat/feature_update_test.go    |   9 +-
 agent/internal/heartbeat/flashguard_wiring_test.go |  10 +-
 agent/internal/heartbeat/handlers_logship_test.go  |   4 +-
 .../heartbeat/handlers_oem_bitlocker_test.go       |   6 +-
 .../heartbeat/handlers_oem_shutdown_test.go        |  38 +-
 agent/internal/heartbeat/handlers_oem_test.go      |   6 +-
 agent/internal/heartbeat/handlers_script.go        |  16 +-
 agent/internal/heartbeat/heartbeat.go              |  93 ++-
 .../internal/heartbeat/heartbeat_watchdog_test.go  |  21 +-
 agent/internal/heartbeat/intake.go                 | 353 ++++++++--
 agent/internal/heartbeat/intake_cancel_test.go     | 312 +++++++++
 agent/internal/heartbeat/intake_crash_test.go      |   7 +-
 agent/internal/heartbeat/intake_harness_test.go    |  11 +
 agent/internal/heartbeat/intake_offer_test.go      | 100 ++-
 agent/internal/heartbeat/intake_order.go           |  73 ++
 agent/internal/heartbeat/intake_order_test.go      | 260 +++++++
 agent/internal/heartbeat/intake_paths_test.go      |  87 ++-
 agent/internal/heartbeat/intake_rules_test.go      |  40 +-
 agent/internal/heartbeat/intake_stall_test.go      |  14 +
 agent/internal/heartbeat/pam_withdraw_test.go      |   5 +-
 agent/internal/heartbeat/principal_tokens_test.go  |   9 +-
 .../internal/heartbeat/promote_hostpolicy_test.go  |   5 +-
 agent/internal/heartbeat/reconcile.go              | 248 +++++++
 agent/internal/heartbeat/reconcile_cases_test.go   |  76 +-
 agent/internal/heartbeat/reconcile_e2e_test.go     | 314 +++++++++
 agent/internal/heartbeat/reconcile_harness_test.go | 136 ++++
 agent/internal/heartbeat/reconcile_test.go         | 554 +++++++++++++++
 agent/internal/heartbeat/result_delivery_test.go   |   9 +-
 agent/internal/heartbeat/result_outbox.go          |  11 +-
 agent/internal/heartbeat/server_connection_test.go |   5 +-
 .../heartbeat/server_identity_helpers_test.go      |   6 +-
 .../internal/heartbeat/stream_command_pool_test.go |  44 ++
 agent/internal/remote/clipboard/sync.go            |   6 +-
 agent/internal/remote/desktop/adaptive.go          |   8 +-
 .../remote/desktop/desktop_state_broadcast.go      |  11 +-
 agent/internal/remote/desktop/encoder.go           |  71 +-
 .../internal/remote/desktop/encoder_close_test.go  | 245 +++++++
 .../remote/desktop/encoder_placeholder_fallback.go |  11 +-
 agent/internal/remote/desktop/input_linux.go       |   2 +-
 agent/internal/remote/desktop/input_pointer.go     |  14 +-
 .../internal/remote/desktop/input_pointer_test.go  |  45 +-
 agent/internal/remote/desktop/session.go           |  22 +
 agent/internal/remote/desktop/session_backend.go   |   6 +-
 agent/internal/remote/desktop/session_control.go   |  47 +-
 .../remote/desktop/session_control_end_test.go     | 285 ++++++++
 agent/internal/remote/desktop/session_webrtc.go    |  41 +-
 agent/internal/remote/rtcguard/rtcguard.go         |  87 +++
 agent/internal/remote/rtcguard/rtcguard_test.go    | 184 +++++
 .../remote/tools/computer_action_scroll_test.go    |  42 ++
 agent/internal/sessionbroker/broker.go             |  36 +-
 agent/internal/sessionbroker/broker_test.go        | 147 +---
 agent/internal/sessionbroker/detector.go           |   3 +
 agent/internal/sessionbroker/detector_darwin.go    |  13 +-
 .../sessionbroker/lifecycle_exitcode_test.go       |  53 ++
 agent/internal/userhelper/client.go                |  14 +-
 .../userhelper/console_user_changed_test.go        |  35 +
 agent/internal/userhelper/logforward.go            |  30 +-
 agent/internal/userhelper/logforward_test.go       |  94 +++
 agent/internal/websocket/client.go                 |  73 +-
 agent/internal/websocket/client_ordering_test.go   |   2 +-
 agent/internal/websocket/reconcile_conn.go         | 112 +++
 agent/internal/websocket/reconcile_conn_test.go    | 207 ++++++
 agent/internal/websocket/session_test.go           |  10 +-
 agent/internal/websocket/stream_lanes.go           | 461 +++++++++++++
 agent/internal/websocket/stream_lanes_test.go      | 522 ++++++++++++++
 .../websocket/testdata/reconcile/answers/README.md |   3 +-
 .../answers/ids-in-another-case-and-twice.json     |  88 +++
 agent/scripts/install/install-linux.sh             |   4 +-
 agent/service/systemd/breeze-agent-user.service    |   1 -
 120 files changed, 10190 insertions(+), 769 deletions(-)
```

</details>

## Checks

| Check | Result |
|---|---|
| API contract tests (two shards) | 9467 passed, 3 skipped |
| API system tools and command queue | 1079 passed |
| Web `components/remote` | 868 passed |
| Web guards (`lib/__tests__`), all languages (`locales`), `lib/i18n` | 1807 passed, 1 todo |
| ESLint on the changed web files | passed |
| Web typecheck | passed (in `pnpm pre-pr`) |
| `pnpm pre-pr` | 61 passed, 1 failed: the API typecheck, which ran out of memory here |
| API typecheck | in parts here: the source half and the changed test files pass. As a whole in CI (Type Check): passed |

CI on the last commit (`c4d47186a2`): Type Check, Test API, Test Web, Test Agent (Linux, race, Windows), Lint and all 16 integration shards passed. The one red job, "Portal Dev E2E (hydration, non-blocking)", is red on `main` too, in tests for AI agents.

New tests were seen red first: 80 in the API, one for each remote change and read with both texts, and those for the move. The page tests for point 1 are green on the page code as it was, because that code did not change; they were seen red with the answer the API gave before (11 failed).

One subagent reviewed the new commits. Taken over: on macOS a name that differs only in case is asked about and not left out, because a volume can tell the two apart; `unverified` in the details of the audit entry for ending a process; one French word.

## Not verified

- Point 1 and point 2 on a real device or in a browser.
- The whole web and API suites were not run here; they passed in CI.

## Careful defaults taken

- "The same words as when the agent stays away" is read as the answer for a command that was delivered and not answered in time. The other text ("may still happen when it connects") is not true here.
- Only a folder onto a folder is left out of a move, and only when the names surely match. Everything else is asked about, and the device decides.
- A folder that is left out is told at once, also when the question about other names is then cancelled.

## Noticed and left alone

- The agent has a third text, `agent is shutting down` (`agent/internal/heartbeat/heartbeat.go:8741`). It usually means that the command never started, but it can also stand for one that had. In a normal stop the text of point 1 comes first. The API cannot tell the two apart and calls it a failure, as before. A distinct text would have to come from the agent.
- A file moved onto a folder of the same name is still offered with "Replace"; the device refuses it.
- `system-tools.mdx` lists the error codes in small letters; the API sends them in capitals.

## Release note

- **Registry editor: large 64-bit numbers are no longer changed** (#14922). Until now a `REG_QWORD` above 9,007,199,254,740,992 (2^53) was shown rounded in Remote Tools, and saving it wrote the rounded number to the device. It is now shown and written digit for digit. If someone edited such a value in Remote Tools before this release, compare it with a known good device. Data that does not fit its type is refused, a value that was not read exactly cannot be edited, and an edit is refused when the value on the device changed in the meantime. API: `PUT .../registry/value` refuses a JSON number above 2^53 for a `REG_QWORD` (send the digits as text) and takes an optional `expected`; reads carry `exact` and `dataText`. With the agent of this release this also covers text and numbers whose stored bytes say more than their type can hold (no terminator, a NUL inside, extra bytes): they are shown but not edited, and a write with `expected` over one is answered with 409.
- **Remote Tools show what the device answered** (#14922). Event Log filters go to the device and cover the whole log, with a button for older events (needs agent v0.104.0 or later); scheduled tasks, services and processes no longer show details the device does not send; Copy and Move of files work on Windows, a refused file action gives the device's reason, and a folder copy says how many links it left out, junctions on Windows included. A link that itself leads to a folder is not copied, and the answer says so. With the agent of this release a scheduled task whose last result was 0 shows it; earlier agents show "Not reported".
- **Registry editor: lists and changes made by someone else** (#14922). A `REG_MULTI_SZ` can hold empty entries that mean something, as in `PendingFileRenameOperations`, and the agent dropped them when it read or wrote the list. Such a value can now be edited only when the agent says that it read every entry, which needs the agent of this release; until a device has it, its lists can be seen but not edited, and a write is answered with 409. If someone edited such a list in Remote Tools before this release, compare it with a known good device. A new value is refused when one of that name exists, a delete when the value is no longer the one that was shown, and the page says when the device listed only a part of a key. Creating a key that is there already says that it exists. API: `PUT .../registry/value` takes `expected: null` for "must not exist", `DELETE .../registry/value` an optional body with `expected`, a list with a blank entry, outer white space or a line break is a 400, and the lists of keys and values carry `truncated`.
- **Copy, Move and Upload ask before they replace** (#14922). The file browser reads the target folder first, names what exists there, compared the way the device compares names, and offers to replace it or to leave it out. Only a copy merges folders: a move leaves out a folder that the target folder has already, names it, and moves the rest. A target that cannot be read, or that holds more than the 5,000 items the device can list, gets nothing. The folder the items are in cannot be chosen, and a folder cannot be copied or moved into itself, also under another spelling, through a link or through a junction. A copy or move that would replace the folder its source lies in is refused: a folder copy of that kind used to write over its own source. API: it fails with the code `source_inside_target`. With the agent of this release a copy is also refused, before anything is written, when a link in the target leads back into the source, and the short name of another file (`REPORT~1.TXT`) is not replaced on Windows.
- **An action without an answer is no longer called failed** (#14922). When the device could not be reached after a command was written, the command waits and can still run at the next check-in. File actions, registry changes, and process, service and task actions now say that the outcome is not known and what to check before trying again. The same goes for a change that was running when the agent stopped or restarted, also when the agent itself reports it: a saved registry value or a delete that had come halfway was called failed before. API: such answers carry `unverified: true`; for an agent that stopped, the code is `AGENT_TIMEOUT` for a change and `DEVICE_UNREACHABLE` for a read, both with status 503. The audit entry of a change starts with `[unverified]`. When the server was too busy to write the command at all, the answer is a failure that says that nothing was sent.
- **API: emptying the trash needs `purgeAll: true`** (#14922). `POST .../files/trash/purge` with an empty list or without a list used to empty the whole trash and is now a 400. Scripts that relied on it must send `purgeAll: true`. A trash ID made only of dots and spaces, which could name the trash folder itself, is a 400 for purge and restore.
- **Session history covers every session** (#14922). Totals, search, type and date filters are answered by the server instead of over the newest 100 rows, dates and "Today" follow the viewer's time zone, and the page says that it lists your own ended sessions. `GET /remote/sessions/history` takes `search`, returns `stats.totalBytesTransferred`, and answers 400 to a date it cannot read.
- **Endpoint messages say "Retracted" only when the device answered** (#14922). Until then a message shows that the retract was sent, failed, or has no known answer. `GET /endpoint-messages` and `GET /endpoint-messages/:id` carry `retractOpen`, and each delivery `retractState`.
- **Quick support, network proxy, VNC and extension pages say what went wrong** (#14922). A failed read is an error with Retry; a proxy tunnel that did not open gives its reason; a refused VNC password is named and can be typed again; a VNC session that drops no longer leaves the page without a word.
