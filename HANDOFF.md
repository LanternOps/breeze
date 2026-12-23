# Handoff: wave W5c, browser host for the remote desktop, round 2

PR: #15078, https://github.com/LanternOps/breeze/pull/15078
Branch: `feature/12350-browser-remote-desktop/wave-12359`, base `main`. Not merged, issue not closed.

## Round 2

- `browserHost.ts`, `checkPicture`: silent polls count only while the video has data and a size, and start again at 0 otherwise. The comment line on the accepted price is in.
- The grace is two polls in a row, one second apart, so it lasts one to two seconds from the moment the picture arrives.
- `docker-compose.override.yml.dev`: the four mounts are in the `web` service. The compose contract test now checks this file and `docker-compose.dev.yml` for the package.
- No other compose file or script lists the packages of the web container. `docker-compose.override.yml.worktree` lists them for `portal` only and is merged over the dev override.
- The two accepted cases are under "Not covered" in the PR body.
- Red first: 4 of 50 host tests and 1 of 8 mount tests failed; the callback test failed on its precondition, that nothing opened input before the callback.

## State

Plan tasks 4 to 7 are done, one commit each, then one review-fix commit and merges of `main`. Nothing imports the modules yet. `packages/remote-desktop-ui` is unchanged.

The premise held: the hooks the wave builds on are on `main`.

## Where the code differs from the plan

- `setConnected` is gone. The component has no status prop, so the host derives "connected" from `registerSession` / `unregisterSession`.
- `onMediaFailure` and `strings` are gone. The component reports through `onEnded`; `host.ts` has no strings.
- A failed launch carries reason, status and error code, not a message. The texts belong to the page wave, so create shows no toast.
- Launch steps take no AbortSignal. A step gives up after 30 s; create itself is never cancelled, so a late session can still be ended.
- An exchange refusal carries no status: the package function returns null.
- The device is claimed at `sessionEnd.track`, not at `registerDevice`.
- Preference keys follow the component: `device:<id>` and `defaults`.
- One extra watchdog limit, `stallKeyframeMs`. `onNoMedia` does nothing in this host.
- The preflight has a 10 s limit; an offer that never comes counts as no WebRTC.
- Commits say `Refs #12359`; only the PR body closes the issue.

Back/forward cache: on `pagehide` the host disconnects and closes its channel; on a restored `pageshow` the page loads again.

## Existing files changed

`apps/web/package.json`, `pnpm-lock.yaml`, `apps/web/Dockerfile`, `docker/Dockerfile.web`, `docker/Dockerfile.web.dev`, `docker-compose.dev.yml`, `docker-compose.override.yml.dev`, `apps/api/src/config/composeBindMounts.test.ts`, `apps/web/src/lib/runActionAllowlist.ts`. CI path filters needed no change.

## Review

In-session reviewer subagent, one pass. Six findings (four behaviour bugs, one duplicate report, two weak tests counted as one). All changed with tests; see also decision 1.

## Checks

| Check | Result |
|---|---|
| Web: new modules, import guard, `no-silent-mutations` | 7 files, 504 passed |
| API: contract suite, round 1 only | 284 files, 9466 passed, 3 skipped |
| API: Dockerfile and compose contracts | 18 files, 432 passed |
| `pnpm pre-pr`, before the last merge of `main` | lint and contract scripts: 57 passed; API typecheck: killed, out of memory, left to CI; stopped there |
| `astro check` (web), final tree | 0 errors, 0 warnings |
| Typecheck of the changed API test file alone, final tree | clean |
| Web production build, round 1 only | passed |
| Preflight in real Chromium | `ok` |
| Host and watchdog in real Chromium, H.264 loopback from a canvas | first frame reported once; 20 s of still picture, no keyframe request, no end |

Seen red first, against stubs: preflight 18 of 18 failed; watchdog 16 failed, 7 passed; launch 41 failed, 2 passed; host 37 failed, 4 passed; review fixes 8 failed, 129 passed; Dockerfile contract 4 failed.

Broken on purpose, each caught by a test: watchdog (arriving guard, step cap, unknown packets, dispose); launch (wait for the previous create, late End, error-code filter, logging the error); host (reload, claim order).

Refused calls: none for the PR and its comments.

## Not verified

- Firefox and Safari. Their offers in the tests are hand-written.
- A real device. The loopback used a canvas as the remote screen, inside one browser.
- A stall in a real stream. Only the good and the idle picture ran in a browser; stalls are unit-tested.
- Whether the keepalive End gets out across origins when a page closes.
- A running dev stack with the new mounts.
- Docker image builds, the full API typecheck, and the API and web suites as a whole: left to CI.

## Decisions for the owner

1. One private note for the orchestrator: `apps/web/src/stores/auth.ts` (`apiLogout`).
2. A page closed while create is still pending cannot end that session, because it has no id yet. **Recommend** leaving it to the stale-session cleanup.
3. The package's exchange function takes no signal and returns no status. **Recommend** adding a status there, so the page can tell "expired" from "server error".
4. Claiming the device at `sessionEnd.track` means a second tab learns of the first only once its session starts. **Recommend** keeping it.
5. All watchdog limits are provisional: 15 s to the first packets, 5 s to decode, 3 s to present, 2 s to a keyframe request, 8 s to a stall. **Recommend** tuning them on real devices before the page is reachable.

## For the page wave (W5d)

- Call `launch.abort()` on `pagehide`, on unmount and when the host reports `signed-out`, for as long as the page lives. After `connected` the caller owns the session.
- Add the Tailwind `@source` for the package.
- The planned plain `Layout` does not record shared activity, so another idle dashboard tab could sign out and end an active remote session.
