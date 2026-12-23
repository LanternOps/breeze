# Handoff: a minimized viewer session window comes back when you connect again

- **PR:** #15162, https://github.com/LanternOps/breeze/pull/15162 (branch `fix/15161-viewer-minimized-window`, base `main`, not a draft, not merged)
- **State:** all local checks are green except `cargo fmt --check`, which already fails on `main`. Nothing was run on a real desktop. The lab tables below are still to do.
- #15160 (Assist) was not touched.

## What changed

- `apps/viewer/src-tauri/src/window_front.rs` (new): `bring_to_front`, over a small trait, tested with a fake. It asks `is_minimized`, restores if so, then asks for the focus, and returns the result of the focus request.
- `apps/viewer/src-tauri/src/lib.rs`: used in `focus_any_session_window`, in the three places in `route_deep_link`, in `request_quit`, and in `show_idle_window` after its `show()`. The exit when `show()` fails is as before.

## Answers from the locked sources

The viewer's lock file has `tao` 0.37.2 (same as Assist), but `tauri` 2.12.2 and `tauri-runtime-wry` 2.12.1 (Assist has 2.12.7 and 2.12.5). Read, not run. "The system" below means Windows or macOS itself, which these sources do not show.

**What a restore does**

| Window was | `tao` | The system |
|---|---|---|
| Windows: maximized, then minimized | Minimizing clears its maximized flag, so it calls only `SW_RESTORE` | Goes back to maximized, and the size event sets the flag again |
| Windows: full screen, then minimized | Keeps its full screen state and window style, and calls only `SW_RESTORE` | Goes back to the full screen place |
| Windows: maximized, then full screen, then minimized | Same | Goes back to maximized without a title bar. Whether that covers the taskbar cannot be read in `tao`. |
| macOS: zoomed, then minimized | Only `deminiaturize` | Keeps the frame |
| macOS: full screen | Nothing | A full screen window cannot be minimized, so this case should not occur |

Not minimized: no restore is called, so maximized and full screen stay. `tao` itself also does nothing for a redundant restore on Windows and macOS.

The viewer source never asks for full screen itself. On macOS the green button does it. On Windows no way in the viewer was found, so those rows may not be reachable.

**Threads: asking `is_minimized` cannot hang.** Every caller runs on the main thread:

- `route_deep_link`: both link callbacks start a thread, which queues the work to the main thread.
- `focus_any_session_window`: the same queue, the macOS Dock click, and window creation at the window limit.
- `show_idle_window`: queued to the main thread at start and after the question about a new server. With a start link it can run directly in setup, which is the main thread too.
- `request_quit`: the macOS menu event.

On the main thread the window runtime handles the question directly, so the answer is there before the wait begins. If the window is gone, it returns an error and does not wait.

**Locks.** The device map, pending link, session map and window counter locks are all released before the first window call.

## Checks

| Check | Result |
|---|---|
| Viewer `cargo test --locked --lib` | 126 passed, 0 failed (6 new) |
| Viewer `cargo check --locked --all-targets` | passed |
| Same for `--target x86_64-pc-windows-gnu` | passed. The msvc target was not tried; CI has a Windows job. |
| Viewer `cargo clippy --locked --all-targets` | 0 errors, no warning in the new file. CI runs no clippy for the viewer. |
| `cargo fmt --check` | 18 places, the same number as on `main` |
| `pnpm pre-pr` | 56 passed, 0 failed, 0 skipped |
| API, web, agent and Assist suites | left to CI |

## Seen red

Before the code, 5 of the 6 new tests failed. `a_failed_focus_is_reported_to_the_caller` already passed then, and was seen red only by breaking the code.

| Broken | Failed |
|---|---|
| restore removed | `a_minimized_window_is_restored_then_focused`, `a_failed_restore_still_focuses` |
| restore also when not minimized | `a_maximized_or_full_screen_window_keeps_its_state` |
| stop when `is_minimized` fails | `an_unknown_minimized_state_still_focuses` |
| stop when the restore fails | `a_failed_restore_still_focuses` |
| focus removed | all 5 call tests |
| focus error swallowed | `a_failed_focus_is_reported_to_the_caller` |
| focus before restore | the 4 call order tests |
| each of the 6 places in `lib.rs` set back or removed, one at a time | `every_focus_in_lib_goes_through_bring_to_front` |

Not broken: the log lines and the `WebviewWindow` pass-through functions. No test covers those. The last test reads the source text, so it does not check lock order or a focus call written in another way.

## Review

Review run: in-session reviewer subagent. No high or medium bug. One comment overstated the focus step and was corrected in a second commit. The rest is under "Decisions for the owner" and "Not verified".

## Lab table: Windows 11

"Connect again" means: click Connect for the same device in the web app.

| # | Do | Must be seen |
|---|---|---|
| 1 | Open a session, minimize it, connect again | The same window is back and in front. No second window. The session still runs. |
| 2 | Maximize, minimize, connect again | Back maximized |
| 3 | Maximize, put another window in front, connect again | In front, still maximized |
| 4 | Snap to the left half, put another window in front, connect again | In front, still snapped |
| 5 | Snap to the left half, minimize, connect again | Back in the left half |
| 6 | Two devices open, both minimized, connect again to the first | Only the first comes back |
| 7 | Connect twice quickly to a new device, minimize the window between the clicks | One window, back in front |
| 8 | Minimize a session, start the viewer from the Start menu | The newest session window is back |
| 9 | Minimize a session, then maximize it from the taskbar button's menu, put another window in front, connect again | Should be in front; see decision 2 |

## Lab table: macOS

| # | Do | Must be seen |
|---|---|---|
| 1 | Open a session, minimize it to the Dock, connect again | The same window is back, in front, with keyboard focus |
| 2 | Zoom the window, minimize it, connect again | Back at the zoomed size |
| 3 | Full screen session, switch to another space, connect again | Goes to the full screen session, still full screen |
| 4 | Minimize the only session, press Cmd+Q | The window comes back and shows the question. The viewer does not quit by itself. |
| 5 | Two sessions, minimize the newer one, click the Dock icon | The newer one comes back; see decision 1 |
| 6 | Hide the viewer (menu), connect again | Session window is in front |

## Refused calls

None.

## Not verified

- Any behaviour on a real Windows, macOS or Linux desktop.
- Linux: `tao` checks for focus before the queued restore has run, so the focus request after a restore is dropped and the window manager decides.
- macOS: whether the window still counts as minimized just after the restore. If so, `tao` skips the focus request; macOS itself normally brings a restored window to the front.
- CI on the PR, which had just started.

## Decisions for the owner

1. **Dock click and a second start without a link** now also restore the newest session window if it was minimized on purpose, even when another session window is visible. The brief names `focus_any_session_window`, so this is as asked.
2. **An old `tao` limit remains on Windows.** `tao` keeps its own minimized flag, and only some ways to restore a window clear it. After "minimize, then maximize from the taskbar menu" the flag can stay set, and `tao` then skips the focus request. Calling the restore always, without asking first, would clear the flag, and `tao` 0.37.2 does nothing else for a window that is not minimized. The brief asks to restore only a minimized window, so it was left. The same holds for Assist in #15160.
3. **`show_idle_window` was included**, because the function fits after its `show()` and the exit is unchanged.
