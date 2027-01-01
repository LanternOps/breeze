---
tracking_issue: 9895
related: "#10190 (the newer pill), #10223 (its default), #15618 (how the pill is closed)"
status: Draft for review
timing: "Code after 1.0, from main after #15618"
---

# Move and Minimize the Remote-Session Pill — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task by task. In every task the failing test is written and seen red
> first.

**Goal.** The person at the device can drag the "a technician is connected" pill out of the way, or shrink it to a small chip.
As long as a session runs, something about it is on screen.

**Architecture.** On Windows, a second small window carries the handle and the minimize control and moves with the pill. The
pill itself keeps its click behaviour. Position and size are worked out in untagged Go code that every CI run tests; the
Windows file only draws. In Assist, the newer pill's window gets the same two controls through label-checked commands.

**Tech stack.** Go with user32/gdi32 (no cgo), Rust (Tauri), React, Vitest.

**Spec.** None (`track:plan`). The requirements are issue #9895 and the maintainer's answers there on 2026-10-23 and 2026-12-31.
The decisions are in this document.

**Written against.** `main` at `8a7f1eae73`. Go paths are relative to `agent/internal/`, Rust paths to
`apps/helper/src-tauri/src/`, web paths to `apps/helper/src/`. Lines drift: find each symbol again before you edit.

## What was found

**Verified** means read in the code. **Run** means a throwaway test showed it. **Not checked** is for the task to confirm.

1. **Verified:** native Windows has one pill window for both kinds. `showBannerOS` (older) and `showNativeIndicator` (newer) end
   in `showPillOS` (`userhelper/banner_windows.go:388`).
2. **Verified:** when End session is offered, the whole newer pill takes clicks, and a click sends `end_session`
   (`userhelper/prompt_native_indicator.go`). The agent then asks for confirmation.
3. **Verified:** every new text puts the pill back at the top center (`bannerApplyBounds`, called on relabel).
4. **Verified:** only the user-role helper draws it (`consent_ui_fallback`, `ipc/message.go:224`), so it runs as the signed-in person.
   Quick Support draws the same pill from its own process (`agentapp/support_indicator.go:53`).
5. **Run: with two technicians, the older pill can stay after both have left.** The first connects, then the second, and the second
   leaves first. The agent holds that hide back, because the first is still connected (`heartbeat/banner_reliability.go`,
   `bannerHideConflictLocked`). The pill keeps the name of the one who left. When the first leaves, the agent sends a hide for the
   first, but the helper's pill belongs to the second, so it ignores it (`handleBannerHide`). It stays until the helper restarts.
6. **Run: with two technicians, the newer native pill can disappear too early.** When the second leaves, the only window is closed,
   although the first is still connected (`hideNativeIndicator`).
7. **Verified:** in Assist each session has its own pill window, and all of them open at the same place (`place_prompt`,
   `ipc/desktop.rs`). The second covers the first.
8. **Not checked:** whether the user-role helper runs DPI-aware. Task 1.4 confirms it on two screens with different scaling.

## Decisions

| # | Decision | Why |
|---|---|---|
| D1 | On Windows the controls are **a window of their own**, on top of the pill's right end | `WS_EX_TRANSPARENT` counts for a whole window, and a hit test that answers "transparent" passes a click on only to windows of the same thread. With two windows the pill stays click-through and the controls do not |
| D2 | **A drag or a minimize can never end a session,** because the controls window has no path to `onClick` | True by construction, not by timing |
| D3 | After the chip is expanded, the pill ignores clicks for the system's double-click time | The second click of a double-click would land on End session |
| D4 | The fixed point is the **top right corner** | The controls stay under the pointer when the pill shrinks, grows or gets a longer name |
| D5 | A pill that was never moved is centered at the top, as today | No change for people who do nothing |
| D6 | The position is saved per person: `%LOCALAPPDATA%\Breeze\session-pill.json`; in Assist `session-pill.json` in its local data folder | The person set it, so it is not policy and is not sent to the server |
| D7 | **Minimized is not remembered.** Every new session shows the full pill, also when a second technician joins | A new connection must be noticed |
| D8 | Clicks and drags that come from Breeze's own remote input are ignored by the native controls | The person at the device decides, not the technician. Other input tools, such as an on-screen keyboard, keep working |
| D9 | Quick Support has the controls, but saves nothing | Its client leaves nothing in the person's profile |
| D10 | The older banner in Assist is not changed | The maintainer's answer: it goes away with #10223 |

### The remembered screen is gone

The file holds the corner in two ways: as a point on the desktop, and as a share of the free space of its screen (0 to 1, across
and down).

1. If the whole pill fits in the work area of a present screen at the saved point, it goes there.
2. If not, it goes to the same share on the main screen. That is always inside, whatever the size of the screen.
3. **The file is not changed by this.** Only a drag writes it. When the second screen is back, so is the pill.

The same rule runs when screens change during a session. A missing, broken or oversized file counts as "never moved".

### Two technicians at once

**Native Windows** keeps one pill:

- It shows the technician who connected last, with "(+1)" for one further session, "(+2)" for two. It is the
  same in every language.
- When one leaves, the pill shows one who is still there. It goes away with the last one.
- End session ends the session of the technician whose name is shown. The pill then shows the next.
- When a second technician joins, a chip becomes a full pill again (D7). The position stays.
- The chip shows the dot, the clock of the session that has run longest, and the same "(+1)".

**Assist** keeps one pill for each session. A further one opens below the others, so that no name is covered. Each can be moved and
minimized by itself. The last drag is what is remembered.

## Global constraints

- **There is no state with a session and nothing on screen.** If the controls window cannot be made, the pill is shown without it,
  as today, and the log says so. If a pill cannot shrink or move, it stays as it is.
- Nothing new goes over the wire: no IPC message, no policy, no API change.
- No window here ever takes the focus (`WS_EX_NOACTIVATE`; `focused(false)`).
- The names in tests and docs are made up.
- Two pull requests: Windows first, then Assist.

## Review focus

1. A click meant for the controls that ends a session, or asks to (tasks 1.5, 1.6).
2. A pill that ends up where nobody can see it: a screen removed, a smaller screen, a damaged file (tasks 1.3, 1.4).
3. A pill that outlives its session, or leaves before it, with two technicians (tasks 1.1, 1.2).
4. The one-second repaint or a new name that moves the pill during a drag (task 1.5).
5. A window or a handle left behind when a session ends during a drag (task 1.5).

---

## Pull request 1 — Windows

### Task 1.1 — The agent names who is still connected (older pill)

**Files.** `heartbeat/banner_reliability.go`, `heartbeat/banner_reliability_test.go`.

#15618 changes this file. If its fix already covers finding 5, keep only the tests.

- `shownBanner` also keeps the label, the start time and an order number.
- When a hide is held back because another session is live at the same target, the agent sends `banner_show` for the newest one
  that is still live, with its own start time. The helper then belongs to that session, and the last hide reaches it. This also
  works with helpers that are already installed.
- The label ends in " (+1)", " (+2)" and so on for further live sessions at the target.

- [ ] Tests, red first: `TestBannerNewestLeavesFirstShowsTheOneStillConnected`, `TestBannerLastHideCarriesTheShownSession`,
  `TestBannerLabelCountsFurtherSessions`, `TestBannerOtherTargetIsNotCounted`.
- [ ] Implement. Run `cd agent && go test -race ./internal/heartbeat/ -run Banner`. All existing banner tests stay green.
- [ ] Commit `fix(agent): the session pill names a technician who is still connected (#9895)`.

### Task 1.2 — One pill, several owners (newer pill)

**Files.** `userhelper/banner.go`, `userhelper/prompt_native_indicator.go`, `userhelper/banner_test.go`.

**Interfaces.** Produces, under `bannerOpMu`:

```go
type pillEntry struct {
	owner     string // session id, or "prompt:"+promptID
	label     string
	startedMs int64
	clickable bool
	onClick   func()
}
```

- `banner_show` replaces the one entry of the older kind, because its protocol has one banner. Each prompt has its own entry.
- Showing puts an entry last. Hiding removes the entry; if others are left, the last one is drawn, else the window closes.
- An empty session id still removes everything.

- [ ] Tests, red first: `TestPillStaysWhileAnotherPromptIsOpen`, `TestPillShowsTheRemainingTechnician`,
  `TestPillClickGoesToTheShownSession`, `TestBannerShowReplacesTheOlderEntry`, `TestEmptyHideClosesEverything`.
- [ ] Implement. Run `go test -race ./internal/userhelper/ -run 'Banner|Pill|Indicator'`.
- [ ] Commit `fix(agent): the session pill stays while any session is open (#9895)`.

### Task 1.3 — Where the pill goes, without Windows

**Files.** Create `userhelper/pill_layout.go` and its test. No build tag.

**Interfaces.**

```go
type pillRect struct{ Left, Top, Right, Bottom int32 }
type pillAnchor struct {
	X, Y           int32   // top right corner on the desktop
	ShareX, ShareY float64 // 0..1 of the free space of its work area
}
// anchor nil = never moved: top center of the main work area.
func placePill(anchor *pillAnchor, w, h int32, work []pillRect, primary int) pillRect
func anchorFor(pill pillRect, work []pillRect, primary int) pillAnchor
func clampDrag(pill pillRect, work []pillRect, primary int) pillRect
type pillZone int // zoneNone, zoneHandle, zoneToggle
func controlsZone(x, y, w, h int32) pillZone
```

- [ ] Tests, red first, as one table: never moved; on the second screen; second screen gone; second screen back; screen left of the
  main one (negative numbers); smaller main screen; pill wider than the screen; share below 0, above 1 or not a number.
  `TestPlacedPillIsAlwaysFullyVisible` tries 2,000 made-up layouts with a fixed seed.
- [ ] Implement. Run `go test ./internal/userhelper/ -run Pill`.
- [ ] Commit `feat(agent): work out the place of the session pill (#9895)`.

### Task 1.4 — Remember it, and follow the screens

**Files.** Create `userhelper/pill_store.go` and its test; `userhelper/banner_windows.go`; `agentapp/support_indicator.go`.

- `loadPillAnchor(path) *pillAnchor` and `savePillAnchor(path, pillAnchor) error`. The file has a `version`, is at most 1 KB, and is
  written to a temporary file and renamed. A file that cannot be read gives nil and one log line.
- The folder comes from `LOCALAPPDATA`, else from the profile, as `config.HelperLogDir` does (`config/helperlog.go`). Quick Support
  passes no path (D9).
- The work areas come from `EnumDisplayMonitors` and `GetMonitorInfoW`. If that fails, the pill goes to the top center, as today.
- `WM_DISPLAYCHANGE` and `WM_SETTINGCHANGE` place the pill again. `bannerApplyBounds` uses `placePill`.

- [ ] Tests, red first: `TestPillStoreRoundTrip`, `TestPillStoreIgnoresABrokenFile`, `TestPillStoreIgnoresAnOversizedFile`,
  `TestPillStoreWithoutAPathSavesNothing`, `TestScreenChangeDoesNotRewriteTheFile`.
- [ ] Implement. Confirm finding 8 on two screens with different scaling, and write the result in the pull request.
- [ ] Commit `feat(agent): the session pill remembers its place (#9895)`.

### Task 1.5 — The handle

**Files.** `userhelper/banner_windows.go`; create `userhelper/pill_controls_windows.go` and `userhelper/pill_drag.go` (untagged, with
test); `remote/desktop/input_windows.go`.

- The controls window belongs to the pill's thread, is owned by the pill window, and has the same extended style without
  `WS_EX_TRANSPARENT`. It shows a grip and a minimize sign, with a move cursor and a hand.
- `pill_drag.go` is a small state machine: down on the handle, move, up. Lost capture ends the drag where the pill is. Only the end
  of a drag saves.
- During a drag, the one-second repaint and a new label change the size, never the place.
- Closing the pill ends a drag and destroys both windows.
- **D8:** `SendInput` in `remote/desktop/input_windows.go` sets `dwExtraInfo` to a fixed Breeze value. The controls ignore messages
  whose `GetMessageExtraInfo` has it. The value must not match the pen and touch signature (`0xFF5157xx`).

- [ ] Tests, red first: `TestDragMovesAndSavesOnce`, `TestLostCaptureEndsTheDrag`, `TestRelabelDuringADragKeepsThePlace`,
  `TestHideDuringADragEndsIt`, `TestRemoteInputDoesNotDrag`, `TestControlsNeverCallOnClick`.
- [ ] Implement. Run `go test -race ./internal/userhelper/ ./internal/remote/desktop/` and
  `GOOS=windows CGO_ENABLED=0 go vet ./internal/userhelper/`.
- [ ] Commit `feat(agent): drag the session pill (#9895)`.

### Task 1.6 — The chip

**Files.** `userhelper/pill_layout.go`, `userhelper/pill_controls_windows.go`, `userhelper/banner_windows.go`, tests.

- Minimize shrinks the pill to the dot, the clock and the controls. The right corner stays (D4).
- The chip takes clicks, and a click only expands it, also when End session is offered. The style changes with the existing
  `pillExStyle` and `pillStyleOutcome`. If the change fails, the full pill stays.
- After expanding, clicks on the pill are ignored for `GetDoubleClickTime` (D3).
- A new entry (task 1.2) expands the chip. The confirm step of End session does too.

- [ ] Tests, red first: `TestChipClickExpandsAndNeverEnds`, `TestDoubleClickOnTheChipDoesNotAskToEnd`,
  `TestSecondTechnicianExpandsTheChip`, `TestNewSessionStartsExpanded`, `TestFailedStyleChangeKeepsTheFullPill`.
- [ ] Implement. Run the package tests with `-race`.
- [ ] Commit `feat(agent): minimize the session pill to a chip (#9895)`.

### Task 1.7 — Docs and the lab

**Docs.** `features/end-user-experience.mdx` ("Session indicator") and `features/remote-access.mdx`: move, minimize, two technicians,
and that nobody can hide it.

**Lab, on a Windows 11 VM with made-up data.** Write each result in the pull request:

- drag, minimize and expand with both pills; a click beside the controls reaches the window below;
- End session is asked for by a click on the pill only, never by a drag, a minimize or a double-click on the chip;
- two screens, then remove the second during a session and between two sessions, then bring it back;
- two technicians: each leaves first once, with both pills;
- the technician cannot move or minimize it from the viewer;
- after a session ends during a drag, no window is left;
- a standard user, and Quick Support.

- [ ] Commit `docs: move and minimize the session pill (#9895)`.

---

## Pull request 2 — Assist

Only the newer pill (`remote.session`). It takes clicks today: a click opens its details. That stays.

### Task 2.1 — Place, store, and room for a second pill

**Files.** `ipc/desktop.rs` (`place_prompt`, `show_prompt_window`), `ipc/prompt.rs` (`WindowPlan`); create `ipc/pill_place.rs` with
tests.

- `pill_place.rs` has the rules of "The remembered screen is gone", with the same table of cases as task 1.3.
- The file is in `app_local_data_dir()`, with the same limits as in task 1.4.
- An indicator gets the lowest free indicator slot. Slot n opens n pill heights lower, always inside the work area. It still takes no
  card slot (`modal_and_indicator_take_no_card_slot` stays green).

- [ ] Tests, red first: `the_second_pill_does_not_cover_the_first`, `a_saved_place_on_a_missing_screen_goes_to_the_main_one`,
  `a_broken_file_means_never_moved`.
- [ ] Commit `feat(helper): the session pill remembers its place (#9895)`.

### Task 2.2 — The handle

**Files.** `lib.rs` (a `prompt_pill_drag` command beside `prompt_pill_expand`), `ipc/desktop.rs`, `prompt/PromptCardWindow.tsx`,
`prompt/kinds/session.tsx`, `prompt/prompt.css`.

- The command checks the window label and `indicator_open` first, then starts the drag from Rust. `capabilities/prompt-card.json`
  gets nothing new.
- Only a move that this command started is saved, once it has stopped for 500 ms. Growing for the details never saves.
- If the details do not fit below, the window moves up for as long as they are open, and then back.

- [ ] Tests, red first: `prompt_pill_drag_is_label_checked_and_pill_only` (Rust), `the handle does not open the details`,
  `opening the details near the bottom keeps them on the screen`. Add the command to the pinned lists in `lib.rs`.
- [ ] Commit `feat(helper): drag the session pill (#9895)`.

### Task 2.3 — The chip

**Files.** As task 2.2, plus the shared strings in `packages/shared/src/promptCatalog/catalog/common.json` and their copy in
`agent/internal/promptcatalog/catalog/common.json` (eight languages): `chrome.movePill`, `chrome.minimizePill`, `chrome.expandPill`.

- `prompt_pill_expand(expanded)` becomes `prompt_pill_size(size)` with `chip`, `pill` and `expanded`. The pinned tests change with
  it. The right edge stays when the width changes.
- The chip shows the dot and the running time, taken from the `{time:…}` fact. Without that fact it shows the dot and the title.
- A confirm step, a failed action or an error opens the pill from the chip, as they open it today.
- Esc never minimizes, and the close box still does nothing.

- [ ] Tests, red first: `the chip shows the dot and the time`, `a confirm step opens the chip`, `a failed resize keeps the pill`,
  `a new session starts as a pill`, `minimizing sends nothing to the agent`.
- [ ] Run `cd apps/helper && npx vitest run src/prompt/`, `cd src-tauri && cargo test`, and the catalog tests of `packages/shared` and
  `agent/internal/promptcatalog`.
- [ ] Commit `feat(helper): minimize the session pill to a chip (#9895)`.

### Task 2.4 — Docs and the lab

The docs pages of task 1.7, for Assist. The lab list of task 1.7 on Windows by the author, and on a Mac by the maintainers. Linux
is left out: Assist does not connect to the agent there yet (#13233).

**Known limit.** Assist cannot tell remote input from the person's own, so a technician can move or minimize this pill from the
viewer. They can never remove it.

---

## Not in this plan

A border around the screen (#13047), hiding the pill, a control for the technician, and changes to the consent dialog.
