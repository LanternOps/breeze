# Handoff: viewer input notices, round 2

PR: #15125, https://github.com/LanternOps/breeze/pull/15125, branch `fix/viewer-input-notices`. Not merged, no issue closed. All seven points are done; the answer comment on the PR lists them. What is sent, dropped or retried is unchanged.

### Every place where the viewer drops input

"Once" means one line at a time: not renewed while it shows, and shown again by the next click or key when it has gone.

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
| Geometry hold (`geometryHold`) | click | line, once |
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
| Key that the viewer cannot send | press, with a name | line |
| | media, volume, brightness and power keys; keys that switch an input method; keys without a name; repeats | none |
| View only, script-made events, operator's own cancel or disconnect, ended session | all | none |
| VNC | all | none: noVNC handles its own input |

## Checks

| Check | Result |
|---|---|
| `packages/remote-desktop-ui`: `npx vitest run` | 83 files, 1788 passed |
| `apps/viewer`: `npx vitest run` | 11 files, 134 passed |
| `apps/web`: `npx vitest run src/components/remote src/lib/remoteDesktop src/locales src/lib/i18n src/lib/__tests__` | 167 files, 3204 passed, 1 todo |
| `apps/api`: `npx vitest run contract` | 284 files, 9467 passed, 3 skipped |
| `tsc --noEmit` in `packages/remote-desktop-ui` and `apps/viewer` | clean |
| `astro check` in `apps/web` | 0 errors, 0 warnings |
| `pnpm build` in `apps/viewer` and `apps/web` | both built |
| `pnpm pre-pr` | 59 passed, 1 failed: the API typecheck ran out of memory. It gave no result and is left to CI. Run before the last merge of `main` |

## Seen red

78 lines were broken one at a time; 77 turned at least one test red. The one that did not ("old attempt still says lost") is covered twice: a new session also clears the lines. With both removed, its test and three more went red. The same goes for "a new session starts with a fresh hold", which the teardown of the old session also ensures.

<details><summary>The 78 broken lines and the test that caught each</summary>

| # | Broken line | Tests red | First red test |
|---|---|---|---|
| 1 | overflow notice not passed on | 9 | `DesktopViewer.inputNotices.test.tsx`: the server refused some input (WebSocket) > a line about one button or key does not take its place; one that the connection is down does |
| 2 | any notice code shows the line | 2 | `DesktopViewer.inputNotices.test.tsx`: the server refused some input (WebSocket) > a code it does not know stays in the log |
| 3 | timer not restarted by a repeat | 4 | `DesktopViewer.inputNotices.test.tsx`: a click while the size of the picture changes > a second change gives the line its full time again |
| 4 | lines never expire | 10 | `DesktopViewer.inputNotices.test.tsx`: Ctrl+Alt+Del and Lock > lock_result with ok: false says that it did not happen |
| 5 | overflow shown in view only | 2 | `DesktopViewer.inputNotices.test.tsx`: a paste over the WebSocket > keys given up because view only was turned on get no line |
| 6 | geometry click silent | 2 | `DesktopViewer.inputNotices.test.tsx`: a click while the size of the picture changes > a second change gives the line its full time again |
| 7 | no new line for a new size change | 1 | `DesktopViewer.inputNotices.test.tsx`: a click while the size of the picture changes > a second change gives the line its full time again |
| 8 | gate: click silent | 4 | `DesktopViewer.inputNotices.test.tsx`: a screen reader > finds one polite place, there before any text, and hears each line once |
| 9 | gate: key silent | 3 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > a click says that nothing is sent yet, one line at a time, and again when it has gone |
| 10 | gate: any key counts | 2 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > a chord with a modifier that is held since before the picture says how to go on |
| 11 | held chord silent | 1 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > a chord with a modifier that is held since before the picture says how to go on |
| 12 | line in view only or after the end | 2 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > nor does one that the device ended |
| 13 | ended by the device not recognised | 3 | `DesktopViewer.inputNotices.test.tsx`: a paste over the WebSocket > says nothing when the operator closes the window in the middle |
| 14 | wheel on a closed channel counts | 1 | `DesktopViewer.inputNotices.test.tsx`: a connection that takes nothing > closed: a click and a key say so; a move, a wheel step and a key-up do not |
| 15 | key-up on a closed channel counts | 2 | `DesktopViewer.inputNotices.test.tsx`: a connection that takes nothing > closed: a click and a key say so; a move, a wheel step and a key-up do not |
| 16 | mouse button silent | 4 | `DesktopViewer.inputNotices.test.tsx`: a connection that takes nothing > a mouse button that the device does not take |
| 17 | sas_result silent | 3 | `DesktopViewer.inputNotices.test.tsx`: Ctrl+Alt+Del and Lock > "sent" goes away when "did not work" comes, and the other way round |
| 18 | lock_result silent | 1 | `DesktopViewer.inputNotices.test.tsx`: Ctrl+Alt+Del and Lock > lock_result with ok: false says that it did not happen |
| 19 | closed channel: SAS silent | 1 | `DesktopViewer.inputNotices.test.tsx`: Ctrl+Alt+Del and Lock > on a closed channel they say that it did not happen, and not that it was sent |
| 20 | paste stopped silent | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > the picture was replaced while the clipboard was read, answered after the next one |
| 21 | paste refused after the wait silent | 2 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > a click, an unknown button or an unknown key after it leaves its line on the screen |
| 22 | Ctrl+V stopped silent | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > Ctrl+V, still waiting for the clipboard when the picture was replaced |
| 23 | late composition silent | 1 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > typed as text > a composition that was open when the picture was replaced |
| 24 | dropped composition silent | 2 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > typed as text > a composition |
| 25 | dropped text silent | 1 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > typed as text > text without a composition |
| 26 | backed-up wheel shows a line | 2 | `DesktopViewer.inputNotices.test.tsx`: a connection that takes nothing > backed up: a key says so, a wheel step does not |
| 27 | cut paste silent | 3 | `DesktopViewer.inputNotices.test.tsx`: a paste over the WebSocket > a second paste that waits behind them is a loss |
| 28 | too many held keys silent | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste over the WebSocket > says it when more keys are typed meanwhile than it keeps |
| 29 | abandoned keys silent | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste over the WebSocket > says it when keys typed meanwhile cannot be sent after it |
| 30 | cut by a switch silent | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste over the WebSocket > says it when the operator switches to another transport in the middle |
| 31 | paste line hides the next | 2 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > Ctrl+Alt+Del that did not work does take its place |
| 32 | text begun too early says the wrong thing | 1 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > typed as text > a composition that ends only after the picture appeared |
| 33 | blank session end reason | 1 | `types.test.ts`: a server that gives no reason > SessionEndedError takes the text of the catalog for an empty or blank one, and any other as it is |
| 34 | blank agent reason | 1 | `types.test.ts`: a server that gives no reason > AgentSessionError takes the text of the catalog for an empty or blank one, and any other as it is |
| 35 | blank tunnel reason | 2 | `types.test.ts`: a server that gives no reason > nor does a refused tunnel: "  " |
| 36 | blank counts as text | 4 | `types.test.ts`: a server that gives no reason > AgentSessionError takes the text of the catalog for an empty or blank one, and any other as it is |
| 37 | strings read once per host | 4 | `DesktopViewer.strings.test.tsx`: an open menu, a choice and the session renewal survive the change |
| 38 | strings object changes identity | 4 | `DesktopViewer.strings.test.tsx`: an open menu, a choice and the session renewal survive the change |
| 39 | live strings stay at the first ones | 4 | `DesktopViewer.strings.test.tsx`: an open menu, a choice and the session renewal survive the change |
| 40 | refused line has the short time | 1 | `DesktopViewer.inputNotices.test.tsx`: the server refused some input (WebSocket) > the same notice again and again keeps one line on the screen, which goes 10 s after the last |
| 41 | refused line says input is lost | 8 | `DesktopViewer.inputNotices.test.tsx`: the server refused some input (WebSocket) > a line about one button or key does not take its place; one that the connection is down does |
| 42 | small line replaces the refused line | 1 | `DesktopViewer.inputNotices.test.tsx`: the server refused some input (WebSocket) > a line about one button or key does not take its place; one that the connection is down does |
| 43 | refused line outlives a closed connection | 1 | `DesktopViewer.inputNotices.test.tsx`: the server refused some input (WebSocket) > goes when the connection ends: it was about that connection |
| 44 | refused line outlives a switch | 1 | `DesktopViewer.inputNotices.test.tsx`: the server refused some input (WebSocket) > goes when the operator switches to another transport: it was about that connection |
| 45 | refused line outlives the session | 1 | `DesktopViewer.inputNotices.test.tsx`: the server refused some input (WebSocket) > goes when the session is over: it was about that connection |
| 46 | clipboard line removes a paste warning | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > nor does "Send clipboard to remote" before the next picture |
| 47 | paste warning passes to a new session | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > a new session does not begin with it |
| 48 | a new hold forgets every line | 1 | `DesktopViewer.inputNotices.test.tsx`: Ctrl+Alt+Del and Lock > nor do both stay when the picture is replaced in between |
| 49 | local keys speak | 1 | `DesktopViewer.inputNotices.test.tsx`: a connection that takes nothing > no line for a key that acts here or one without a name: "BrightnessUp" |
| 50 | refused notice shown in view only | 1 | `DesktopViewer.inputNotices.test.tsx`: the server refused some input (WebSocket) > says nothing when view only is on |
| 51 | old attempt still says refused | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste over the WebSocket > says it when the operator switches to another transport in the middle |
| 52 | old attempt still says lost | 0 | none alone, see above |
| 53 | small line removes a paste warning | 2 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > a click, an unknown button or an unknown key after it leaves its line on the screen |
| 54 | pasteStopped is no warning | 3 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > a click, an unknown button or an unknown key after it leaves its line on the screen |
| 55 | device refusal of a paste is no warning | 2 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > nor does "Send clipboard to remote" before the next picture |
| 56 | every clipboard line counts as a warning | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > another line about the clipboard does make room |
| 57 | unknown key silent | 3 | `DesktopViewer.inputNotices.test.tsx`: a connection that takes nothing > a key that the device does not take: BrowserBack |
| 58 | a repeat of an unknown key speaks | 3 | `DesktopViewer.inputNotices.test.tsx`: a connection that takes nothing > a key that the device does not take: BrowserBack |
| 59 | media keys speak | 7 | `DesktopViewer.inputNotices.test.tsx`: a connection that takes nothing > no line for a key that acts here or one without a name: "AudioVolumeMute" |
| 60 | keys without a name speak | 5 | `DesktopViewer.inputNotices.test.tsx`: a connection that takes nothing > no line for a key that acts here or one without a name: "" |
| 61 | media key in a hold speaks | 12 | `DesktopViewer.inputNotices.test.tsx`: a connection that takes nothing > no line for a key that acts here or one without a name: "" |
| 62 | each event renews the line | 2 | `DesktopViewer.inputNotices.test.tsx`: a click while the size of the picture changes > says to click again, once per change, and sends nothing |
| 63 | a long hold is silent after the first line | 2 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > a click says that nothing is sent yet, one line at a time, and again when it has gone |
| 64 | a line without a connection | 1 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > without a connection there is no line: the screen says why |
| 65 | new session: no fresh hold | 1 | `DesktopViewer.inputNotices.test.tsx`: the server refused some input (WebSocket) > goes when a new session begins: it was about that connection |
| 66 | new picture: no fresh hold | 1 | `DesktopViewer.inputNotices.test.tsx`: input before the picture is there > a picture that is replaced starts a fresh hold |
| 67 | no role | 1 | `DesktopViewer.inputNotices.test.tsx`: a screen reader > finds one polite place, there before any text, and hears each line once |
| 68 | the place comes with the text | 2 | `DesktopViewer.inputNotices.test.tsx`: a screen reader > finds one polite place, there before any text, and hears each line once |
| 69 | "sent" stays beside "did not work" | 1 | `DesktopViewer.inputNotices.test.tsx`: Ctrl+Alt+Del and Lock > "sent" goes away when "did not work" comes, and the other way round |
| 70 | "did not work" stays beside a new "sent" | 2 | `DesktopViewer.inputNotices.test.tsx`: Ctrl+Alt+Del and Lock > "sent" goes away when "did not work" comes, and the other way round |
| 71 | "sent" never goes | 1 | `DesktopViewer.inputNotices.test.tsx`: Ctrl+Alt+Del and Lock > "sent" goes away when "did not work" comes, and the other way round |
| 72 | "sent" although the gate refused | 1 | `DesktopViewer.inputNotices.test.tsx`: Ctrl+Alt+Del and Lock > before the picture it is not sent, and not said to be |
| 73 | releases count as lost (given up) | 2 | `DesktopViewer.inputNotices.test.tsx`: a paste over the WebSocket > nor are they when the connection ends |
| 74 | releases count as lost (connection ended) | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste over the WebSocket > nor are they when the connection ends |
| 75 | waiting second paste is no loss | 1 | `DesktopViewer.inputNotices.test.tsx`: a paste over the WebSocket > a second paste that waits behind them is a loss |
| 76 | Ctrl+V after the end speaks | 2 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > Paste Text and Ctrl+V say nothing when the device ended the session meanwhile |
| 77 | Paste Text after the end speaks | 2 | `DesktopViewer.inputNotices.test.tsx`: a paste that the viewer stops itself > Paste Text and Ctrl+V say nothing when the device ended the session meanwhile |
| 78 | lost button release silent | 1 | `DesktopViewer.inputNotices.test.tsx`: a connection that takes nothing > closed: the release of a button that was down says so |

</details>

## Review summary

One round, in-session reviewer subagent: no change in what is sent; one medium and seven low findings. All were fixed but two: the limit of 10 s (decision 1), and the answer to a toolbar action before the picture, which can still take the place of a line about lost input (rare: it needs a switch from the WebSocket moments before).

## Refused calls

None. The Strix request on the first round got a footer added by the tool, so its body was not only the request.

## Not verified

- No real device, server, screen reader or keyboard.
- API typecheck: out of memory in both rounds, no result. Left to CI.
- Whole API and web unit suites, integration suites, Go agent tests, E2E: left to CI. CI results were not watched.

## Decisions for the owner

1. The overflow line stays 10 s as asked. From reading the server's queue (2,000 events at 60 per second), a refusal because the queue is full could last about 33 s, and the notice comes once. Input may then still be refused after the line has gone. Calculated, not measured.
2. The overflow line also goes when its connection ends, the operator switches transport or a new session begins.
3. Brightness, power and input-method keys get no line, like volume.
4. A new session clears the lines of the one before, a paste warning included.
5. Open from round 1: a line already on the screen keeps its language when `strings` changes, and the web viewer shows English until the web app passes `strings`.
