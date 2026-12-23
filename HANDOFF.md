# Handoff: a minimized Assist window comes back from the tray and the Start menu

- **PR:** #15160, https://github.com/LanternOps/breeze/pull/15160 (branch `fix/15158-assist-minimized-window`, base `main`, not a draft, not merged)
- **Premise:** held. `show_window` called `unminimize()` only on macOS, and every way to the main window goes through it.
- **State:** all local checks are green except `cargo fmt --check`, which already fails on `main`. Nothing was run on a real desktop. The lab table below is still to do.

## What changed

- `apps/helper/src-tauri/src/main_window.rs` (new): `bring_to_front` (ask `is_minimized`, restore if so, show, focus) and `hide_to_tray`. Both work over a small trait, so they are tested without a window.
- `apps/helper/src-tauri/src/lib.rs`: `show_window`, `hide_main_window` and the close handler call them. The list of scanned source files in `prompt_events_carry_only_version_notices` gained the new file, because that test demands every file.

## Answers from the locked sources

`tao` 0.37.2, `tauri` 2.12.7, `tauri-runtime-wry` 2.12.5, `tauri-plugin-window-state` 2.5.0. Read, not run.

**Why the window stayed minimized (Windows).** `show()` on a window that is already visible changes no flag, so `tao` returns early. `set_focus()` does nothing when `tao` has the window as minimized.

**Is `is_minimized()` needed first?** Not strictly. `set_minimized(false)` in `tao` copies the real state (`IsIconic`) first and makes no `SW_RESTORE` call if the window is not minimized. The check stays, so that the rule does not depend on the `tao` version.

**Maximized, then minimized.** It comes back maximized. `tao` clears its maximized flag when the window is minimized, so it calls only `SW_RESTORE`. Windows itself then goes back to maximized, and the size event sets the flag again. The Windows part is known behaviour, not something `tao` does.

**Snapped.** A snapped window that is not minimized gets no restore call. Where a minimized snapped window comes back is decided by Windows. `tao` says nothing about it, so check it in the lab.

**Hidden and minimized: restore, then show.** The restore reads the real state. The show rewrites the window style from `tao`'s cached state and can remove the minimized mark if that cache is wrong. A restore of a hidden window goes restore, hide, show, so a very short flicker is possible.

**A gap when hiding, fixed in the second commit.** `tao` sets its cached minimized state only for `SC_MINIMIZE` or its own API. For any other minimize, `hide()` rewrites the style without the minimized mark. The window then counts as not minimized but still sits outside the screen. On Windows, `hide_to_tray` now calls `minimize()` first if the window is minimized, which only corrects the cache. Not checked: which everyday actions minimize without `SC_MINIMIZE` (Win+D and Win+M are candidates).

**Window state plugin and -32000.** The plugin does not store size or position while `is_minimized()` is true. The -32000 position could be stored only through the gap above. Even then the plugin skips a position that is on no monitor, so Windows places the window. No further fix was needed.

**Linux.** `show_window` now restores there too. `tao` checks for focus before the queued restore has run, so the focus request after a restore is dropped and the window manager decides. On Wayland the minimized state is probably not reported at all, and then nothing is restored (not checked in the GTK source).

**macOS.** Same result: `tao` already did nothing for a window that is not minimized. The one difference: if `is_minimized()` itself fails, the restore is skipped.

## The same fault in the neighbours (not changed)

| Where | What happens | Risk |
|---|---|---|
| `apps/viewer/src-tauri/src/lib.rs`: `focus_any_session_window` and three places in `route_deep_link` | Only `set_focus()`. A second link leaves a minimized session window minimized. | Real: these are normal windows with a minimize button |
| `apps/viewer/src-tauri/src/lib.rs`: `show_idle_window`, `request_quit` | `show()` and `set_focus()`, no restore | Low |
| `apps/helper/src-tauri/src/ipc/desktop.rs`: `show_consent_window` when it is already open | `show()` and `set_focus()`, no restore | Low: no title bar, not in the taskbar, always on top |
| Same file: `show_banner_window` when it is already open | `show()` only | Low, same reasons |
| `show_message_window`, `show_prompt_window` (prompt cards and caller check) | Never bring an open window to the front | Not this fault |

## Checks

| Check | Result |
|---|---|
| Helper `cargo test --locked --lib` | 581 passed, 0 failed (13 new) |
| Helper `cargo clippy --locked --all-targets` | 0 errors, no warning in the new file. CI runs no clippy for the helper. |
| Helper `cargo check --locked --all-targets --target x86_64-pc-windows-gnu` | passed. The msvc target was not tried; CI has a Windows job. |
| `cargo fmt --check` | fails on `main` already (763 places) and is not in CI. The new file is clean and `lib.rs` has no new unformatted line. The count is now 765 because two old places are split. |
| `pnpm pre-pr` | 56 passed, 0 failed, 0 skipped |
| API contract tests | not run, as the brief says |
| API, web, agent and viewer suites | left to CI |

## Seen red

Before the code: 7 of 7 new show tests, then 5 of 5 new hide tests. `hiding_elsewhere_than_on_windows_only_hides` came with the code and was seen red only by breaking the code.

Each line broken on its own (test names without `main_window::tests::`):

| Broken | Failed |
|---|---|
| restore removed | `a_minimized_window_is_restored_then_shown_then_focused`, `a_failed_restore_still_shows_and_focuses` |
| restore also when not minimized | `a_window_that_is_not_minimized_is_only_shown_and_focused`, `a_maximized_window_stays_maximized`, `a_failed_show_still_focuses` |
| stop, or restore, when `is_minimized` fails | `an_unknown_minimized_state_still_shows_and_focuses` |
| stop when the restore fails | `a_failed_restore_still_shows_and_focuses` |
| stop when show fails | `a_failed_show_still_focuses` |
| show removed; focus removed; show before restore | all 6 call order tests, each time |
| call in `show_window` removed, or macOS only | `show_window_brings_the_main_window_to_the_front_on_every_system` |
| new file not in the scan list | `tests::prompt_events_carry_only_version_notices` |
| hide: `minimize` removed | `hiding_a_minimized_window_keeps_it_known_as_minimized`, `a_failed_minimize_still_hides` |
| hide: `minimize` also when not minimized | `hiding_a_window_that_is_not_minimized_never_minimizes_it` |
| hide: stop when `is_minimized` fails | `an_unknown_minimized_state_still_hides` |
| hide: stop when `minimize` fails | `a_failed_minimize_still_hides` |
| hide: refresh on every system | `hiding_elsewhere_than_on_windows_only_hides` |
| hide: the hide call removed | all 5 hide call tests |
| hide: never refresh | none at first; an assertion was added, now `hiding_elsewhere_than_on_windows_only_hides` |
| hide call in `hide_main_window` or in the close handler removed | `every_way_to_hide_the_main_window_goes_through_hide_to_tray` |

Not broken one by one: the log lines and the `WebviewWindow` pass-through functions. No test covers those.

## Review

Review run: in-session reviewer subagent, on the first commit. One medium finding (the gap when hiding), fixed in the second commit. Two low findings: the comments were corrected, and the `is_minimized()` check was kept on purpose. The second commit has had no separate review.

## Lab table (Windows 11)

| # | Do | Must be seen |
|---|---|---|
| 1 | Minimize Assist, click the tray icon | Window is back, in front, same size and place |
| 2 | Minimize, tray menu, "Open Breeze Assist" | Same as 1 |
| 3 | Minimize, start Assist from the Start menu | Same as 1, and still one Assist process |
| 4 | Minimize, tap an Assist notification | Same as 1, on the right page |
| 5 | Maximize, put another window in front, click the tray icon | In front, still maximized |
| 6 | Maximize, minimize, click the tray icon | Back maximized; the restore button then gives the old normal size |
| 7 | Snap to the left half, put another window in front, click the tray icon | In front, still snapped |
| 8 | Snap to the left half, minimize, click the tray icon | Back in the left half |
| 9 | Minimize, close from the taskbar button's menu, click the tray icon | Back on the screen, same size and place; a short flicker is acceptable |
| 10 | Maximize, minimize, close from the taskbar, click the tray icon | Back maximized |
| 11 | Snap, minimize, close from the taskbar, click the tray icon | Back on the screen; note if it is still snapped |
| 12 | Win+D or Win+M, then the tray icon | Back and in front |
| 13 | Win+M, close from the taskbar, click the tray icon | Back on the screen, not outside it (the gap when hiding) |
| 14 | Do 9, end Assist, let it start again, open it | On the screen, normal size |
| 15 | Close a normal window to the tray, click the tray icon | Same as before this change |

## Refused calls

None.

## Not verified

- Any behaviour on a real Windows, macOS or Linux desktop.
- That a wrong `tao` cache occurs in everyday use. It follows from the source only.
- CI on the PR, which had just started.

## Decisions for the owner

1. **Hide side fix in the same PR.** The brief allows it if it is a few lines. It is Windows only and covers "minimized, then closed to the tray". It can be dropped by reverting the second commit.
2. **`is_minimized()` check kept**, although the locked `tao` does not need it.
3. **Viewer:** a second link does not bring back a minimized session window. This deserves its own issue.
4. **A window that is minimized from maximized when Assist ends** is stored as not maximized, so it opens at normal size next time. This is in the plugin and was there before.
