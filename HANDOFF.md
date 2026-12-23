# Linux viewer: hand-off

| Part | Pull request | State |
|---|---|---|
| A: `breeze://` link | #15172, https://github.com/LanternOps/breeze/pull/15172 (`Closes #15169`) | open, not merged |
| B: full screen | #15175, https://github.com/LanternOps/breeze/pull/15175 (`Closes #15168`) | open, not merged |

Nothing was merged or closed. Neither pull request waits for the other. Both change `apps/viewer/src-tauri/src/lib.rs`, in different places.

## A: answers

- **Check chosen:** the viewer reads `$XDG_CONFIG_HOME/<desktop>-mimeapps.list` for each name in `$XDG_CURRENT_DESKTOP`, then `$XDG_CONFIG_HOME/mimeapps.list`. The first file that sets a default for `breeze://` decides. It counts as registered only when our entry is the first one named.
- **Left out on purpose:** `$XDG_CONFIG_DIRS`, the old `applications/mimeapps.list` and `mimeinfo.cache`. If the link is found only there, the viewer registers once, which writes the plain file.
- **Another program chosen for `breeze://`:** the viewer takes the link back at each start. This is today's behaviour, kept as asked.
- **`run_best_effort`** still waits without a limit. On an unchanged start it is no longer called, and neither is `xdg-mime query`.
- **Found in review and fixed:** `xdg-mime default` reports success also when it could not write. The viewer now logs that the link is not registered.
- **Real run:** the viewer itself was started here, no test program was needed. Before: `gio mime x-scheme-handler/breeze` found nothing after the first and the second start. After: it finds `breeze-viewer.desktop` after the first start.

## B: answers

- **The abort reproduces**, with the released 0.133.0 AppImage and with a small test page on the WebKitGTK 2.50.4 inside it: SIGABRT when the page asks for full screen.
- **Name of the function: not found.** The call to `abort()` is in `libwebkit2gtk-4.1.so.0`, in the program's main process, reached from the main loop. The library is stripped and no debug symbols for 2.50.4 were on the hosts that could be reached.
- **Window full screen has neither fault**, on 2.50.4 and on 2.52.6: no abort, and "f", Shift+F and Esc arrive. So part B was built, not aborted.
- **Why there is Rust code:** on Linux, Tauri's `isFullscreen()` repeats what the app last set and misses the window manager's key. `linux_fullscreen.rs` reads the real state from GTK and reports changes. In `lib.rs` this needs three small additions.
- **Stored window state:** the viewer has no window state plugin, so a new viewer does not start in full screen because the last one was closed that way.
- **Toolbar in full screen:** it stays visible, checked in a picture.
- **Way out:** nothing but the button's tooltip named the shortcut once WebKit's own hint was gone. A line in the toolbar now names it for 4 seconds, each time full screen starts. Over VNC and while connecting the shortcut reaches nothing here, so the line names the toolbar button.
- **Languages:** the package has only the English catalog, so there are two new English texts and no translations.
- **Permission:** `core:window:allow-set-fullscreen` in its own file, for Linux and `session-*` windows only. No test pinned the capabilities before; one does now.
- **Docs:** no sentence on the Linux viewer page tells people to register by hand or names Esc for full screen, so no docs were changed.

### Break each new line

46 single changes to `fullscreen.ts`, `DesktopViewer.tsx`, `ViewerToolbar.tsx` and `tauriHost.ts`. Each made at least one test fail. First failing tests:

| Change | Failed | First failing test |
|---|---|---|
| `active: () => false,` | 4 | navigator.keyboard missing leaves fullscreen working with no lock |
| `toggle: () => (!document.fullscreenElement` | 5 | asks the page within the call, while the click or key still counts as a user gesture |
| `removed: document.addEventListener('fullscreenchange', changed);` | 4 | navigator.keyboard missing leaves fullscreen working with no lock |
| `return () => {};` | 1 | reads the page, and reports fullscreenchange until unsubscribed |
| `if (now === on) return;` | 1 | an answer that arrives late does not undo a newer one |
| `if (thisRead !== lastRead) return;` | 1 | reports only real changes |
| `removed: on = now;` | 11 | "f", Shift+F and Esc go to the device and leave full screen on |
| `removed: for (const changed of [...subscribers]) changed();` | 8 | "f", Shift+F and Esc go to the device and leave full screen on |
| `await win.setFullscreen(!on);` | 1 | toggles from the real state, also when no change was reported |
| `stop = win.onChange(() => {});` | 10 | "f", Shift+F and Esc go to the device and leave full screen on |
| `removed: void read(); // the window may already be in full screen` | 3 | a window that starts in full screen gets the line and the button too |
| `if (!stop)` removed | 1 | listens to the window once for all subscribers, and stops with the last |
| `removed: if (subscribers.size > 0) return;` | 1 | listens to the window once for all subscribers, and stops with the last |
| `removed: stop?.();` | 2 | listens to the window once for all subscribers, and stops with the last |
| `removed: stop = undefined;` | 1 | listens to the window once for all subscribers, and stops with the last |
| `removed: if (fullscreen.form === 'window' && e.repeat) return;` | 1 | a held shortcut toggles once |
| `e.repeat` | 1 | shows no notice of ours and uses the page |
| `transport !== 'vnc';` | 1 | a window that starts in full screen gets the line and the button too |
| `removed: win.setFullscreen(false).catch((err) => console.warn('Could` | 3 | logs a state it cannot read and a window it cannot reset; a failed toggle goes to the caller |
| `return pageFullscreen;` | 20 | "f", Shift+F and Esc go to the device and leave full screen on |
| `useCallback(() => () => {}, [fullscreen]),` | 8 | "f", Shift+F and Esc go to the device and leave full screen on |
| `fullscreen.toggle().catch(() => {});` | 1 | a toggle that fails is logged |
| `fullscreen: false,` | 1 | navigator.keyboard present is locked in fullscreen and released after it |
| `const unsubscribe = () => {}; void 'fullscreen.subscribe(onC` | 1 | navigator.keyboard present is locked in fullscreen and released after it |
| `removed: unsubscribe();` | 1 | the viewer going away takes the window out of full screen and stops listening |
| `removed: useEffect(() => () => fullscreen.leave(), [fullscreen]);` | 1 | the viewer going away takes the window out of full screen and stops listening |
| `!isFullscreen` | 1 | shows no notice of ours and uses the page |
| `fullscreen.form !== 'window'` | 1 | says the way out once per full screen, for a short time |
| `const shortcutReachesUs = true;` | 2 | a window that starts in full screen gets the line and the button too |
| `return () => setStatusNotice(` | 3 | a window that starts in full screen gets the line and the button too |
| `removed: return () => setStatusNotice((shown) => (shown === text ? nu` | 1 | says the way out once per full screen, for a short time |
| `removed: if (viewerShortcut(ne, VIEWER_OS) === 'fullscreen') toggleBy` | 1 | view only sends nothing, and the shortcut still works |
| shortcut call in the key handler removed | 4 | a held shortcut toggles once |
| `createFullscreen(undefined)` | 11 | "f", Shift+F and Esc go to the device and leave full screen on |
| `removed: await fullscreen.toggle();` | 6 | a toggle that fails is logged |
| `const isFullscreen = false;` | 8 | "f", Shift+F and Esc go to the device and leave full screen on |
| `=== 'fullscreen') {}` (blocked input) | 1 | a move, a wheel step, a release, a repeat, a modifier alone and the fullscreen shortcut get no line |
| `false ? undefined : {` (tauriHost.ts) | 2 | stays with the page on Windows |
| `false` (tauriHost.ts) | 1 | sets the window, and reads the real state from our command |
| `Promise.resolve()` (tauriHost.ts) | 1 | sets the window, and reads the real state from our command |
| `'a change of full screen')` (tauriHost.ts) | 1 | reports a change, and once when listening starts, until unsubscribed |
| `removed: if (disposed) { fn(); return; }` (tauriHost.ts) | 2 | an unsubscribe before the subscription is ready still stops it |
| `removed: unlisten = fn;` (tauriHost.ts) | 2 | reports a change, and once when listening starts, until unsubscribed |
| the logged warning removed (tauriHost.ts) | 2 | a failed subscription is logged, never thrown |
| `removed: unlisten?.();` (tauriHost.ts) | 2 | reports a change, and once when listening starts, until unsubscribed |
| `removed: disposed = true;` (tauriHost.ts) | 2 | an unsubscribe before the subscription is ready still stops it |

The lines in `linux_fullscreen.rs` and `lib.rs` were not broken one by one. The GTK part was checked in the real runs only.

## Lab table, Ubuntu 24.04, AppImage, new user

Use an AppImage that holds both changes, and a user account that has never started the viewer.

| # | What to do | What must be seen |
|---|---|---|
| 1 | Run `gio mime x-scheme-handler/breeze` | "No default applications" |
| 2 | Start the AppImage once, then close it | "Breeze Viewer is ready" |
| 3 | Run `gio mime x-scheme-handler/breeze` again | Default application is `breeze-viewer.desktop` |
| 4 | In Firefox, choose Connect Desktop in the console | Firefox offers Breeze Viewer, and the session opens |
| 5 | Note the time of `~/.config/mimeapps.list`, start the AppImage again | The time has not changed |
| 6 | In a session, press the full screen button | Full screen, the viewer stays open, the toolbar is visible, and for about 4 seconds it says "Press Ctrl+Alt+Shift+F to exit fullscreen." |
| 7 | In a text field on the device type `f`, then Shift+F, then press Esc | "f" and "F" appear, Esc acts on the device, full screen stays on |
| 8 | Press Ctrl+Alt+Shift+F twice | Out of full screen, then in again |
| 9 | Press the toolbar button | Out of full screen, the button shows "Fullscreen" again |
| 10 | Set a full screen key in the GNOME keyboard settings and press it, then press Ctrl+Alt+Shift+F | In full screen the button shows "Exit fullscreen"; the shortcut leaves it |
| 11 | Turn on view only, go to full screen, type `f` and Esc | Nothing reaches the device, full screen stays on, the shortcut still leaves it |
| 12 | Close the window in full screen, then connect again | The desktop is normal, and the new window is not in full screen |
| 13 | Open a VNC session (Mac) and go to full screen | The line names the toolbar button, and the button leaves full screen |
| 14 | Repeat 6 to 9 in a Wayland session | The same |
| 15 | Windows viewer: full screen with button and shortcut, then Alt+Tab, Windows key and Esc | Full screen as before: they reach the device |
| 16 | macOS viewer: full screen with button and shortcut | Full screen as before (#15166 is separate) |

## Checks

| Check | A | B |
|---|---|---|
| `cargo test --locked --lib` | 133 passed | 127 passed (B does not have A's 7 new tests) |
| `cargo fmt --check` | same differences as `main`, none in changed files | same |
| `cargo clippy --locked --all-targets` | the 4 places `main` has | same |
| `packages/remote-desktop-ui` tests | not touched | 1901 passed |
| `apps/viewer` tests | not touched | 140 passed |
| `apps/web` tests that use the package | not touched | 276 passed |
| Type check, viewer and package | viewer passed in `pre-pr` | passed |
| Type check, web and shared | not run, only Rust changed | passed in `pre-pr` |
| Type check, API | not run, only Rust changed | not passed: stopped for lack of memory, no type error printed, left to CI |
| `eslint` on `apps/web/src/components/remote` and `src/lib/remoteDesktop` | not touched | no problems |
| `pnpm pre-pr` | 56 passed, 0 failed; before the last commit, which adds one log line in Rust | 59 passed, 1 failed. The one that failed is the API type check: it was stopped for lack of memory, with no type error printed. It is left to CI and does not count as passed. |

`apps/viewer` and `packages/remote-desktop-ui` have no lint script. The workflows run no clippy for the viewer, so it ran with default settings.

**Seen red first:** A: 6 of the new tests with the old answer in place, and the real start. B: 9 viewer tests on the old components, and 3 more for the review fixes.

**Left to CI:** the whole web and API suites. The API contract tests were not run: the brief says they are not needed, the cloud notes say to run them, and nothing in the API changed.

## Review

Review run: in-session reviewer subagent, one per pull request. No blocking findings. Details are in a comment on each pull request.

- **A:** 1 medium (fixed), 4 low (accepted).
- **B:** 4 low. Fixed: wrong text while connecting, full screen left on in a rare case, a held shortcut going back and forth. Accepted: two very fast presses can count as one.

## Refused calls

None.

## Not verified

- The API type check for B.
- Wayland, and a real GNOME or KDE session. Everything ran on X11 with a small window manager.
- Firefox itself. `gio` was asked instead.
- An AppImage built from these branches. For B the new program was put into the released AppImage; for A a local build was started directly.
- Windows and macOS by hand.
- VNC in full screen against a real device.
- Both changes together in one build.

## Decisions for the owner

1. **A desktop's own `mimeapps.list`:** if, for example, `gnome-mimeapps.list` names another program, `xdg-mime` cannot change that. The viewer tries at each start and logs it. This is as before. Should it stop trying?
2. **Docs step 3 of the Linux viewer page** checks with `xdg-mime query default`, which also says yes when nothing is registered. `gio mime x-scheme-handler/breeze` would be a true check. Not changed, because the brief limits docs changes.
3. **A second fast press of the shortcut** in the window form can be lost. Accepted as harmless.
