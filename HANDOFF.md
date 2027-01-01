| Point | Result | What it is now |
|---|---|---|
| 2 after a lost line the viewer comes back to the wrong user | fixed now | The viewer asks for the chosen user again and compares the list of the computer with it. Until the user is confirmed, no key, click, paste or clipboard goes out. If the user is gone, is somebody else, or the computer stays silent for 5 s: a card says so, the picker shows nobody, and input waits for a choice or for "Continue with this picture". A refusal names the user and the reason. |
| 7 no time, no way out, no "End session" | fixed now | The card shows the time and "Cancel" while it connects and while the person is asked, also after a lost line. "End session" is in the program's bar and asks only while a paste or a clipboard transfer runs. |
| 9 quality numbers that are not used | fixed now (client half) | "Automatic" until something is chosen; a chosen limit goes to every new connection. What the agent does by itself is under "Lines for files of others". |
| 12 "Restored previous session" is never on the screen | fixed now | It is a message that stays until it is closed, and it comes only once the user before is back. |
| 15 the bar cannot wrap, messages are cut and gone | fixed now | The bar wraps, its menus stay in the window, the program's window is at least 640 x 400. Messages lie over the picture, are never cut, stay at least 6 s (longer for a long text), and important ones stay until they are closed. |
| 20 an expired VNC link does not say so | fixed now | The card says "Invalid or expired VNC connect code" and what to do. |
| 21 the screen and the block change without a word | fixed now | The chosen screen is asked for again; if it is gone or refused, a message says so. A second message says that the remote keyboard and mouse are not blocked any more. |
| 22 states are not announced | fixed now | One live region says each state; the screen buttons have `aria-pressed`; a card takes the focus only when the picture had it. |

Nothing was fixed already, and nothing was left out.

Branch: `fix/viewer-comes-back-the-same`. No pull request is open.

## Deviations

1. **Input is held on every connection that asked for a user**, not only after a loss: also after a change of the user and for a link that names one. The agent takes another session without saying so in those cases too.
2. **A picture that was only accepted is not remembered as a user.** After the next loss input waits again and the card asks again, because the agent may take somebody else.
3. **A session in which nobody was ever chosen is not checked.** The agent does not say which session it attached to, so the viewer has nothing to compare. See "Lines for files of others", 1.
4. **Over WebSocket** no user can be asked for. If one was chosen or named by the link, input waits until the operator accepts the picture.
5. **After a refusal no other user can be chosen in the same window**: the API marks the session as failed. The card says why; a new start is needed.
6. **"Automatic" cannot be chosen again during a session.** The agent ignores a limit of 0. Reopening the viewer gives it back.
7. **60 is no longer in the list of frame rates**: the agent takes 1 to 30 over WebSocket and ignored 60.
8. **"End session" is only in the program.** The browser page has its own button, always visible.
9. A paste that began before a loss or a change of the picture is always stopped, and the message says so.
10. `menuInWindow.ts` is new: without it the menus of a wrapped bar open outside a narrow window. `ClipboardChip.tsx` and `KeyboardModeControl.tsx` are unchanged; below 768 px their menus open at the edge of the bar.
11. **In the browser the page has a live region of its own**, which says connecting, connected, a problem and the end. There the viewer says only what the page does not know: asking the person, a lost line, a change of the user, and being back. Its region has `aria-live` and no `role="status"`.
12. The hidden live region is excluded from `getByText` in the shared test harness, because a card shows the same words.

## Checks

All on the final code, commit `330ea2a427`.

| Check | Result |
|---|---|
| `packages/remote-desktop-ui`, all tests | 90 of 90 files, 2073 tests passed (before the work: 86 files, 1926 tests) |
| `packages/remote-desktop-ui`, type check | passed |
| `apps/viewer`, all tests | 11 of 11 files, 140 tests passed |
| `apps/viewer`, type check | passed |
| `apps/web`, the tests of remote access (`src/components/remote`, `src/lib/remoteDesktop`, `remoteDesktopImports`) | 69 of 69 files, 1515 tests passed; the other web tests were not run |
| `pnpm pre-pr` | 64 passed, 0 failed, 0 skipped |
| `apps/viewer/src-tauri` | **not compiled**: the system library WebKitGTK is not on this machine. The one new call, `min_inner_size(f64, f64)`, was checked against the source of the locked Tauri version. |

The web tests found two mistakes of this work late, both fixed: a helper moved out of the toolbar file, and the page and the viewer said the same state twice.

## What was seen red

- `DesktopViewer.bringBack.test.tsx` on the code before: 28 of 31 failed. No user asked for after a loss, keys reached the new connection, no message region, 60 as the frame rate nobody chose. The other 3 describe behaviour that had to stay.
- `DesktopViewer.states.test.tsx` before its code: 19 failed. No Cancel, no time, no "End session", no live region, no text for the expired VNC link. The test for `aria-pressed` was written after that part.
- After the review: 9 new tests failed before the fixes. The test that "End session" stops a running paste was checked by taking the fix out: 104 messages instead of 19.
- `bringBack.test.ts` (the first 36 tests) was written together with its class, so it was not seen red by itself.

The reviewer found 8 defects; all 8 are fixed. Number 8 (messages over the button of the card) was read from the styles, not seen; the card is at the bottom of the picture now.

## To look at in a browser

Seen in Chromium at 1280, 800 and 640 px with made-up data: the bar, its menus, the messages and the cards, before the card about the user moved to the bottom. Not seen with a real session:

1. Browser viewer, a Windows device with two signed-in users. Choose the second one, cut the network of the browser for 10 s. Expected: the same user in the picker, and typing works again.
2. The same, but sign that user out while the network is cut. Expected: the card "This may be another user", nothing chosen in the picker, a key says that nothing is sent. "Continue with this picture" gives the keyboard back. Cut the network again: the card comes again.
3. A device with two screens. Choose screen 2, cut the network. Expected: screen 2 is shown again and its button is pressed.
4. Make the browser window 640 px wide. Expected: the bar wraps and every menu can be read.
5. With a screen reader: connect, cut the network, let it come back, end it. Expected: each state is read once.

## To try on a real computer

Windows, the Breeze Viewer:
1. Two signed-in users, one of them over RDP. Steps 1 and 2 above with the program.
2. Choose a user without a running helper. Expected: "Failed to switch to ... Restored previous session." stays until it is closed, and the picker shows the user before.
3. Turn on "Block remote input", cut the network for 10 s. Expected: a message that the block is off; the remote keyboard works.
4. Open a UAC prompt, and click another screen while it is open. Then cut the network. Expected: the last chosen screen comes back.
5. Policy "ask the person": connect and wait. Expected: the time counts, "Cancel" closes the window, and the prompt on the device goes or has no effect.
6. Paste a long text and click "End session". Expected: the question; "Keep the session" goes on with the paste.
7. Make the window as small as it goes. Expected: 640 x 400, the bar wraps.

Mac, the Breeze Viewer:
8. Steps 5 to 7.
9. Open a VNC link a second time after it was used. Expected: the card says that the code is invalid or expired.
10. Connect to a Mac over VNC after "Block remote input" was on. Expected: the message that the block is off.

## Decisions for the owner

1. **Should input also wait when nobody was ever chosen?** Recommended: no, not in the viewer; let the agent name the session it shows (next part, 1). A question after every short loss would teach people to click it away.
2. **Is 5 s right for a computer that does not answer?** Recommended: yes. A late answer still clears the card.
3. **Should "Automatic" be a choice again during a session?** Recommended: yes, once the agent takes 0 as "automatic" (next part, 2).

## Lines for files of others

1. **Agent, the answer to `list_sessions`** (`agent/internal/remote/desktop/`): add the session that is shown, for example `"attachedSessionId": 2`. The viewer can then check every connection, and name the real user on the card.
2. **Agent, `set_bitrate`**: take `value: 0` as "automatic" and answer with the limit that is used. Today a value of 0 or less is ignored and nothing is answered.
3. **Agent, what it changes by itself during a session**: it caps a chosen limit at its own maximum for the resolution (8, 30 or 50 Mbps), and sets the maximum again when it goes back to the hardware encoder (`session_encoder_restore.go`, also `session_capture.go`). A limit chosen in the viewer can be lost then. The viewer is not told, so it cannot send it again.
4. **Agent, `monitor_switched`**: the message at the change to or from the secure desktop has no `reason` when the size stays the same (`session_capture.go`, the two calls of `announceCurrentMonitor`), so it looks like the answer to a click. Give it one. The viewer corrects itself meanwhile.
5. **API**: a refused start marks the whole remote session as failed. If that were only the attempt, another user could be chosen at once.
6. **`apps/docs/src/content/docs/features/remote-access.mdx`**
   - After "Click a session to switch to it — there is no need to disconnect and reconnect.": "After a lost connection the viewer goes back to the same user. If that user is no longer signed in, it says so, and your keyboard and mouse are not sent until you choose a user or continue with the picture."
   - After the paragraph about the numbered display buttons: "After a lost connection the viewer shows the display you chose again, or says that it is not there any more."
   - Under "Adaptive Bitrate": "The **Quality** menu shows **Automatic** until you set a limit. A limit you set is used again after each reconnect."
   - At "Block remote input": "The block ends when the connection is lost. The viewer says so; turn it on again if you need it."
   - After the list of the **More options** menu: "**End session** in the toolbar ends the session. It asks first only while a paste or a clipboard transfer is running."

## Release note

**Remote desktop comes back the way you left it.** After a lost connection the viewer returns to the same user and the same screen. If that user is no longer signed in, it says so and sends nothing until you choose. The viewer now shows how long it has been waiting for the person at the device, has Cancel and End session buttons, keeps important messages until you close them, and fits a small window. Screen readers hear each change of the connection.

## Pull request text

fix(viewer): come back to the same user and screen after a lost line, and say what is going on

## Summary

- After a lost line the viewer asks for the same Windows user and screen. Until the computer confirms the user, no input is sent. If the user is gone, a card says so and the technician decides.
- Time, Cancel and "End session"; the reason of an expired VNC link; messages that stay until they are closed; "Automatic" until a limit is chosen.
- The bar wraps, its menus stay in the window, the window has a smallest size, and one live region says each state.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** remote desktop viewer, in the program and in the browser

## Type of Change

- [x] Bug fix
- [ ] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [x] Existing tests pass (viewer package, viewer program, and the web tests that use the package)
- [x] Added new tests
- [ ] Manual testing: the layout was looked at in Chromium at 640, 800 and 1280 px; not tried with a real session

`bringBack.ts` is the one place that holds what a new connection must bring back, with a test for each item and for two losses in a row.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included

## Round 2

This part replaces what the text above says about the same things. Branch `fix/viewer-comes-back-the-same`, commit `103714395b`. No pull request is open.

### Done

| Point | What it is now |
|---|---|
| 1 typing while the line is lost can end the session | While the viewer reconnects, the picture keeps the focus and swallows every key, also Tab; the live region speaks. The same holds while the viewer changes the transport (for example to VNC by itself), which had the same fault: the card "Connecting" has Cancel too. If the picture that had the focus is replaced, Tab goes nowhere. |
| 1 cards that need a decision | The card about the user leaves the focus in the picture, so no key can answer it, also after a pause. The cards at the end (error, session ended) take the focus on the card itself, and ignore keys until nothing was typed for 1 s. After that Tab reaches the button. |
| 2 the text | "The session of {name} is not there any more. Your keyboard and mouse are not sent." |
| 3 "Copy remote clipboard" while input is held | It has the same check as sending. A click says "Nothing is copied until it is clear whose screen this is." The button "Copy here" beside the clipboard goes the same way. |
| 3, found on the way | The viewer could also copy **by itself**: a key or Ctrl+C up to 2 s before the loss counted as a reason to take over the clipboard of the new connection, before the user was confirmed. It does not count any more while input is held. |

What this means for the keyboard: while the viewer reconnects, and on the card about the user, the button is reached with the mouse, not with Tab. This is the price of "no key answers it". The toolbar works with the keyboard for somebody who is in it.

### Seen red

- On the cards as they were: the typed keys **ended the session** during a loss and during a change to VNC, and closed the viewer at the end of a session. With the picture replaced, they moved the focus into the bar.
- On the clipboard as it was: the text of the unconfirmed user was written to the local clipboard, before any click.
- Not red: the test that a name, Tab, a password and Enter answer no card about the user. That card never took the focus; the test keeps it so.

Each sequence has letters, Tab, Enter, Space and Escape. The tests copy what a browser does with Tab, Enter and Space. The cards alone were also tried in Chromium with real key presses: nothing was pressed while the viewer reconnects, and the button of the last card was reached only after a pause.

### Corrections of the texts above

- **Point 2 of the table**: the viewer comes back to the same user when a user was **chosen** (in the list, or by the link). Without a choice the device decides, as before.
- **Deviation 2**: a picture that was only accepted is not remembered as a user. Over WebRTC the card comes again after the next loss. Over WebSocket it does not: after "Continue" the next reconnect does not ask again, because that agent always shows the session it runs in.
- **Point 7 of the table**: in the browser the card "Connecting" of the viewer has Cancel and the time too, beside the page's own button "End session".
- **"To look at in a browser", step 2**: the card says "This may be another user" and "The session of ... is not there any more."
- **"To try on a real computer", step 2**: choose a user without a running helper. Expected: the API has ended the session with the refusal (deviation 5), so the viewer says "Failed to switch to ... and could not restore previous session", and then the card of the end comes. A new start is needed.
- **New step for a real computer (Windows and Mac)**: type a name, Tab, a password and Enter, and cut the network in the middle. Expected: the session goes on, no button is pressed, and nothing of it arrives at the computer after the line is back until it is typed again.

### Checks

On commit `103714395b`.

| Check | Result |
|---|---|
| `packages/remote-desktop-ui`, all tests | 90 of 90 files, 2081 tests passed |
| `packages/remote-desktop-ui`, type check | passed |
| `apps/viewer`, all tests | 11 of 11 files, 140 tests passed |
| `apps/web`, the tests of remote access | 69 of 69 files, 1515 tests passed |
| `pnpm pre-pr` | 64 passed, 0 failed, 0 skipped |

After the runs of `apps/viewer` and `apps/web` only one test file of the package changed. The Rust change of round 1 is still not compiled.

### Release note

**Remote desktop comes back to the user you chose.** If you chose a user or a screen, the viewer returns to them after a lost connection. If that session is no longer there, the viewer says so and sends nothing until you choose. If you chose nobody, the device decides which session you see, as before. Keys you type while the connection is lost no longer press a button in the viewer. The viewer now shows how long it has been waiting for the person at the device, has Cancel and End session buttons, keeps important messages until you close them, and fits a small window. Screen readers hear each change of the connection.

### Pull request text

fix(viewer): come back to the chosen user and screen after a lost line, and say what is going on

## Summary

- When a user was chosen, the viewer asks for that Windows user again after a lost line, and for the chosen screen. Until the computer confirms the user, no input is sent and no clipboard is copied. If the session is gone, a card says so and the technician decides. Without a choice the device decides, as today.
- Keys typed while the line is lost press no button of the viewer.
- Time, Cancel and "End session"; the reason of an expired VNC link; messages that stay until they are closed; "Automatic" until a limit is chosen.
- The bar wraps, its menus stay in the window, the window has a smallest size, and a live region says each state.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** remote desktop viewer, in the program and in the browser

## Type of Change

- [x] Bug fix
- [ ] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [x] Existing tests pass (viewer package, viewer program, and the web tests of remote access)
- [x] Added new tests
- [ ] Manual testing: the layout and the focus of the cards were tried in Chromium with made-up data; not tried with a real session

`bringBack.ts` is the one place that holds what a new connection must bring back, with a test for each item and for two losses in a row.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
