# Handoff: wave #12358 (W5b), viewer hooks for a browser host

- PR: https://github.com/LanternOps/breeze/pull/14977 (open, not merged; base `main`)
- Branch: `feature/12350-browser-remote-desktop/wave-12358`, tip `2283dd6a80`. `main` had not moved at the last push.
- Commits: Task 2, Task 3 (the plan's messages), then one fix commit from the review.
- **Hold the merge until the native smoke has passed on Windows and macOS.**

## Answers the brief asked for

- **Premise:** held. The three prerequisite commits are on `main`.
- **Does a new object per render re-run an effect?** No. `sessionTargetOf` keeps one object for as long as `connection` names the same session. Tested for both kinds, and in `App.host.test.tsx` for the native viewer.
- **Native viewer unchanged?** The Tauri host passes none of the new members, and each hook has a parity test. Only automated evidence so far.
- **Teardown once, in order?** Yes, for a lifecycle event, a terminal media failure, Disconnect, a closing window and an unmount: releases, End, `sessionEnd.disarm`, peer close.
- **After a teardown:** no reconnect, no timer left, no input sent. Tested with fake timers.
- **Input gate:** closed on every new track for keyboard, pointer, wheel, paste, composition, Send Keys, Ctrl+Alt+Del and lock; also for Release stuck keys and Send clipboard to remote.
- **Viewer build:** CSS byte-identical, same chunk list. `index` JS 375263 to 381164 bytes, `vncClipboard` 31076 to 31118 (it holds the shared WebRTC module), all others the same size.

## Checks

| Check | Result |
|---|---|
| `packages/remote-desktop-ui` `npx vitest run` | 68 files, 1070 passed (`main`: 66 / 1011) |
| `apps/viewer` `npx vitest run` | 11 files, 130 passed (`main`: 11 / 129) |
| `npx tsc --noEmit`, both packages | clean |
| `vite build` of the viewer, `main` and branch | both built |
| `pnpm pre-pr` | 59 passed, 1 failed: the `@breeze/api` typecheck was killed for lack of memory, with no type error printed. Left to CI. |

The `pre-pr` contract tests ran before the last commit, which only touches `packages/remote-desktop-ui/src/components`. Its typechecks ran on the last commit.

## Seen red

- Task 2: 27 of 27 without the prop; then 20 of 27 with only the prop adapted. The 7 that passed are the six native-parity cases and the one that passes the target session on.
- Task 3: 21 failed before the implementation. The parity cases and the `isTrusted` positive control passed.
- Review fixes: 5 new tests red before the fix. The Ctrl+V test did not go red at first because it did not wait long enough; it was corrected and then seen red with the fix taken out. The two "detaches the media hook" cases cover behaviour that was already there.
- Guards removed one at a time from the finished gate: nine of ten turned a test red. The tenth, in `sendInputFn`, is a second check behind `getInputSender`.

## Review

One in-session reviewer subagent. Six findings: five fixed, one left as decision 1 below. Summary is on the PR.

## Refused calls

None. One deviation: a footer is added automatically to everything posted from here. So the Strix comment is `@strix-security review` plus that footer, not that text alone, and the last lines of the PR body were replaced by it. If the Strix review did not start, post the comment again by hand.

## Not verified

- Native smoke on Windows and macOS (checklist in the PR).
- The hooks in a real browser, and trusted events in one. Tests use stubbed transports and replace the `isTrusted` check for the positive control.
- `@breeze/api` typecheck, whole API and web unit suites, integration suites: left to CI. CI results were not watched.
- No test of its own: detaching the media hook on a session switch or after a peer that never connected; ending a session granted late by the switch from VNC to WebRTC; a VNC deep link torn down during its exchange.

## Decisions for the owner

1. **`authorized` has no OS type or preview features** (as the plan specifies). For such a session the remote OS is unknown: no key-repeat forwarding, default Cmd/Ctrl mapping and key names, the default Send Keys menu, no monitor picker. Recommendation: add an optional `osType` (and `previewFeatures`) before W5c uses it.
2. **A monitor switch does not close the gate.** The plan lists it as a new track, but the agent keeps the same track, so input stays open. Only a really new track closes it.
3. **`dropUntrustedInput` also drops scripted clicks on the toolbar and the cards.** The plan names keyboard, pointer, wheel and paste. Assistive tools or extensions that click by script are affected too.
4. **End is sent before the peer closes**, as Disconnect does today, and waits at most 2 seconds. The ended card and `onEnded` do not wait for it.
5. **A closing window makes the component send End** when the host has `lifecycle` or `media`. W5c must report it from `pagehide`, not `beforeunload`; an End of its own from the page would be a duplicate.
6. **Retry stays on the error card** of a WebRTC-only host and uses WebRTC only. The ended card has no Retry.
7. **Source-text guards retargeted:** three in `DesktopViewer.sessionEnd.test.ts` now read `tearDown`, where the hang-up sequence moved.
