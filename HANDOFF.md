# Handoff: "Block local input" on the thread that sends the remote input (#15071)

- Pull request: #15117, https://github.com/LanternOps/breeze/pull/15117
- Branch: `fix/15071-block-on-input-thread`
- Lab reference: the brief of this task.

## What the code does now

"Block local input" runs on the thread that sends the remote input, so remote keys and clicks arrive while it is on, and the viewer shows the confirmed state.

| Brief | Where |
|---|---|
| 1, 2, 4 | `input_thread.go`, `input_thread_handler.go`, `input_windows.go`, `input_block_windows.go` |
| 3, 6, 7 | `input_thread_block.go`; the pause for point 7 is asked for in `session_control.go` (`send_sas`), in the helper, before the request goes to the service |
| 5 | `input_block.go` |
| 8 | `session_control.go` (`sendInputBlockStatus`, `inputBlockChanged`) |
| 9 | `session.go` (`doCleanup`), `rtcguard` for the input thread |

Point 8, the viewer: `DesktopViewer.tsx` handles `block_local_input_result` in its control message switch at any time, with or without a request. No change in `packages/` is needed.

Details that the brief left open:

- One injection may hold the thread for 10 seconds; then the thread is given up as in point 4, so the other sessions go on. At most 8 threads that hang are kept; at that bound the current one stays.
- One release gives up at most 2 threads. A release answers within about 3 seconds.
- A block that Windows refuses 5 checks in a row after a pause is reported as ended.
- When the input desktop cannot be read, switching on answers with an error, and a block that is on is lifted until the normal desktop can be read.
- `Ctrl+Alt+Del` from the viewer is sent only after a confirmed release; otherwise `sas_result` answers with `ok: false`.
- The mouse nudge that wakes the picture goes through the input thread while the block is on.

## Lab steps

One Windows 11 machine with the agent of this branch, a person at its keyboard and mouse, one viewer, and a second viewer where it is named. "Local works" means that the person can type and move the mouse.

**First, the live test.** In an elevated or LocalSystem shell on the normal desktop, in `agent`: `set BREEZE_INPUT_BLOCK_LIVE=1`, then `go test -count=1 -v -run TestInputBlockLive ./internal/remote/desktop/`.
Must show: 20 rounds; "on" with `error = <nil>, blocked = true, remote key arrived = true`; "off" with `error = <nil>, blocked = false`; at the end `blocked = false`; `PASS`; local works. It ends by itself after 30 seconds at the latest.

**Point 2, block and release.** Open Notepad on the device. Switch the block on in the viewer. From the viewer: type, click, turn the wheel, drag to select, use Paste Text, press Caps Lock and type again. Then paste a long text and switch the block off during the paste.
Must show: everything from the viewer arrives, Caps Lock matches the viewer, local does not work while on. Local works within a second after the switch, and the paste goes on to its end.

**Point 3, confirmed release.** Switch on and off 20 times, one second apart. Try local after each switch.
Must show: the switch in the viewer and the device agree each time.

**Point 4, last resort.** With the block on, suspend the input thread of the helper with Process Explorer (the thread that calls `SendInput`), then switch off. Resume the thread after 30 seconds.
Must show: after about 3 seconds the viewer gets the confirmed state, with an error text. The agent log has "Input thread replaced" and one "Release of local input not confirmed, trying again". After the resume the viewer changes to off by itself within about 10 seconds, and local works.

**Point 5, retry and count.** As point 4, but during the 30 seconds switch the block on in a second viewer. Resume the thread. Then switch off in the second viewer.
Must show: the block stays on after the resume and remote keys arrive. After the last switch both viewers show off, and local works.

**Point 6, other desktops.** With the block on: (a) press Ctrl+Alt+Del at the device, wait 10 seconds, choose Cancel; (b) start an elevated program from the viewer and leave the UAC prompt for 10 seconds, answer it at the device; (c) press Win+L from the viewer or use Lock, and sign in at the device.
Must show: on each of these screens local works, at the latest one second after it appeared, and the viewer can use it as well. At the latest one second after the normal desktop is back, local does not work and remote keys arrive. The viewer shows the block as on all the time.

**Point 7, Ctrl+Alt+Del from the viewer.** With the block on, send Ctrl+Alt+Del from the viewer. Use the security screen from the viewer; repeat and use it at the device. Choose Cancel each time. Repeat with the `SoftwareSASGeneration` policy set to 0.
Must show: the security screen appears and both sides can use it. After Cancel the block is on again within a second. With the policy at 0 no screen appears, and the block is on again after 5 to 7 seconds.

**Point 8, the viewer.** (a) With a build in which `maxBlockDuration` is 2 minutes, switch on and wait. (b) Switch on in two viewers, then off in the first, then off in the second.
Must show: (a) after 2 minutes the viewer changes to off by itself, with a notice about the time limit, and local works. (b) After the first switch the first viewer shows on, with a notice that another session keeps it; after the second both show off, and local works.

**Point 9, ends.** With the block on, each time: close the viewer window; cut the viewer's network; end the session from the web; end the helper process in Task Manager; stop the agent service. Then with two viewers that both have it on, close one.
Must show: local works after each of these, for the cut network once the session has ended. With two viewers the block stays on, the other viewer's keys arrive, and local works once that one is closed too.

## Review

Review run: in-session reviewer subagent. Five findings, all fixed with a test each:

1. A desktop that cannot be read has its own answer.
2. An injection that waits for the desktop switch runs once, on the thread that is current.
3. The pause for Ctrl+Alt+Del holds when it meets a running check.
4. A request to block that ran out of time does not count later.
5. One release gives up at most two threads.

It found the lock order, the confirmation, the counting, the handling of the desktop handles and the end of a session sound. It also named the mouse nudge, which now goes through the input thread.

## Checks

| Check | Result |
|---|---|
| `go test -race ./internal/remote/... ./internal/agentapp/...` | 5 packages of `remote` ok; `agentapp`: `TestNewUnifiAPIClient_DialsTLSThroughECH` and `TestFirstInstallHTTPClient_DialsTLSThroughECH` fail, both also on plain `main` |
| new tests, 8 more runs with `-race`, four at a time | ok, 1600 random sequences |
| `bash scripts/check-windows-vet.sh` | clean; `unsafeptr` matches the baseline, 15 files |
| plain `go vet` for windows | 30 `unsafeptr` findings of that baseline, none in a file of this change; nothing else |
| `go vet` for darwin/arm64 and linux | clean |
| `go build ./...` for windows/amd64 | ok |
| guard scan of `rtcguard` | ok |
| `go test ./cmd/breeze-backup/ -run TestQEMUGate` | ok |
| `cd apps/api && npx vitest run contract` | 284 files, 9467 tests passed, 3 skipped |
| `pnpm pre-pr` | 56 passed, 0 failed |

## Lines broken one at a time

31 lines, each broken alone (through a build overlay, the 200 sequences left out). Every one was caught:

| | Broken | Failed |
|---|---|---|
| 1 | release: `TRUE` not asked after a failed `FALSE` | TestReleaseIsConfirmed, TestThreadHangsAndComesBack, TestThreadHangsForGood |
| 2 | release: second FALSE left out | TestReleaseIsConfirmed, TestThreadHangsAndComesBack, TestBlockFollowsTheNormalDesktop, TestReleaseOnTheSecurityScreenEndsTheBlock, TestOneReleaseGivesUpFewThreads |
| 3 | thread not given up when its release is unconfirmed | TestReleaseIsConfirmed |
| 4 | setBlock: lifted stays true | TestRemoteInputArrivesWhileLocalInputIsBlocked, TestBlockLastsUntilTheLastSessionEnds, TestReleaseWorksFromEveryCaller, TestReleaseGoesAheadOfQueuedInput |
| 5 | no lift on another desktop | TestBlockFollowsTheNormalDesktop, TestUnreadableDesktop, TestBlockThatCannotBeSetAgainIsReported |
| 6 | pause for Ctrl+Alt+Del not kept | TestCtrlAltDelWithoutADesktopChangeKeepsThePause, TestPauseHoldsWhenItMeetsACheck |
| 7 | another desktop does not end the wait | TestDesktopChangeEndsThePauseEarly |
| 8 | loss never reported | TestBlockThatCannotBeSetAgainIsReported |
| 9 | Unblock leaves the block wanted | TestReleaseWorksFromEveryCaller, TestReleaseIsConfirmed, TestReleaseOnTheSecurityScreenEndsTheBlock |
| 10 | no shortest pause after Ctrl+Alt+Del | TestCtrlAltDelWithoutADesktopChangeKeepsThePause |
| 11 | setBlock ignores the desktop | TestBlockSwitchedOnAwayFromTheNormalDesktopWaitsForIt |
| 12 | urgent not taken first | TestReleaseGoesAheadOfQueuedInput |
| 13 | goroutine not locked | TestBlockLastsUntilTheLastSessionEnds, TestReleaseGoesAheadOfQueuedInput, TestThreadHangsAndComesBack, TestThreadHangsForGood, TestBlockIsSetAgainOnTheNormalDesktop, TestBlockFollowsTheNormalDesktop, TestOneReleaseGivesUpFewThreads, TestWorkerNeverKeepsTheMainThread |
| 14 | main thread kept | TestWorkerNeverKeepsTheMainThread |
| 15 | hanging injection never given up | TestHangingInjectionIsGivenUp, TestHangingThreadsAreBounded |
| 16 | no bound on hanging threads | TestHangingThreadsAreBounded |
| 17 | no desktop switch before an injection | TestLongTextLetsTheReleaseIn, TestReleaseIsConfirmed, TestThreadHangsAndComesBack, TestInputHeldUpByTheDesktopSwitchRunsOnce |
| 18 | events not handed to the thread | TestRemoteInputArrivesWhileLocalInputIsBlocked, TestAllSessionsAndTheBlockShareOneThread, TestBlockLastsUntilTheLastSessionEnds, TestReleaseGoesAheadOfQueuedInput, TestReleaseIsConfirmed, TestThreadHangsAndComesBack, TestThreadHangsForGood |
| 19 | no retry | TestReleaseIsConfirmed, TestThreadHangsAndComesBack, TestThreadHangsForGood |
| 20 | engaged cleared without confirmation | TestReleaseIsConfirmed, TestThreadHangsAndComesBack, TestThreadHangsForGood |
| 21 | claims survive a forced end | TestBlockThatCannotBeSetAgainIsReported, TestTimeLimitEndsTheBlockAndTellsTheViewer |
| 22 | first release ends the block of all | TestBlockLastsUntilTheLastSessionEnds, TestSwitchOffReportsTheBlockOfAnotherSession, TestBlockThatCannotBeSetAgainIsReported, TestLateBlockLocalInputKeepsAnotherSessionsBlock, TestBlockLocalInputRacingSessionEndIsReleased |
| 23 | watchers not told | TestSwitchOffReportsTheBlockOfAnotherSession, TestReleaseIsConfirmed, TestThreadHangsAndComesBack, TestBlockThatCannotBeSetAgainIsReported, TestTimeLimitEndsTheBlockAndTellsTheViewer |
| 24 | time limit without a reason | TestTimeLimitEndsTheBlockAndTellsTheViewer |
| 25 | Ctrl+Alt+Del without a release | TestCtrlAltDelFromTheViewerPausesTheBlock, TestCtrlAltDelWithoutADesktopChangeKeepsThePause, TestPauseHoldsWhenItMeetsACheck, TestCtrlAltDelNeedsAConfirmedRelease |
| 26 | answer carries the claim, not the state | TestSwitchOffReportsTheBlockOfAnotherSession, TestReleaseIsConfirmed, TestThreadHangsAndComesBack |
| 27 | late press not recorded | TestPressThatMayStillArriveIsHeld |
| 28 | late job runs on the given-up thread | TestHangingInjectionIsGivenUp, TestInputHeldUpByTheDesktopSwitchRunsOnce |
| 29 | late block takes effect | TestLateBlockDoesNotCount |
| 30 | threads given up without a limit | TestOneReleaseGivesUpFewThreads |
| 31 | unreadable desktop taken as another one | TestUnreadableDesktop |

Seen red as well: the test for the thread change failed now and then while the test did not know the real main thread of the process; it does now.

## Refused calls

None.

## Not verified

- Nothing ran on Windows. The live test was compiled and vetted, not run.
- Whether `GetKeyState` on the shared thread gives the same Caps Lock and Num Lock state as before was checked by reading only: it is read on the thread that sends the tap, as it was.
- The full API unit suite and the full web suite are left to CI.

## Decisions for the owner

1. The viewer shows the state of the device, not of its own request. When a viewer switches off while another session keeps the block, it still shows on, with a notice. Alternative: show each viewer only its own request.
2. Viewers are told of changes from the first use of the switch on. A viewer that never used it gets no message.
3. Without a confirmed release, Ctrl+Alt+Del from the viewer is not sent.
4. The limits of 10 seconds for one injection, 8 hanging threads and 5 refused checks are choices of this change.
5. The block and its pause belong to one helper process.
