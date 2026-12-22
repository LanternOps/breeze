# Handoff: viewer input and clipboard (#14988, #15001, #15023, #15054, #15055)

PR: #15077, https://github.com/LanternOps/breeze/pull/15077 (branch `fix/14988-viewer-input-clipboard`, base `main`). Not merged, no issue closed by hand.

Premise: pull request 14977 is on `main` (`bcb1439c6d`).

## Round 2

One commit, `29bb8f94cf`, then a merge of `main`.

1. **Windows devices only.** Option is held back only when the device is Windows. For a Linux device, and one whose OS is unknown, Option is Alt as before the PR. Both have a row in the tests of "where nothing changes".
2. **Alt codes.** Keys whose code starts with `Numpad` are not text under Option; Option with 0 2 3 3 goes out as Alt and the four digits.
3. **Missing tests added:** a Windows viewer still sends Alt+S as Alt+S; the focus goes back to the VNC canvas; an open credentials dialog keeps the keyboard from going to the remote.
4. **Text corrected:** the PR body, the user docs passage and the release note below.

Seen red first: 4 tests (Linux, unknown OS, and the number pad in the unit and the component test). The three tests in point 3 cover code that already worked, so each was checked by removing the line it covers: each then failed.

No reviewer subagent ran in round 2. No calls were refused.

## Result per fault

| Issue | Line in the PR | State |
|---|---|---|
| #14988 image copy | `Closes` | Fixed. No other place reads a bitmap's size after `close()`. |
| #15001 held Shift | `Closes` | Fixed. The key-up is always sent; chord routing for older agents is kept. |
| #15023 focus after Paste Text | `Closes` | Fixed for every toolbar button and menu, and for the dismiss button of the WebRTC notice. |
| #15054 first accent, Windows viewer | `Refs` | Not reproduced. Nothing changed; one test pins today's behaviour. |
| #15055 Option accents, Mac viewer | `Closes` | Fixed in simulated events. See "Not verified". |

### #15054: what was found

- The first suspect does not hold in Chromium with the real component. The hidden field has the focus and capture is on before the first key, in both orders of connection and capabilities.
- A dead key pressed before the capabilities arrive gives `'` and then `e`, which is not the report.
- If the hidden field loses the focus and gets it back between the dead key and the letter, only a plain `e` key is sent. That is exactly the report, but what would cause it on Windows is unknown.
- For the lab: does the wrong `e` leave the viewer as `key_down` or as `type_text`? `key_down`: focus or capture state was lost in the viewer. `type_text`: WebView2 itself delivered `e`.
- An unchecked idea for the second case: the webview may lose the system's dead-key state the first time it reads the keyboard layout. If so, typing one ordinary letter before the first accent avoids the fault. That is a quick lab test.

### #15001: check this case in the lab

In tests the fault shows for a macOS or Linux device and for one whose OS is unknown. For a device known to be Windows, Shift with a letter already took another route and was right before the fix. If the lab device was Windows over the WebSocket, run that case first.

## Release note

Remote desktop viewer: copying an image from the device and "Copy screenshot" work again. Shift no longer stays held after a capital letter on a WebSocket session. After a click in the toolbar, such as Paste Text, typing goes to the remote screen again. On a Mac, accents and characters typed with Option now arrive on Windows devices; for Alt+letter menu shortcuts, use "Physical keys".

## Seen red before the fix

- #14988: 3 tests (`IndexSizeError`, bitmap not closed on two error paths).
- #15001: 7 tests (no key-up for Shift).
- #15023: 10 tests. One had a wrong expectation about the session list and was rewritten; that part of the behaviour was already right.
- #15055: 10 tests, plus 1 for Option pressed during a drag (from the review).
- #15054: none; its test passes without a code change.
- In Chromium, the unfixed build showed the #14988, #15023 and #15055 faults, and the fixed build did not.

## Checks

| Check | Result |
|---|---|
| `packages/remote-desktop-ui`, whole suite, round 2, after the last merge of `main` | 73 files, 1147 passed |
| `apps/viewer`, whole suite, round 2, after the last merge of `main` | 11 files, 134 passed |
| `apps/api`, `npx vitest run contract` | 284 files, 9466 passed, 3 skipped |
| `pnpm pre-pr` | 60 passed, 1 failed: the API typecheck ran out of memory and did not finish |
| Typecheck of remote-desktop-ui and viewer, round 2, after the last merge of `main` | passed |
| Typecheck of web, docs, shared (round 1) | passed |

The contract tests and `pre-pr` ran in round 1 and were not repeated: round 2 changes only the viewer package and one docs passage. Left to CI: the API typecheck, the full API and web unit suites, the integration suites.

## Review

Review run: in-session reviewer subagent, one round. One medium finding, fixed: Option pressed during a drag was held back and then sent as a lone Alt. Two low findings kept as they are (see the decisions below). Two nits not changed: both Option keys down at once, and no test for clearing a held-back Option in the agent reset and "Release stuck keys" paths. The summary is a comment on the PR.

## Refused calls

None. The PR, both comments and all pushes went through the first time.

## Not verified

- WebView2 on Windows, WKWebView on macOS, a real device.
- Real key and composition events of the US International and Mac US layouts; they were simulated.
- #15055: the old build did send `é`, after the lone Alt. That the program's menu swallowed it is inferred. If `é` still does not arrive in the lab, WKWebView's event order differs from the simulated ones.
- Focus going back to the real noVNC canvas; the test uses a stand-in.
- Alt codes from a real Mac number pad.
- A real older agent; its behaviour is modelled in the tests.

## Decisions for the owner

1. **Option+letter on a Mac viewer.** In "Type what I see" it now types the character (Option+F is ƒ) and no longer opens a menu on a Windows device. Linux devices keep Alt+letter. The brief asks for both "a printable character is text" and "Alt shortcuts keep working"; for letters these exclude each other, and the first was taken. Alt+letter still works in "Physical keys". The alternative is to treat only dead keys as text, which would keep Alt+letter but lose ß, ç and similar. Option+Space stays Alt+Space.
2. **A letter after a shortcut under the same Option press** (Option, arrow, then S) still joins the Alt chord, as before.
3. **Shift down, Option down, Shift up, Option up** sends no Alt any more, so it does not switch the input language. Pressing Option first, or releasing it first, still does.
4. **Toolbar and the keyboard.** A button pressed with Enter or Space keeps the focus. Only mouse clicks give it back.
5. **User docs.** One passage about Option was added to `features/remote-access.mdx`; it was not in the brief.
