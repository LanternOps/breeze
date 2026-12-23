# Handoff: viewer input notices

PR: #15125, https://github.com/LanternOps/breeze/pull/15125 (open, not a draft, base `main`, branch `fix/viewer-input-notices`). Not merged, no issue closed.

## Answers the brief asks for

- The premise held in all points checked.
- `INPUT_OVERFLOW` gives one line; the session goes on; an unknown code stays in the log.
- `sas_result` and `lock_result` with `ok: false` have a line each; `verified: false` with `ok: true` stays in the log.
- Empty or blank server text falls back to the catalog, for the whole family of errors.
- A new `strings` object on the same host neither reconnects nor closes, over WebRTC, WebSocket and VNC, and the texts on the screen change. This needed a code change (a stable object that reads the current catalog).
- The web host passes no `strings` and has no list of keys to translate, so there is no locale change.
- What is sent, dropped or retried is unchanged. Nothing changed in `apps/api`, `agent/`, `apps/viewer` or `apps/web`.

### Every place where the viewer drops input

"Once" means one line per hold.

| Place | Input | Decision |
|---|---|---|
| Media gate (no picture yet) | click | line, once |
| | key | line, once; none for a repeat, a modifier alone or the fullscreen shortcut |
| | move, wheel step, button or key release | none |
| | composition or inserted text | line, once; its own line if the picture appeared before the text was finished |
| | composition finished after the gate closed | line, once |
| | key pressed while one is still held from before the picture | line, once |
| | Paste Text or Ctrl+V stopped by a new picture | line |
| | toolbar actions | already told |
| Geometry hold (`geometryHold`) | click | line, once per size change |
| | move, wheel step, release | none |
| | keys | not held |
| `reliableInput` | channel backed up: press | already told |
| | channel backed up: wheel step | none (it had a line before) |
| | channel closed | sent another way; existing line |
| | event outside the protocol | none: the viewer does not make one |
| Closed channel or socket | click, key, button release | already told |
| | move, wheel step, key release | none (wheel and key release had a line before) |
| | Ctrl+Alt+Del, Lock | line |
| | block local input | already told |
| Paced paste over the WebSocket | more keys held than it keeps; connection ended; keys given up; transport switched | line |
| | keys that only wait and are then sent | none |
| Mouse button that the device does not take | press | line |
| Key without a name | press | none |
| View only, script-made events, operator's own cancel or disconnect, ended session | all | none |
| VNC | all | none: noVNC handles its own input |

## Review summary

One round, in-session reviewer subagent. Three medium findings, all fixed with a test: a paste cut by a switch of transport was silent; text begun before the picture and finished after it had the wrong line; a paste line could hide a newer line. Three low findings left as they are, listed in the PR comment.

## Checks

| Check | Result |
|---|---|
| `packages/remote-desktop-ui`: `npx vitest run` | 83 files, 1744 passed |
| `apps/viewer`: `npx vitest run` | 11 files, 134 passed |
| `apps/web`: `npx vitest run src/components/remote src/lib/remoteDesktop src/locales src/lib/i18n src/lib/__tests__` | 163 files, 3097 passed, 1 todo |
| `apps/api`: `npx vitest run contract` | 284 files, 9467 passed, 3 skipped |
| `tsc --noEmit` in `packages/remote-desktop-ui` and `apps/viewer` | clean |
| `astro check` in `apps/web` | 0 errors, 0 warnings |
| `pnpm build` in `apps/viewer` and `apps/web` | both built |
| `pnpm pre-pr` | 58 passed, 1 failed: the API typecheck ran out of memory. It gave no result and is left to CI |

`pre-pr` ran before the later merges of `main`. The package and viewer checks ran before the last two merges, the web and contract checks before the last one, which brought only agent code and a CI file.

## Seen red

The first version of the code was written before its tests, so this was not strictly test first. Red was shown afterwards by breaking 42 lines one at a time; every one was caught.

| # | Broken line | Tests red | First red test |
|---|---|---|---|
| 1 | overflow notice not passed on | 4 | `DesktopViewer.inputNotices.test.tsx`: the server refused some input (WebSocket) > says so in its own words, and the session goes on |
| 2 | any notice code shows the line | 2 | `DesktopViewer.inputNotices.test.tsx`: the server refused some input (WebSocket) > a code it does not know stays in the log |
| 3 | timer not restarted by a repeat | 1 | `DesktopViewer.inputNotices.test.tsx`: the server refused some input (WebSocket) > the same notice again and again keeps one line on the screen, which goes 4 s after the last |
| 4 | lines never expire | 6 | `DesktopViewer.inputNotices.test.tsx`: Ctrl+Alt+Del and Lock > lock_result with ok: false says that it did not happen |
| 5 | overflow shown in view only | 3 | `DesktopViewer.inputNotices.test.tsx`: a paste over the WebSocket > keys given up because view only was turned on get no line |
| 6 | geometry click silent | 1 | `DesktopViewer.inputNotices.test.tsx`: a click while the size of the picture changes > says to click again, once per change, and sends nothing |
| 7 | no new line for a new size change | 1 | `DesktopViewer.inputNotices.test.tsx`: a click while the size of the picture changes > says to click again, once per change, and sends nothing |
| 8 | one line per event, not per hold | 2 | `DesktopViewer.inputNotices.test.tsx`: a click while the size of the picture changes > says to click again, once per change, and sends nothing |
| 9 | gate: click silent | 2 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > its line does not hide the one for a click after it |
| 10 | gate: key silent | 2 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > so does a key |
| 11 | gate: any key counts | 2 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > a chord with a modifier that is held since before the picture says how to go on |
| 12 | new hold not recognised | 1 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > a click says that nothing is sent yet, once until the picture appears |
| 13 | held chord silent | 1 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > a chord with a modifier that is held since before the picture says how to go on |
| 14 | line in view only or after the end | 2 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > nor does one that the device ended |
| 15 | ended by the device not recognised | 2 | `DesktopViewer.inputNotices.test.tsx`: a paste over the WebSocket > says nothing when the operator closes the window in the middle |
| 16 | wheel on a closed channel counts | 1 | `DesktopViewer.inputNotices.test.tsx`: a connection that takes nothing > closed: a click and a key say so; a move, a wheel step and a key-up do not |
| 17 | key-up on a closed channel counts | 1 | `DesktopViewer.inputNotices.test.tsx`: a connection that takes nothing > closed: a click and a key say so; a move, a wheel step and a key-up do not |
| 18 | mouse button silent | 1 | `DesktopViewer.inputNotices.test.tsx`: a connection that takes nothing > a mouse button that the device does not take |
| 19 | sas_result silent | 1 | `DesktopViewer.inputNotices.test.tsx`: Ctrl+Alt+Del and Lock > sas_result with ok: false says that it did not happen |
| 20 | lock_result silent | 1 | `DesktopViewer.inputNotices.test.tsx`: Ctrl+Alt+Del and Lock > lock_result with ok: false says that it did not happen |
| 21 | closed channel: SAS silent | 1 | `DesktopViewer.inputNotices.test.tsx`: Ctrl+Alt+Del and Lock > on a closed channel they say that it did not happen, and not that it was sent |
| 22 | "sent" although nothing was | 1 | `DesktopViewer.inputNotices.test.tsx`: Ctrl+Alt+Del and Lock > on a closed channel they say that it did not happen, and not that it was sent |
| 23 | paste stopped silent | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > the picture was replaced while the clipboard was read, answered after the next one |
| 24 | paste refused after the wait silent | 2 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > its line does not hide the one for a click after it |
| 25 | Ctrl+V stopped silent | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > Ctrl+V, still waiting for the clipboard when the picture was replaced |
| 26 | late composition silent | 1 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > typed as text > a composition that was open when the picture was replaced |
| 27 | dropped composition silent | 2 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > typed as text > a composition |
| 28 | dropped text silent | 1 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > typed as text > text without a composition |
| 29 | backed-up wheel shows a line | 2 | `DesktopViewer.inputNotices.test.tsx`: a connection that takes nothing > backed up: a key says so, a wheel step does not |
| 30 | cut paste silent | 2 | `DesktopViewer.inputNotices.test.tsx`: a paste over the WebSocket > says it when the connection ends in the middle |
| 31 | too many held keys silent | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste over the WebSocket > says it when more keys are typed meanwhile than it keeps |
| 32 | abandoned keys silent | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste over the WebSocket > says it when keys typed meanwhile cannot be sent after it |
| 33 | cut by a switch silent | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste over the WebSocket > says it when the operator switches to another transport in the middle |
| 34 | paste line hides the next | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > its line does not hide the one for a click after it |
| 35 | text begun too early says the wrong thing | 1 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > typed as text > a composition that ends only after the picture appeared |
| 36 | blank session end reason | 1 | `types.test.ts`: a server that gives no reason > SessionEndedError takes the text of the catalog for an empty or blank one, and any other as it is |
| 37 | blank agent reason | 1 | `types.test.ts`: a server that gives no reason > AgentSessionError takes the text of the catalog for an empty or blank one, and any other as it is |
| 38 | blank tunnel reason | 2 | `types.test.ts`: a server that gives no reason > nor does a refused tunnel: "  " |
| 39 | blank counts as text | 4 | `types.test.ts`: a server that gives no reason > AgentSessionError takes the text of the catalog for an empty or blank one, and any other as it is |
| 40 | strings read once per host | 4 | `DesktopViewer.strings.test.tsx`: an open menu, a choice and the session renewal survive the change |
| 41 | strings object changes identity | 4 | `DesktopViewer.strings.test.tsx`: an open menu, a choice and the session renewal survive the change |
| 42 | live strings stay at the first ones | 4 | `DesktopViewer.strings.test.tsx`: an open menu, a choice and the session renewal survive the change |


## Refused calls

None among the GitHub writes.

## Not verified

- No session against a real device, server or browser.
- The packaged desktop app was not built, only its web bundle.
- API typecheck: ran out of memory, no result. Left to CI.
- Whole API and web unit suites, integration suites, Go agent tests, E2E: left to CI. CI results were not watched.

## Decisions for the owner

1. One line per hold: a second click in the same long hold is silent. Keep?
2. A line or card already on the screen keeps its language when `strings` changes; the next one is in the new language.
3. The web viewer shows the English texts until the web app passes `strings`.
4. The newest line replaces a paste line, so that it can be seen.
5. A line was added for a mouse button that the device does not take. The brief did not name it.
6. The existing line for a closed channel no longer appears for a wheel step or a key release, and the one for a backed-up channel no longer for a wheel step.
7. "Ctrl+Alt+Del sent" no longer flashes when nothing was sent.
8. `INPUT_OVERFLOW` can come when only pointer moves waited; the line then says more than was lost. The server does not say what it dropped.
9. A line about lost input can stand beside the card of a session that just ended.
