# Handoff: browser remote desktop, the page (#12360)

- PR: #15097, https://github.com/LanternOps/breeze/pull/15097
- Branch: `feature/12350-browser-remote-desktop/wave-12360`, tip `4484bfd239`
- Premise check (`apps/web/src/lib/remoteDesktop/browserHost.ts` on `main`): held.
- Work of the previous wave (dependency, lockfile, both Dockerfiles, compose files, import guard, `features.browserDesktop` in `featuresStore`): checked, all there. `pnpm install --frozen-lockfile` works.
- `packages/remote-desktop-ui`, `CHANGELOG.md` and the release notes draft: not changed.

## Size and isolation of the page's script

- Chunk `BrowserDesktopPage`: 156,687 bytes, 48,690 gzip.
- No other chunk of the build imports or names it. On the server side only this route's chunk and the manifest refer to it.
- Reached only through it: `vncClipboard` (31,247 bytes, 10,714 gzip), `vnc` (3,007 bytes, on demand only). noVNC is not among its static imports.

## Differences between the plan and what is on main or was built

1. `createSession`, `mintCode` and `exchange` take no abort signal. A failed launch carries step, reason, status and code, not a message.
2. The host has no `setConnected` and no `onMediaFailure`. The close handler is called `onWindowClosing`.
3. There is one more "not supported" variant than planned: `no-webrtc`.
4. `sentry-block` is on a wrapper around the component, not on the video, since the package may not change.
5. The tab title is put back when a session ends.
6. A media end with detail `stall` is shown on the ended card; `decode` and `present` on the "not supported" card.
7. The ended card tells `lost` (the connection broke) and `failed` (it never started) apart.
8. After a sign-out the card offers Sign in, which leads back to this page, and not Connect again.
9. `globals.css` needed colour tokens for the component, not only `@source`. The web's own `--accent` is too pale for the component's white button text, so it is set inside `.remote-desktop-viewer`.
10. The page tells a malformed device id apart by itself, before any request.
11. The import guard now also starts from the page's own components.
12. The texts inside the shared component stay English.

## Review

Review run: in-session reviewer subagent (one round, read-only). 6 findings, none critical, all fixed with a test:

1. Cancel and Connect again could have two create requests at once.
2. A reconnect that ran out of time was shown as a normal end.
3. No test that the page records the person's activity.
4. The announcement of a problem stayed after the connection came back.
5. An old "connection lost" card could turn into "opened in another tab" much later.
6. A malformed device id was reported as an offline device.

Found by the walk in Chromium: the focused download link made Astro fetch the installer. Fixed with a test.

## Checks

| Check | Result |
|---|---|
| web: `components/remote`, `lib/remoteDesktop`, `sessionActivity`, `pages`, `locales`, `lib/i18n`, `lib/__tests__`, `AdminSessionManager`, `styles`, `featuresStore` | 189 files, 2965 passed, 1 todo |
| web, after the last change: `components/remote/desktop`, `lib/__tests__`, `pages` | 59 files, 933 passed, 1 todo |
| API contract tests | 284 files, 9467 passed, 3 skipped |
| `HEAVY_POOL=4 PRE_PR_JOBS=2 pnpm pre-pr` | 57 passed, 0 failed, 0 skipped; it includes ESLint and `astro check` for the web app. The API is not changed, so it was not type-checked |
| web production build | built |

Left to CI: the whole API unit suite, the whole web suite, the integration tests (no database change).

## Seen red

- All 77 page tests of the first version, against an empty component.
- 5 of the 6 tests for the review findings. The sixth (activity) passed at once, since the code was right; it fails when the wiring is taken out.
- The installer test, without the fix.
- `keyUsage.test.ts`, on keys without a namespace in `launchFailureText.ts`. Fixed.
- With one line of the page broken at a time: ending an unused session (5 failed), leaving within the site (5), `pagehide` (4), second click (1), media check before the flag (6 or more), replay stop (1), late "opened in another tab" (1), synchronous hand-over (5), abort on unmount (2, after the test was made stricter; the first version did not notice).
- **Not seen red:** the tests of `remoteDesktopUrls`, `sessionActivity` and the page's script list.

## Seen in Chromium (built page, small fake API)

- **Flag off:** card "Remote desktop in the browser is turned off", focus on Back to device. API calls: login refresh, user, configuration. No session, no media check result.
- **Not supported** (WebRTC removed): Download Breeze Viewer (focused), Copy link, Back to device.
- **Ready:** card with Connect (focused) and Back to device; no session call.
- **Failed launch:** policy refusal with its own text; unknown code with the general text and no trace of the code; Connect again focused.
- **Connecting:** Cancel focused.
- **Connected, no device behind it:** slim dark bar with "Remote desktop: <name>" and End session, under it the component with its own connection error; readable in light and dark. End session: one end request, then "Session ended".
- The code and the token were not in the DOM, URL, history state, storage or script-readable cookies.
- The console shows one line about `/config/preview-features`, caused by the fake API's empty answer.

## Refused calls

None. The PR, the review comment and the `@strix-security review` comment were all posted. The review bot's answer and CI were not waited for.

## Not verified here

- A real device (video, input, clipboard, reconnect)
- Firefox, Safari
- `e2e-tests/tests/remote-desktop-browser.spec.ts`: written, **did not run**. It and its page object type-check (in a copy of the folder, where other files had errors from missing helpers)
- A screen reader
- The end request sent while the tab closes, against an API on another origin
- The Docker image build

## Decisions for the owner

1. **End session bar.** The component has no Disconnect while it is connected (the native app closes its window). The page adds a slim bar with the name and End session. Alternative: a button in the shared toolbar.
2. **Short click guard (600 ms)** on a card that takes the place of a button or of the remote screen, so a click meant for the old one does not start or end something.
3. **What counts as activity:** presses, touches and keys. Mouse movement, scrolling and focus are not recorded here, since the rule accepts them only outside its warning window, which only `AdminSessionManager` knows. Someone who only watches is signed out like on any other page.
4. **Closing the tab while the create request is under way:** the page can't learn the new session's id, so it can't end it. The server's own clean-up has to.
5. **Create that takes over 30 seconds:** the page gives up and ends the session if the answer still comes. A new attempt can overlap with it.
6. **Offline device:** create answers 400 without a code. The page shows the offline text for a 400 at that step. A code from the server would be better.
7. **Refused exchange:** the package reports no status, so the page shows the general text.
8. **English texts in the component**, its error screen included, need its own translation work.

## One private note for the orchestrator

See `apps/web/src/lib/remoteDesktop/launchDeps.ts`.
