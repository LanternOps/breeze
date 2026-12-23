# Hand-off, round 2: browser desktop, input gate over a monitor switch

PR: #15148, https://github.com/LanternOps/breeze/pull/15148
Branch: `fix/browser-monitor-switch-gate`, final commit `93e24a1fe1bb2948383ac4ec1b7686d6fa8d74b4`. `main` had not moved since round 1, so there was nothing to merge. Not merged, no issue closed.

Only `packages/remote-desktop-ui` changed: `monitorSwitchHold.ts` (rewritten), one call each in `mediaGate.ts` and `DesktopViewer.tsx`, and the tests. The order in which the agent sends is in the hand-off of round 1.

## Point by point

**1. A switch that did not move the agent opens with the answer: done.** When every request has its answer and the agent never moved during the wait, input opens at once, with no frame. The two old tests changed. New: no frame at all for 60 s after the answer; the active monitor chosen twice; there and back, which opens neither between the answers nor on a frame of the monitor in the middle.

One case stays closed on purpose: after a switch that could not be proved (two monitors of one size, one early frame), choosing that monitor again does not open with the answer. The picture on the screen may still be that of the other monitor.

**2. `receiveTime` on another clock: done.** More than 10 s before the frame was shown counts as no time of arrival, and the 1 s rule applies. Tests: `receivedAt: 0` with steady frames, and a frame shown 9 s after it arrived, which still counts by its arrival.

**3. A clear choice ends a wait that could not end: done, but not with a fresh wait.** Two holes in the fresh wait:

- *The same monitor again.* With the monitor of the last answer as "from", choosing it again gives 0 moves and would open with the answer, although the picture was never proved. So the wait goes on, and only sizes decide.
- *A late answer to a request that was given up.* It looks like the answer to the new one. So all requests stay in one queue, in order. A late answer uses up its own request only.

What it does instead:

- Each size of a monitor the agent left counts as old for 1 s after it left. After that no old frame can still come, so the same size proves the new monitor. This closes the hole of the late frame of the monitor in the middle, and also lets the operator go back and forth between two monitors on a still screen.
- Sizes seen in frames before a request count too, not only announced ones. An unknown size counts as every size.
- Requests may be taken for dropped in two cases only: the operator chose again after the 5 s line and all that are left name the monitor of the answer; or there was an answer and then 10 s of silence.

**What stays open in point 3:** if one single switch takes the agent more than 10 s right after it answered another one, and the operator chooses again in that time, the late answer can be taken for the newer request. In the agent every path of a live session sends an answer, so 10 s of silence should not happen.

**4. The pull request text: done.** It now says that input can stay closed until the picture changes, and that a change in the agent follows that makes it send a frame. The sentence about a failed switch is corrected.

## Simulation

The rule was run against a small model of the agent: up to 5 requests, 5 monitors with 3 sizes, failed switches, late frames, exact and missing times of arrival, moving and still screens. 60,000 runs, with some switches of 5.5 to 8.5 s:

- Wrong openings: 0. The first version of this round had 450 in the same model, the second 205; both led to fixes.
- Still screen: when a run ended closed, choosing a monitor of another size opened with its one frame every time.
- 4 runs ended closed because the frames of the model ended before its last answer.

The model assumes that an old frame arrives less than 250 ms after the answer, and that frames are shown in order. It has no message about a desktop switch. It is not in the repository.

## Review summary

Review run: in-session reviewer subagent, on the first commit of this round. The rewrite after it was not reviewed again.

| Finding | Result |
|---|---|
| A late answer discarded the requests still queued | Fixed |
| Old sizes never expired: a dead end after there and back on a still screen | Fixed |
| A switch before the first frame was a dead end | Fixed |
| The answer of a request that was given up opened after 1 s | Fixed |
| A desktop-switch message looks like a failed switch | Needs the agent, see decision 1 |
| The agent gives no size, and the only frame comes within 250 ms: stays closed | Not changed, see "Not verified" |

## Checks

On the final commit:

| Check | Result |
|---|---|
| `packages/remote-desktop-ui`: `npx vitest run` | 84 files, 1869 passed |
| `apps/viewer`: `npx vitest run` | 11 files, 134 passed |
| `apps/web`: `npx vitest run src/components/remote src/lib/remoteDesktop` | 67 files, 1424 passed |
| `tsc --noEmit` in the package, the viewer and the web app | no errors |
| `pnpm build` in `apps/viewer` and `apps/web` | both build |

Before the second round, which changed only `packages/remote-desktop-ui`:

| Check | Result |
|---|---|
| `apps/web`: the two folders above with `src/locales src/lib/i18n src/lib/__tests__` | 169 files, 3226 passed, 1 todo |
| `apps/api`: `npx vitest run contract` | 285 files, 9480 passed, 3 skipped |
| `HEAVY_POOL=4 PRE_PR_JOBS=2 pnpm pre-pr` | 59 passed, 1 failed |

The one failure in `pre-pr` is the typecheck of `apps/api`: it was killed for lack of memory and gave no result. It is left to CI, as are the whole API unit suite, the whole web suite and the integration suites. This branch changes no file in `apps/api` or `agent/`.

Lines broken one at a time: 39 in the first round and 41 in the second, on the final code. Each turned at least one test red, some only after a test was added.

The contract tests and `pre-pr` were not run again in this round.

## Seen red

- 12 tests on the code of round 1.
- 5 tests of the review findings on the first commit of this round, and 1 for an answer just before the next choice.
- 1 test found a fault of its own: an answer without a size hid a size that was known. Fixed.

## Lines broken one at a time, on the final code

41 lines, all red. At most two failing tests are named per line.

1. monitorSwitchHold.ts: `if (!this.moved || (this.lastFrame` -> `if ((this.lastFrame`: 1 red
    - a switch that failed opens with an answer that gives no size, each time
2. monitorSwitchHold.ts: `if (!this.isLastAnswer(this.answer)) return;` -> (removed): 8 red
    - the active monitor chosen twice opens with the last answer only
    - of two switches a frame in the size of the second may be of the first
3. monitorSwitchHold.ts: `if (!answer || !this.isLastAnswer(answer)) return;` -> `if (!answer) return;`: 9 red
    - of two switches in quick succession only the last counts
    - there and back at once does not open between the answers, nor on a frame of the monitor in the middle
4. monitorSwitchHold.ts: `&& presentedAt - receivedAt <= MAX_SHOW_DELAY_MS` -> (removed): 1 red
    - steady frames whose arrival is far too early count by when they were shown
5. monitorSwitchHold.ts: `&& receivedAt <= presentedAt` -> (removed): 1 red
    - an arrival later than the frame was shown is no time of arrival
6. monitorSwitchHold.ts: `MAX_SHOW_DELAY_MS = 10_000` -> `MAX_SHOW_DELAY_MS = 5_000`: 1 red
    - a frame that was shown 9 s after it arrived still counts by its arrival
7. monitorSwitchHold.ts: `if (this.answeredAt !== null && now - this.answeredAt >= SWITCH_SILENCE_MS) this` -> (removed): 1 red
    - is no dead end when the agent dropped it and the next one failed
8. monitorSwitchHold.ts: `&& now - this.answeredAt >= SWITCH_SILENCE_MS` -> (removed): 1 red
    - an answer just before the next choice does not mean that the rest was dropped
9. monitorSwitchHold.ts: `this.mayBeDropped = this.requests.length > 0;` -> (removed): 2 red
    - an agent that never answers: a keyframe a second, a line after 5 s, and a way out
    - its answer after input opened is not taken for that to a later request
10. monitorSwitchHold.ts: `(this.mayBeDropped && this.requests.every` -> `(this.requests.every`: 1 red
    - the active monitor chosen twice opens with the last answer only
11. monitorSwitchHold.ts: `this.mayBeDropped && this.requests.every((r) => r.index === index)` -> `this.mayBeDropped`: 9 red
    - its late answer is not taken for the answer to the next one
    - its late failure does not open while the next one is on its way
12. monitorSwitchHold.ts: `seen: [...this.seen] });` -> `seen: [] });`: 12 red
    - sends 0 events between the request and the first new frame, whatever the operator does
    - a frame of the new size that was shown before the answer opens it with the answer
13. monitorSwitchHold.ts: `this.answeredAt = null;` -> (removed): 1 red
    - an answer from long before it does not mean that it was dropped
14. monitorSwitchHold.ts: `this.answeredAt = now;` -> (removed): 1 red
    - is no dead end when the agent dropped it and the next one failed
15. monitorSwitchHold.ts: `if (this.movesUnasked(msg)) this.waiting = true;` -> (removed): 2 red
    - an answer that comes after input opened closes it again
    - releases what is held when the agent moves to another monitor by itself
16. monitorSwitchHold.ts: `const request = this.requests.shift();` -> `const request = this.waiting ? this.requests.shift() : undef`: 1 red
    - its answer after input opened is used up when nothing was asked since
17. monitorSwitchHold.ts: `this.sizes = []; this.seen = [];` -> `this.seen = [];`: 1 red
    - there and back that proved nothing: the other monitor opens with its only frame
18. monitorSwitchHold.ts: `this.seen = []; this.moved` -> `this.moved`: 2 red
    - nor when the agent did not say how large it is
    - its answer after input opened is not taken for that to a later request
19. monitorSwitchHold.ts: `this.moved = true;` -> (removed): 32 red
    - sends 0 events between the request and the first new frame, whatever the operator does
    - a frame that arrived before the answer, or just after it, may be of the old monitor
20. monitorSwitchHold.ts: `this.answer = null; } if (size) this.sizes` -> `} if (size) this.sizes`: 2 red
    - of two switches in quick succession only the last counts
    - a late frame of the monitor in the middle proves nothing
21. monitorSwitchHold.ts: `at: this.answer?.at ?? now` -> `at: now`: 1 red
    - a second switch that fails does not start the time anew
22. monitorSwitchHold.ts: `if (!isSeen && !this.mayBeOld(frame)) this` -> `if (!isSeen) this`: 1 red
    - there and back that proved nothing: the other monitor opens with its only frame
23. monitorSwitchHold.ts: `this.sizes.push(size); if (this.answer)` -> `if (this.answer)`: 2 red
    - a frame of the size of the old monitor proves nothing when that size changed just before
    - nor when its size changed after its answer
24. monitorSwitchHold.ts: `if (this.answer) this.answer.size = size;` -> (removed): 1 red
    - a resolution change during the switch is no answer, and both holds end
25. monitorSwitchHold.ts: `(!size || sameSize(size, frame)) &&` -> `size && sameSize(size, frame) &&`: 3 red
    - nor when the agent did not say how large it is
    - a switch before the first frame has a size is no dead end
26. monitorSwitchHold.ts: `sameSize(size, frame)) && at < leftAt + SWITCH_SETTLE_SHOWN_MS` -> `sameSize(size, frame))`: 2 red
    - there and back that proved nothing: the other monitor opens with its only frame
    - a switch before the first frame has a size is no dead end
27. monitorSwitchHold.ts: `const { at } = arrival(frame); return this.old` -> `const at = frame.presentedAt; return this.old`: 2 red
    - a frame that was shown 9 s after it arrived still counts by its arrival
    - a frame that arrived just after the old monitor was left is not new because it was shown late
28. monitorSwitchHold.ts: `&& !this.mayBeOld(frame); }` -> `; }`: 24 red
    - a frame that arrived before the answer, or just after it, may be of the old monitor
    - without a time of arrival it waits until no old frame can still be shown
29. monitorSwitchHold.ts: `exact && !looksOld ?` -> `exact ?`: 2 red
    - a late frame in the size of the old monitor waits longer when another size was announced
    - there and back at once does not open between the answers, nor on a frame of the monitor in the middle
30. monitorSwitchHold.ts: `this.old = []; this.answer` -> `this.answer`: 1 red
    - its answer after input opened is not taken for that to a later request
31. monitorSwitchHold.ts: `this.moved = false;` -> (removed): 1 red
    - a switch that failed opens with an answer that gives no size, each time
32. monitorSwitchHold.ts: `this.seen = [sizeOf(frame)];` -> (removed): 12 red
    - sends 0 events between the request and the first new frame, whatever the operator does
    - a frame of the new size that was shown before the answer opens it with the answer
33. DesktopViewer.tsx: `mediaGate.requestSwitch(index)` -> `mediaGate.requestSwitch(0)`: 20 red
    - sends 0 events between the request and the first new frame, whatever the operator does
    - a frame of the new size that was shown before the answer opens it with the answer
34. monitorSwitchHold.ts: `if (!this.waiting) this.sizes = [];` -> (removed): 1 red
    - a size the old monitor had long ago proves nothing against the new one
35. monitorSwitchHold.ts: `this.sizes = size ? [size] : [];` -> (removed): 1 red
    - the size the agent gave last for the old monitor is an old one
36. monitorSwitchHold.ts: `if (left.length === 0 || skipped)` -> `if (skipped)`: 2 red
    - nor when the agent did not say how large it is
    - a switch before the first frame has a size is no dead end
37. monitorSwitchHold.ts: `if (left.length === 0 || skipped)` -> `if (left.length === 0)`: 1 red
    - a monitor that was never answered for may still send a frame
38. monitorSwitchHold.ts: `if (size) this.sizes.push(size); this.answer` -> `this.answer`: 6 red
    - of two switches a frame in the size of the second may be of the first
    - there and back at once does not open between the answers, nor on a frame of the monitor in the middle
39. monitorSwitchHold.ts: `const left: MaybeSize[] = [...this.sizes,` -> `const left: MaybeSize[] = [`: 8 red
    - a frame of the size of the old monitor proves nothing when that size changed just before
    - the size the agent gave last for the old monitor is an old one
40. monitorSwitchHold.ts: `...(request?.seen ?? this.seen)` -> `...(request?.seen ?? [])`: 1 red
    - a frame seen before the agent moved on by itself proves nothing
41. monitorSwitchHold.ts: `...(request?.seen ?? this.seen)` -> `...this.seen`: 3 red
    - a frame of the new size that was shown before the answer opens it with the answer
    - also when that frame came before the answer

## Refused calls

None.

## Not verified

- Nothing was run against a real agent, a real browser or two monitors.
- Whether 250 ms and 1 s are enough on a slow connection.
- Two monitors of one size on a still screen: input can stay closed until the picture changes. The same when the agent gives no size for a monitor and its only frame comes within 250 ms.
- That the agent never drops a request in a live session was read in the code, not tested.

## Decisions

1. **A desktop-switch message between a request and its answer** looks like a failed switch. Since point 1 it opens input at once, no longer with the next frame. The real answer closes it again. A `reason` on that message in the agent would end this; it could go into the agent change that follows.
2. **Point 3 without a fresh wait**, for the reasons above.
3. **The late answer to a request that was given up never opens input** while a request for another monitor is open. If the agent did drop one, the operator has to choose again after the line, at the latest after 10 s of silence.
4. **The text of the 5 s line** is unchanged. For two monitors of one size on a still screen it asks for something that does not help until the agent sends a frame.
5. The other decisions of round 1 stand, except 1 (now done).

## Lab run

| Point | Do | Must be seen |
|---|---|---|
| 1 | Switch to a second monitor of another size and keep clicking. Repeat 10 times. | No click lands on the new monitor before its picture is there. Clicks work once it is. |
| 1 | The same with two monitors of the same size and something moving on them. | The same. Input opens about a quarter of a second after the switch at the earliest. |
| 1 | Hold a key or mouse button, then switch. | The remote has released it. |
| 2 | Choose the monitor that is already active, also on Linux with a still screen. | Input is back with the answer, at once. No line after 5 s. |
| 2 | Choose monitor 2, then 1, quickly. | Input opens on monitor 1 only. |
| 2 | Linux, still screens of two sizes: 2, then 1 quickly; wait for the line if it comes; choose 2. | Input is back on monitor 2 with its picture. |
| 2 | Linux, two still screens of the same size: switch. | Input may stay closed until something moves on the screen. Known, until the agent sends a frame. |
| 2 | Pull the network during a switch. | The line after 5 s, or the reconnect. "End session" and the picker work. |
| 3 | Click once during a slow switch; then a quick switch without a click. | "One moment: the picture is changing. Click again." once; nothing for the second. |
| 4 | Block the clipboard for the page, then Ctrl+V and Paste Text. | "Nothing pasted — the browser does not allow this page to read the clipboard. Allow it with the icon next to the address, then try again." |
| 4 | Allow it, empty the clipboard, then both again. | Ctrl+V: the old text for an empty clipboard. Paste Text: no line, as before. |
| 5 | A fresh Firefox profile, connect at once. | If decoding fails, the card has the sentence about the video plugin. Not in Chrome or Edge. |
