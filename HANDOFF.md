# Handoff: UI coherence marks, remote (#14922)

Pull request: #15027, https://github.com/LanternOps/breeze/pull/15027. Not merged, no issue closed, nothing filed.

Result: 10 page files and the area README. 64 findings (25 of cost A) and 9 shared faults.

## The five findings that matter most

1. `/remote/files/[deviceId]` F1: Copy and Move fail for every file on a Windows device; with F2, the failure shows only in a closed list.
2. `/remote/tools` F1: Scheduled Tasks shows conditions and settings that are written in the page, the same for every task.
3. `/remote/sessions` F1 to F3: a failed read is drawn as no sessions and zeros; the totals cover the newest 100; the "audit log" lists only your own ended sessions.
4. `/remote/tools` F3 to F5: tasks stop at 50, events at 50, and only the first chosen level is asked, none of it said.
5. `/remote/proxy/[tunnelId]` F1: a tunnel that failed to start says "Session expired" over the real reason.

Close behind: `/endpoint-messages` F1, "Message retracted." while the retract still waits for the device.

## Findings I was unsure about

- `/remote/tools` F6 (large 64-bit registry numbers): follows from the number type, not tried on a device.
- `/remote/vnc/[tunnelId]` F1 (wrong password ends as "Failed to connect"): read from the viewer and its library, not tried.
- `/remote/tools` F14 (Copy in the terminal): the page reads the browser's selection; whether the terminal's own selection appears there was not tried.
- `/remote/files/[deviceId]` F1: read from the code on both sides, not tried on a device.

One private note for the orchestrator: `apps/web/src/components/remote/VncViewerPage.tsx`.

## Review summary

Review run: in-session reviewer subagent. 24 of 26 cost A findings confirmed as written; one narrowed, one lowered to B. Three cost B findings corrected, one finding added, four made more exact. One suggestion not taken (the note about the Event Log search). Details in the pull request comment.

## Checks

| Check | Result |
|---|---|
| Citations opened again | 226 ranges, all present; read against their claims |
| Page files | 10 files, 15 marks each, none empty; every Partial or Fail is backed |
| Missing-page check of the index | prints nothing |
| `pnpm pre-pr` | 55 passed, 0 failed, 0 skipped |

`pnpm pre-pr` ran once. The corrections after the review and the merge of `main` came during and after that run; they touch only documents under `docs/testing/ui-coherence/remote/`.

Seen red: nothing. Refused calls: none.

## Not verified

- Nothing was run in the app; no browser, no real session.
- Web and API suites were not run; left to CI. CI results were not awaited.
- Not read: the Connect button's own states, the banner of active sessions, the dialog that sends a message.

## Decisions for the owner

- Branch: the session's default settings named another branch; the one in the brief was used.
- Marked at `76e69a46d5`. `main` moved during the work; the components marked here did not change, so the marks were kept.
- `/remote/sessions` F5: should VNC and proxy sessions be in the session history?
- `/remote` F2: should the overview show open and waiting sessions? Both are marked "needs a spec".
