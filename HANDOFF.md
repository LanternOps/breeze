# Hand-off: browser desktop, input gate over a monitor switch

PR: #15148, https://github.com/LanternOps/breeze/pull/15148
Branch: `fix/browser-monitor-switch-gate`. Not merged, no issue closed.

All four premises hold: `mediaGate.ts` closed the gate only for a new video track, `handleSwitchMonitor` only sent `switch_monitor`, `geometryHold.ts` does not hold a plain monitor switch, and `browserHost.ts` counts frames with `requestVideoFrameCallback`.

## In which order the agent sends

Read in `agent/internal/remote/desktop` (`session_control.go` `switchMonitor`, `session_capture.go`, `session_input.go`, the encoder files). Read, not measured.

`switchMonitor` runs on the control goroutine: it releases held input and moves the epochs, opens the new capturer (if that fails it sends `monitor_switched` with the OLD index and stops), forces a repaint, swaps the capturer, applies the input offset, reads the bounds, and sends `monitor_switched`.

The capture loop runs beside it, so there is no fixed order:

- **An old frame can leave after `monitor_switched`.** The DXGI loop sees the swap only at the start of its next turn. A frame being captured or encoded, or one the encoder still holds, goes out after the message. For two monitors of one size the encoder is not reset.
- **The first new frame can leave before `monitor_switched`.** The ticker loop (macOS, Linux, GDI) reads the capturer anew on each tick.
- Video (RTP) and messages (SCTP) have no common order on the way.
- `request_keyframe` only marks the next input as a keyframe. On a still screen it causes no frame.

So "a frame received after `monitor_switched`" does not prove a new picture.

## The rule in the browser (`monitorSwitchHold.ts`)

After every request has its answer, a frame opens input when one of these holds:

1. It has the announced size, the old monitor had other sizes, and there was exactly one move. It may have been shown before the answer.
2. It arrived (`receiveTime`) at least 250 ms after the answer.
3. It was shown at least 1000 ms after the answer. This is the rule without a plausible `receiveTime`, and for a frame that still has the old size although another size was announced.
4. The agent never moved (failed switch, same monitor): the next frame after the answer.

Rules 2 and 3 are careful, not a proof: a packet that is sent again on a slow link could complete an old frame later than that.

**What the agent would have to send for a proof (not built):** the RTP timestamp of the first frame of the new monitor, in `monitor_switched` or in a message right after that frame is written. It should also send one frame for `request_keyframe`, and after each switch, on a still screen.

**Ctrl+Alt+Del** is not sent during a switch and shows the line, like lock, the other special keys, "Release stuck keys" and clipboard sends. "Block remote input" still works.

## Lab run

| Point | Do | Must be seen |
|---|---|---|
| 1 | Switch to a second monitor of another size and keep clicking. Repeat 10 times. | No click lands on the new monitor before its picture is there. Clicks work once it is. |
| 1 | The same with two monitors of the same size. | The same. Input opens about a quarter of a second after the switch at the earliest. |
| 1 | Hold a key or mouse button, then switch. | The remote has released it. |
| 2 | Choose the monitor that is already active. | Input is back with the next frame. |
| 2 | Choose monitor 2, then 1, quickly. | Input opens on monitor 1 only. |
| 2 | Same-size monitors with nothing moving on them; also macOS and Linux. | Note whether input stays closed. After 5 s: "The picture did not change. Choose the monitor again." |
| 2 | Pull the network during a switch. | The line after 5 s, or the reconnect. "End session" and the picker work. |
| 3 | Click once during a slow switch; then a quick switch without a click. | "One moment: the picture is changing. Click again." once; nothing for the second. |
| 4 | Block the clipboard for the page, then Ctrl+V and Paste Text. | "Nothing pasted — the browser does not allow this page to read the clipboard. Allow it with the icon next to the address, then try again." |
| 4 | Allow it, empty the clipboard, then both again. | Ctrl+V: the old text for an empty clipboard. Paste Text: no line, as before. |
| 5 | A fresh Firefox profile, connect at once. | If decoding fails, the card has the sentence about the video plugin. Not in Chrome or Edge. |

## Review summary

Review run: in-session reviewer subagent. It reviewed the first commit. The fixes after it were not reviewed again; each has a test that was seen red.

| Finding | Result |
|---|---|
| A clipboard read that began before the switch was still sent during it | Fixed, for Ctrl+V and "Send clipboard", also between the pieces of a large one |
| An empty clipboard could be called refused when only the image read was refused | Fixed |
| A late frame with the old size opened input after 250 ms | Now 1000 ms |
| On a still screen the gate may stay closed | Not changed, see decisions 1 and 2 |
| A desktop-switch message is taken as the answer | Not changed, see decision 3 |
| Retransmitted old frame after 250 ms | Not changed, needs the agent |
| The poll without frame callbacks may take a frozen stream for a new frame | Not changed; only for browsers whose frame callback never fires |
| The 5 s line replaces another notice | Not changed, on purpose |

It found no change in what the native viewer sends.

## Checks

| Check | Result |
|---|---|
| `packages/remote-desktop-ui`: `npx vitest run` | 84 files, 1838 passed |
| `apps/viewer`: `npx vitest run` | 11 files, 134 passed |
| `apps/web`: `npx vitest run src/components/remote src/lib/remoteDesktop src/locales src/lib/i18n src/lib/__tests__` | 169 files, 3226 passed, 1 todo (after the last merge of `main`) |
| `tsc --noEmit` in the package, the viewer and the web app | no errors |
| `pnpm build` in `apps/viewer` and `apps/web` | both build |
| `apps/api`: `npx vitest run contract` | 285 files, 9480 passed, 3 skipped (before the last merge of `main`) |
| `HEAVY_POOL=4 PRE_PR_JOBS=2 pnpm pre-pr` | 59 passed, 1 failed (before the last merge of `main`) |

The one failure in `pre-pr` is the typecheck of `apps/api`: it was killed for lack of memory and gave no result. It is left to CI, as are the whole API unit suite, the whole web suite and the integration suites. This branch changes no file in `apps/api` or `agent/`.

The package suite ran on the final code of the package. The merge of `main` after it changed nothing in `packages/remote-desktop-ui` or `apps/viewer`. The two builds, the contract tests and `pre-pr` ran before that merge.

## Seen red

- Component tests before the implementation: all 35 failed because the hook was missing. A temporary copy that tolerates the missing hook: 24 failed, 11 passed. The native-host test passed on the old code.
- Web tests before the implementation: 14 failed.
- After the review: 5 new tests failed first. Without the clipboard fix both clipboard tests fail; one shows `clipboard:text` in the list of what was sent.
- Two existing tests failed after the clipboard fix and were changed. One matches the source text of the paste call. The other expected a clipboard to be sent although its keystroke had been cancelled by a new video track; now neither is sent.

## Lines broken one at a time

39 lines. Five survived at first (3, 8, 13, 14, 15 in the first list); tests were added and all five are red now (1 to 5 in the second list). At most three failing tests are named per line. The second list ran on the final code, the first on the first commit.

First list:

1. DesktopViewer.tsx: `if (host.media) mediaGate.requestSwitch();` -> (removed): 12 red
    - sends 0 events between the request and the first new frame, whatever the operator does
    - releases what is held before it asks, and does not send its release again
    - a paste that is under way is cut off and says so
2. DesktopViewer.tsx: `if (host.media) mediaGate.requestSwitch();` -> `mediaGate.requestSwitch();`: 1 red
    - the native viewer, a host without media, sends during a switch exactly what it sent before
3. DesktopViewer.tsx: `if (host.media && isCurrentChannel()) mediaGate` -> `if (host.media) mediaGate`: 0 red  <<< SURVIVED
4. DesktopViewer.tsx: `&& !mediaGate.isSwitching()) startHold()` -> `) startHold()`: 2 red
    - a click gets the line, once per hold
    - a key gets the line, once per hold
5. mediaGate.ts: `requestSwitch(): void {     this.close();` -> `requestSwitch(): void {`: 2 red
    - releases what is held before it asks, and does not send its release again
    - a paste that is under way is cut off and says so
6. mediaGate.ts: `this.hold.onRequest(this.stalled)` -> `this.hold.onRequest(false)`: 1 red
    - an agent that never answers: a keyframe a second, a line after 5 s, and a way out
7. mediaGate.ts: `if (document.hidden) return;` -> (removed): 1 red
    - a hidden tab asks for nothing and does not count the time
8. mediaGate.ts: `this.close();       this.startSwitchClock();` -> `this.startSwitchClock();`: 0 red  <<< SURVIVED
9. mediaGate.ts: `if (this.current?.channel === peer.controlChannel) this.dropTrack();     else th` -> `this.detach();`: 2 red
    - a new track of the same connection does not end the wait
    - a track that is no longer the current one cannot open it
10. mediaGate.ts: `if (isCurrent()) this.duringSwitch` -> `this.duringSwitch`: 1 red
    - a track that is no longer the current one cannot open it
11. mediaGate.ts: `this.stopSwitchClock();     this.hold = new` -> `this.hold = new`: 1 red
    - a switch during a reconnect ends with the old connection; the new one opens as always
12. mediaGate.ts: `this.current?.requestKeyframe();` -> (removed): 2 red
    - a hidden tab asks for nothing and does not count the time
    - an agent that never answers: a keyframe a second, a line after 5 s, and a way out
13. monitorSwitchHold.ts: `if (msg.reason !== undefined) {` -> `if (false) {`: 0 red  <<< SURVIVED
14. monitorSwitchHold.ts: `unanswered === 0 && moves === 1 &&` -> `unanswered === 0 &&`: 0 red  <<< SURVIVED
15. monitorSwitchHold.ts: `unanswered === 0 && moves === 1` -> `moves === 1`: 0 red  <<< SURVIVED
16. monitorSwitchHold.ts: `if (!wait?.answer || wait.unanswered > 0) return;` -> `if (!wait?.answer) return;`: 1 red
    - of two switches in quick succession only the last counts
17. monitorSwitchHold.ts: `wait.moves === 0 ||` -> (removed): 3 red
    - a switch that failed opens on the next frame of the old monitor
    - the same monitor chosen again waits for the answer and the next frame
    - an answer that comes after input opened closes it again
18. monitorSwitchHold.ts: `answeredAt + SWITCH_SETTLE_MS` -> `answeredAt`: 7 red
    - sends 0 events between the request and the first new frame, whatever the operator does
    - a frame that arrived before the answer, or just after it, may be of the old monitor
    - a frame of the size of the old monitor proves nothing when that size changed just before
19. monitorSwitchHold.ts: `answeredAt + SWITCH_SETTLE_SHOWN_MS` -> `answeredAt`: 2 red
    - without a time of arrival it waits until no old frame can still be shown
    - an arrival later than the frame was shown is no time of arrival
20. monitorSwitchHold.ts: `&& receivedAt <= presentedAt` -> (removed): 1 red
    - an arrival later than the frame was shown is no time of arrival
21. monitorSwitchHold.ts: `a.width >> 1 === b.width >> 1` -> `a.width === b.width`: 1 red
    - takes the stream size rounded down to even as the announced one
22. monitorSwitchHold.ts: `[this.lastFrame, this.announced]` -> `[this.lastFrame]`: 1 red
    - a frame of the size of the old monitor proves nothing when that size changed just before
23. monitorSwitchHold.ts: `if (this.lastFrame && this.hasNewSize(this.lastFrame, wait)) this.finish(wait);` -> (removed): 1 red
    - a frame of the new size that was shown before the answer opens it with the answer
24. browserHost.ts: `presentedAt: since` -> `presentedAt: lookedAt`: 1 red
    - without frame callbacks a frame is as old as the last look, and a still picture is no new frame
25. browserHost.ts: `if (callbacksWork || !moved` -> `if (!moved`: 1 red
    - where frame callbacks work, a picture that stands still is never passed on again
26. browserHost.ts: `receivedAt: receiveTime` -> `receivedAt: undefined`: 1 red
    - passes every frame on with its size and when it arrived
27. browserHost.ts: `=== 'NotAllowedError') return true` -> `return false`: 2 red
    - is a refusal when the browser does not allow it
    - is still a refusal when the prompt of the browser has the focus
28. mediaWatchdog.ts: the height check removed: 2 red
    - a frame of 1920 x 15 is no picture: it opens nothing and the limits go on
    - a first frame of 2 x 2 pixels opens nothing; the next real one does
29. UnsupportedBrowserCard.tsx: `variant === 'decode' && pluginMayBeLoading` -> `variant === 'decode'`: 1 red
    - engine chromium, media end decode: the video plugin is mentioned: false
30. clipboardSync.ts: `reason: refused ? 'refused' : 'unreadable'` -> `reason: 'unreadable'`: 2 red
    - reports a refusal of the browser, but not when one kind could be read
    - Ctrl+V with a clipboard that is refused
31. DesktopViewer.tsx: the refusal line of Paste Text removed: 1 red
    - Paste Text says so

Second list:

1. DesktopViewer.tsx: `isCurrentChannel()` removed: 1 red
    - a late answer on the old connection does not close the new one
2. mediaGate.ts: `this.close()` removed for a move nobody asked for: 1 red
    - releases what is held when the agent moves to another monitor by itself
3. monitorSwitchHold.ts: `if (msg.reason !== undefined) {` -> `if (false) {`: 1 red
    - the old monitor moving during the switch is no answer
4. monitorSwitchHold.ts: `moves === 1` removed: 1 red
    - of two switches a frame in the size of the second may be of the first
5. monitorSwitchHold.ts: `unanswered === 0` removed: 1 red
    - of two switches a frame in the size of the second may be of the first
6. monitorSwitchHold.ts: `!looksOld` removed: 1 red
    - a late frame in the size of the old monitor waits longer when another size was announced
7. clipboardSync.ts: `if (!maySend()) return 'stopped'` removed: 2 red
    - Ctrl+V / Send clipboard does not send a clipboard that was read before the switch
8. clipboardSync.ts: the same check between two pieces removed: 1 red
    - stops between two chunks once the content may not be sent any more
9. clipboardSync.ts: `onRefused?.()` removed: 2 red
    - reports a refusal of the browser, but not when one kind could be read
    - Ctrl+V with a clipboard that is refused
10. DesktopViewer.tsx: `sendLocalClipboard(...)` without the check: 1 red
    - Send clipboard does not send a clipboard that was read before the switch
11. DesktopViewer.tsx: `pasteTransaction(dispatchPaste)` without the check: 1 red
    - Ctrl+V does not send a clipboard that was read before the switch
12. DesktopViewer.tsx: the line for a stopped paste removed: 1 red (the same test)
13. DesktopViewer.tsx: the line for a stopped "Send clipboard" removed: 1 red
    - Send clipboard does not send a clipboard that was read before the switch

## Refused calls

None. The pull request and both comments were accepted at the first try.

## Not verified

- Nothing was run against a real agent, a real browser or two monitors.
- The agent order was read in the code, not measured.
- Whether 250 ms and 1000 ms are enough on a slow connection.
- Which browsers give no `receiveTime`, and what each shows for a blocked clipboard.
- The translations are machine-made.

## Decisions for the owner

1. **A failed switch, or the active monitor chosen again, on a still screen.** It waits for the next frame, as the brief says, and a still screen may send none. Option: open with the answer, because the picture is already right.
2. **Two monitors of one size on a still screen** can stay closed until the picture changes, and choosing again may not help. Needs the agent to send the RTP timestamp and one frame.
3. **A desktop-switch message between request and answer** looks like a failed switch, so input can open on the old picture until the real answer closes it. A `reason` on that message in the agent would end this.
4. **Ctrl+Alt+Del and clipboard sends** are held during the switch.
5. **The 5 s line** also shows in view-only mode.
6. **A paste cancelled by a new video track** no longer sends its clipboard. This is new behaviour outside a monitor switch, only in the browser.
7. **The two new texts of the shared component** are in its English catalog only: the browser host passes no translations to it, so every text beside them is English too. The decode sentence is in all 8 languages.
8. **es-419** uses the informal voice of the sentence next to it, though the terminology file asks for `usted`.
