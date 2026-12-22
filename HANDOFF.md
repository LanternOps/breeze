# Handoff: wave #12355 (W2a of #12350), DesktopViewer host interface

- PR: #14874, https://github.com/LanternOps/breeze/pull/14874
- Branch: `feature/12350-browser-remote-desktop/wave-12355`, tip `6ae0c3c472a4044fbaefcc7b81b5468f98f9ffff`, base `main` at `e272aa1107b5b1b546bad57b1d2e7a5ead544e82`
- State: W2a Task 1 is done. Not merged. The native smoke has not been run.

## Tauri call sites and the host member each one maps to

Lines are from `DesktopViewer.tsx` on `main` at `bdf19c4a00`.

| Line on `main` | Call | Host member | In the plan's draft? |
|---|---|---|---|
| 2 | `import { invoke }` from `@tauri-apps/api/core` | removed | yes |
| 3 | `import { open as openExternal }` from `@tauri-apps/plugin-shell` | removed | listed as a call site, no member |
| 4 | `import { getCurrentWebviewWindow }` from `@tauri-apps/api/webviewWindow` | removed | yes |
| 102 | `createTauriClipboardIO()` (module level) | `clipboard` | yes |
| 592, 593 | `clipboardIO.readText` / `writeText` (VNC clipboard) | `clipboard` | yes |
| 879 | `io: clipboardIO` (WebRTC clipboard sync) | `clipboard` | yes |
| 2892 | `clipboardIO.writeImage` (copy screenshot) | `clipboard` | yes |
| 288 | `createNativeSessionEnd()` | `sessionEnd` | yes |
| 762, 787, 1279, 1315, 1370 | `nativeSessionEndRef.current.track(…)` | `sessionEnd.track` | yes; returns its argument, the draft had `void` |
| 3081 | `nativeSessionEndRef.current.disarm(…)` | `sessionEnd.disarm` | yes |
| 953, 1376 | `invoke('update_session_hostname')` | `setTitle` | yes |
| 1478 | `invoke('unregister_session')` on unmount | `unregisterSession('unmount')` | yes; the argument is new, log text only |
| 1509 | `invoke('unregister_session')` on a status change | `unregisterSession()` | yes |
| 3027 | `invoke('unregister_session')` on disconnect | `unregisterSession('disconnect')` | yes; the argument is new, log text only |
| 1491 | `invoke('register_session')` | `registerSession` | yes |
| 1495 | `invoke('register_device')`, desktop | `registerDevice(id)` | yes |
| 1501 | `invoke('register_device')`, VNC | `registerDevice(id, 'vnc')` | yes; the argument is new, log text only |
| 2343 to 2348 | `import('@tauri-apps/plugin-clipboard-manager')`, `readText`, then `navigator.clipboard` | `readPasteText` | yes |
| 2788, 2928, 2940 | `getTauriPrefsStore()` | `prefs` | yes |
| 2910 | `invoke<string>('save_screenshot', bytes)` | `saveScreenshot` | yes; returns the path, the draft had `void` |
| 3004 | `getCurrentWebviewWindow().listen('session-window-closing')` | `onCloseRequested` | yes |
| 3378 | `openExternal(errorDocsUrl)` | `openExternal` | no; narrowest fitting member added |

## Checks

| Check | Result |
|---|---|
| Viewer suite | 31 files, 292 passed, 0 failed, 0 skipped |
| Package suite | 45 files, 832 passed, 0 failed, 0 skipped |
| `tsc --noEmit`, viewer and package | pass |
| `pnpm build` in `apps/viewer` | pass (before the last two test-only edits) |
| `.github/scripts/*.test.mjs` | 1648 passed, 0 failed. Run in three groups instead of one `node --test` call: `ci-gate` (277), `ci-area-gating` (241), all the others (1130). |
| API `desktopWs_inputSchema.test.ts` (reads the `DesktopViewer` source) | 15 passed |
| `pnpm pre-pr` | 59 passed, 1 failed. The failure is the API typecheck, killed for lack of memory. It did not pass; left to CI. |

## Seen red

- Before the implementation: `DesktopViewer.noTauri.test.ts` (3 tests), `DesktopViewer.host.test.tsx` (subscribe once), `App.host.test.tsx` (one host per window), and `tauriHost.test.ts` (module missing, so its tests did not run one by one).
- By a deliberate break, then restored: resubscribe on every render, a new host per render, a dropped `registerDevice`, a lost `'vnc'` marker, an added page close listener.
- The two registration tests (desktop and VNC) were written after the implementation, from the review. Only the deliberate breaks show them red.

## Review summary

Review run: in-session reviewer subagent. It read the diff and ran nothing. It found no behaviour difference from `main`, and three low-severity test findings:

1. No test proved that the component makes the registration and title calls. Fixed with two tests that reach `connected`, in desktop and VNC mode.
2. The rewritten close-listener guard missed some receivers. Fixed; it now counts every `.onCloseRequested(` call.
3. The subscribe-once test cannot catch a host identity change. `App.host.test.tsx` covers that, so nothing changed.

## Refused calls

None.

## Not verified

- The API typecheck (see above). No API file changes in the PR.
- `pnpm pre-pr`, the script tests and `pnpm build` ran before the last merge of `main`, which brought only API and docs files. The viewer and package suites and typechecks ran again after it.
- Native smoke on Windows, macOS and Linux. The checklist is in the PR body, unticked.
- The whole API and web unit suites, and the integration suites. Left to CI.
- The bundle was not compared with a build from `main`.

## Decisions for the owner

1. `saveScreenshot` returns the path instead of `void`, so the notice still shows where the file went. A browser host will have to return a file name or similar. OK?
2. `openExternal` is a new required member, so the browser host in W5c needs it (`window.open`).
3. The plan's name `onCloseRequested` was kept, although Tauri's own function of that name must not be used here. A name like `onWindowClosing` would be safer; W2b or W5b could rename it.
4. `devicePrefs.ts` still holds both the Tauri store and the pure helpers that `DesktopViewer` imports. W2b has to split that file before the component can move.
