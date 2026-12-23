# Hand-off: WebSocket desktop session input (#15153, #15154)

| | PR 1 | PR 2 |
|---|---|---|
| Number | [#15155](https://github.com/LanternOps/breeze/pull/15155) | [#15157](https://github.com/LanternOps/breeze/pull/15157) |
| Branch | `fix/15153-ws-paste-spaces` | `fix/15154-ws-connection-drop` |
| Issue | Closes #15153 | Closes #15154 |
| State | open, not a draft, not merged | open, not a draft, not merged |

Both start from `main`, neither is stacked, and `main` is merged into both. They merge with each other without a conflict; the merged tree was vetted and the new tests of both passed on it (locally, not pushed). All premises of the brief held. CI was still running when this was written.

## What the agent does now

**PR 1.** A key of exactly one character is taken as it is, so a space is a key. Longer names are trimmed as before. An empty key, several blanks, and line feed or carriage return are refused as before. The macOS key lookup follows the same rule.

**PR 2.** When the command connection is lost, all WebSocket desktop sessions release their held keys and buttons at once (`connection_lost`). While such a session is live, the agent dials again after 0.25 to 2 s, then every 1 to 3 s, for at most 10 s. After that the ordinary waits apply, at the step where they were. Server signals that ask for patience keep the ordinary waits.

## Answers

**Where a space goes.** Windows: `charToVK(" ")` is 0x20. Linux X11, also under XWayland: keysym 0x20. macOS: key code 0x31, once the lookup no longer trims it. No Wayland input path is compiled in. The user helper answers `desktop_input` with "not yet implemented". `computer_action.go` passes keys as they are.

**Control characters.** `\n`, `\r`, `\v`, `\f` and U+0085 are refused, as before. Others, such as `\x00`, are passed on and the platform handler does not know them. The logging of unknown keys is untouched. A raw tab, U+00A0 and U+3000 are passed on, but the Windows and macOS tables do not know them as characters. The viewer sends `tab` by name, and that works.

**WebSocket input compared with WebRTC input** (not changed, except for the key rule):
- WebSocket lower-cases and trims the event type and the button, and refuses `back` and `forward`.
- WebSocket turns `win`, `super` and `cmd` into `meta`, removes doubles, and refuses unknown modifiers. WebRTC passes the names as sent.
- WebSocket does not copy `code`, `numLock`, `deltaX`, `seq`, `after`, `epoch` and `geoEpoch`. It refuses `input_reset` and a scroll with delta 0.
- Both have the same length limit for keys. WebSocket trims longer names, WebRTC does not.

**What the viewer does after a release.** It does not learn of it, and its own list still holds the key. A key that is no modifier comes again with the next key repeat, on Windows and macOS remotes. A modifier comes back only when it is pressed again. A late `key_up` is injected as one lone key-up; the key works normally afterwards (tested).

**A connection that hangs without closing.** The loss is noticed at the read deadline of 60 s, which each pong extends. Pings go out every 54 s. So the release comes roughly 6 to 60 s after the hang starts. The limits were not changed.

**Input under way at the loss.** Input still waiting in a queue is dropped. If an input was being handled, its session, and only that one, gets a second release when that input is through.

**Which losses count.** Every one, also a reconnect the agent forces itself. Not a failed dial and not `Stop`.

## Connections in the first 3 seconds after a server restart (worst case)

Take N agents, each with a live WebSocket desktop session, that lose the connection at the same moment without a drain hint. Every agent dials for the first time after a random 0.25 to 2 s, so all N first tries arrive within 2 s, evenly spread, at about 0.57 N per second. If the server answers, that is all: N connections. If every try fails at once, 44 % of the agents try a second time within the 3 s and 1 % a third time. That makes about 1.45 N tries in 3 s, never more than 3 per agent, and at most about 10 per agent in the whole 10 s. A server that announces the restart with a drain hint gets the ordinary spread instead, and one that answers 429 or 503 or sends `Retry-After` ends the quick tries of that agent. Agents without a live session keep the spread over 1 to 30 s, so N is the number of live sessions, not the size of the fleet.

## Lab: PR 1

Use a session over the WebSocket (WebRTC blocked or off).

| Device | Do | Must be seen |
|---|---|---|
| Windows | Open Notepad, Paste Text `a b  c` | `a b  c`, with one and then two spaces |
| Windows | Paste two lines with a tab in the first | Line break and tab arrive as before |
| Windows | Press and hold the space bar | Spaces appear, and stop on release |
| Linux (X11) | Open a text editor, Paste Text `a b  c` | `a b  c` |
| Linux (X11) | Type a sentence by hand | All spaces are there |
| macOS, if at hand | Paste Text `a b  c`, over the WebSocket and over WebRTC | `a b  c` both times |

## Lab: PR 2

Use a session over the WebSocket. "Cut" means: end the agent's connection on the server side (restart the API or the proxy), without stopping the agent.

| Device | Do | Must be seen |
|---|---|---|
| Windows | Hold Shift in the viewer, cut, then type on the device itself | Lower-case letters: Shift is up. Agent log: `command connection lost: released the held input…` with `released=1` |
| Windows | Drag a window with the left button, cut | The window is let go. `released=1` |
| Windows | Cut with the session open | Agent log: `connecting again quickly…` once, connected again within seconds. The session can continue |
| Windows | After that, press Shift + a, then a | `A`, then `a` |
| Windows | Keep the server down for a minute | Quick tries for about 10 s, then growing waits |
| Windows | Close the viewer, cut | No `connecting again quickly` line; ordinary wait |
| Windows | Session over WebRTC, cut | No quick reconnect, no release line |
| Linux (X11) | Hold Ctrl, cut, then type on the device itself | Plain letters: Ctrl is up. `released=1` |
| Linux (X11) | Hold the left button, cut | The button is up |
| Linux (X11) | Cut with the session open | Connected again within seconds; input works |

## Review

One in-session reviewer subagent per PR; summaries are posted on the PRs. `@strix-security review` is the last comment on both.

- PR 1: no bug, nothing blocking. The description now names the characters the tables do not know.
- PR 2, fixed: the second release went to all sessions, now only to the one concerned; the release waited for the write pump, now it does not; one test depended on timing; two comments were wrong.
- PR 2, left: see "Decisions for the owner".

## Checks

| Check | PR 1 | PR 2 |
|---|---|---|
| `go vet ./...` linux, darwin | clean | clean |
| `go vet ./...` windows | only `possible misuse of unsafe.Pointer`, in untouched files | the same; clean with `-unsafeptr=false` |
| `golangci-lint` (new from `main`) | 0 issues | 0 issues |
| race `internal/remote/desktop` | 1451 passed, 6 skipped | 1439 passed, 6 skipped |
| race `internal/heartbeat` | 4420 passed, 17 skipped, 3 failed | 4393 passed, 17 skipped, 2 failed |
| race `internal/websocket` | not touched | 708 passed |
| new tests, race, `-count=20` | passed | passed |
| `pnpm pre-pr` | 56 passed, 0 failed | 56 passed, 0 failed |
| API contract tests | 285 files, 9480 passed, 3 skipped | not repeated |

- Failed on both branches and, 5 of 5, on plain `main` in this environment: `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent`, `TestPrincipalClaimFromInstalledReceipt`. The cause was not looked into.
- The third failure for PR 1, `TestHandleNotifyUserUsesPreferredNotifySession`, timed out once and passed 5 of 5 alone. It did not fail in the PR 2 run.
- After the last merge of `main` into PR 1: full race run of `internal/remote/desktop` (1451 passed, 6 skipped) and the input tests of `internal/heartbeat` (58 passed) again. The full heartbeat run, lint and pre-pr were from before that merge.

### Seen red before the change

- PR 1: `TestTrimKeyName` (space, tab, no-break space). With the old line put back in the relay: `TestNormalizeDesktopInputEventKeyNames` and `TestPasteTextKeepsSpacesOverTheWebSocket`.
- PR 2, hooks in place and behaviour missing: `TestReconnectLoopAsksForTheQuickReturn`, `TestOnDisconnectedFiresOncePerLoss`, `TestOnDisconnectedReportsWhenTheInputIsThrough` (hung; now called `…ReportsTheInputUnderWay`), `TestReleaseHeldInputOfTwoSessions`, `TestLateKeyUpAfterAReleaseDoesNoHarm`, `TestReleaseHeldInputCountsWhatLanded`, `TestReleaseHeldInputDoesNotWaitForOthers`, `TestReleaseHeldInputRacesKeyDowns`, `TestConnectionLostRacesAKeyDownThatIsBeingHandled`, `TestConnectionLostReleasesBeforeTheInputIsThrough`, `TestDroppedConnectionReleasesKeysAndComesBackQuickly`. The hang ended the websocket run, so its later tests (`TestQuickWaits` and others) were seen red only through broken lines, below.
- The two tests added after the review were seen red with the reviewed behaviour put back (29 and 35 below).

### Lines broken one at a time

PR 1, 11 of 11 red:

| Broken | Red |
|---|---|
| 1, 2, 3, 4, 7, 8 (single-character rule, control characters, trimming) | `TestTrimKeyName`, `TestNormalizeDesktopInputEventKeyNames` |
| 5, 6 (single-character rule) | those two and `TestPasteTextKeepsSpacesOverTheWebSocket` |
| 9 (old relay line) | `TestNormalizeDesktopInputEventKeyNames`, `TestPasteTextKeepsSpacesOverTheWebSocket` |
| 10 (relay check) | `TestNormalizeDesktopInputEventKeyNames` |
| 11 (blank name on a mouse event) | not red at first; test added: `TestNormalizeDesktopInputEventRefusesABlankKeyOnAMouseEvent` |

The changed macOS line was not broken: its test needs macOS with cgo.

PR 2, 38 of 38 red. Numbers 14 to 17, 23 and 24 belong to lines that were rewritten after the review; 28 to 38 cover the new form.

| Broken | Red |
|---|---|
| 1 window opens on every loss; 2 window never opens again | `TestConnectionsThatDoNotLastShareOneWindow` |
| 3 drain hint ignored | `TestReconnectLoopKeepsTheDrainHintWithALiveSession`, `TestServerSaysNoKeepsTheOrdinaryWaits` |
| 4 close codes ignored; 5 refusal ignored; 6, 27 `Retry-After` ignored | `TestServerSaysNoKeepsTheOrdinaryWaits` |
| 7 first range for every try; 8 end of window ignored | `TestQuickWaits` and one more each |
| 9 step reset by a quick try; 10 loss not booked | `TestQuickWaits`, `TestQuickReturnEndsWithTheSession` and others |
| 11, 12 the agent's own close | `TestQuickReturnAfterALocalClose` |
| 13 quick without asking | `TestWaitsWithoutALiveSessionAreThePlainBackoff` and 4 more |
| 14 hook not called | `TestOnDisconnectedFiresOncePerLoss` |
| 15 waiting input kept; 16 handler not waited for | `TestOnDisconnectedReportsWhenTheInputIsThrough` |
| 17, 33 tunnel lanes ended too | `TestALostConnectionLeavesTunnelLanes` |
| 18 live set not published | `TestHasLiveSessionFollowsEveryChange` and 5 more |
| 19 readers wait for the lock; 20 sessions one after the other | `TestReleaseHeldInputDoesNotWaitForOthers` |
| 21 failed releases counted; 22 count lost | `TestReleaseHeldInputCountsWhatLanded` |
| 23, 34 no second release; 36 second release at once | `TestConnectionLostRacesAKeyDownThatIsBeingHandled`, `TestConnectionLostReleasesBeforeTheInputIsThrough` |
| 24, 37 first release waits for the input | `TestConnectionLostReleasesBeforeTheInputIsThrough` |
| 25 hook not wired | `TestDroppedConnectionReleasesKeysAndComesBackQuickly` |
| 26 question not wired | `TestSetWebSocketClientAsksForLiveStreams` |
| 28 hook not called; 30 hook also after Stop | `TestOnDisconnectedFiresOncePerLoss` |
| 29 hook after the write pump | `TestOnDisconnectedDoesNotWaitForTheWritePump` |
| 31 waiting input kept; 32 no session reported | `TestOnDisconnectedReportsTheInputUnderWay` |
| 35 second release for all sessions | `TestConnectionLostLeavesTheNewHoldsOfOtherSessions` |
| 38 release of one session finds none | `TestConnectionLostLeavesTheNewHoldsOfOtherSessions` and 2 more |

## Refused calls

None.

## Not verified

- Anything on a real Windows, macOS or Linux device, or against a real server that restarts. The lab tables are the open part.
- `input_darwin_space_test.go` was not run: it needs macOS with cgo. The macOS files were type-checked only.
- The whole API and web unit suites and the integration shards (left to CI, as the brief asks). The final CI result of both PRs.
- The answer of the security review.
- The viewer's behaviour after a loss was read in the code, not tried.

## Decisions for the owner

1. **HTTP refusals.** Every HTTP answer to a dial ends the quick tries, except 502 and 504 without `Retry-After`, which mean that the proxy found no server.
2. **Close codes.** Only 1000, 1001, 1006, 1011, 1012 and 4040 allow the quick tries. Everything else keeps the ordinary waits, also 1013, 4042 and codes the agent does not know.
3. **Short connections.** A connection that lasted under 30 s does not open a new 10-second window. If the link drops twice in that time, the second return is an ordinary one.
4. **The agent's own close** keeps its ordinary first wait, which is short already. Later tries are quick.
5. **1 to 3 s for further tries**, as the brief says, also where the ordinary first wait would be slightly shorter.
6. **Start of the 10 s.** They count from the moment the old connection is taken down. A write that hangs can delay that by up to its 10 s limit. The release does not wait for it.
7. **Same session, very slow input.** If an input hangs for longer than the reconnect, a key the same session pressed anew is released too.
8. **macOS.** The key lookup fix is part of PR 1, because the same trimming was there.
9. **Raw tab, no-break and ideographic space** are passed on but not mapped to a key.
10. **Agent stop.** The release belongs to a lost connection, not to `Stop`. Whether an ordinary agent stop should end these streams first is open.

One private note for the orchestrator: `agent/internal/remote/desktop/input_block.go`
