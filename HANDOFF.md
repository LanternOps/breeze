# Handoff: wave #12358 (W5b), second round

- PR: https://github.com/LanternOps/breeze/pull/14977 (open, not merged; base `main`)
- Branch: `feature/12350-browser-remote-desktop/wave-12358`
- **Final head: `432e67ea1f6f7be5e691f7ad42e58343d78fe37a`**
- `main` was merged first (plain merge) and had not moved at the last push.
- **Hold the merge until the native smoke has passed on Windows and macOS.**
- First round: `handoff/cloud-12358-viewer-hooks`. This file covers only what changed since.

## The six points

1. **End on tab close.** Where the component owns the teardown (`lifecycle` or `media`), every End is a `keepalive` request. It is on its way within microtasks of the `pagehide` handler. The native request has the same arguments and the same request options as before; a test pins both. It does not go through a host function, so no contract member was needed. `host.ts` and the plan (Task 7 and the lines that repeated it) now say: report `pagehide`, never `beforeunload`; the host sends no End of its own. The leave prompt stays as a separate `beforeunload` listener.
2. **`osType`** is optional on `authorized` and drives key repeat, modifier mapping, key names and the Send Keys menu. Absent: as before. A late or changed value is applied without a reconnect. No `previewFeatures`.
3. **Native VNC handoffs.** One test each, after a peer that never connected and after the reconnect deadline. Each fails when its handoff is taken out.
4. **`host.ts` comment.** The `media` comment now says session controls, "Block remote input" among them, work before any picture.
5. **Held chords.** A key that went down while the gate was closed stays unsent until it is released and pressed again. Native unchanged: a test pins that a held chord is still sent on its repeat there.
6. **Plan only.** The gate condition for `previewFeatures` or a monitor picker is under "Global constraints".

## Checks, on the final head

| Check | Result |
|---|---|
| `packages/remote-desktop-ui` `npx vitest run` | 68 files, 1083 passed |
| `apps/viewer` `npx vitest run` | 11 files, 130 passed |
| `npx tsc --noEmit`, both packages | clean |
| Contract tests (all in `pre-pr.py --list-contracts`) | 55 of 55 passed |
| `pnpm pre-pr` | 59 passed, 1 failed: the `@breeze/api` typecheck was killed for lack of memory, no type error printed. Left to CI. |

Viewer build against `main`: CSS byte-identical, same chunk list. `index` JS 375263 to 381944 bytes, `vncClipboard` 31076 to 31160, all others the same size. The `main` build is the one from the first round; the viewer, the package and the lockfile have not changed on `main` since.

## Seen red

Before the code: keepalive (request and tab close), `osType` for Windows and macOS, a late `osType`, a held Alt+F4. With the code taken out: both VNC handoffs, and the release of a Caps Lock pressed before the first frame. The tests for "absent" and native behaviour passed on both sides.

## Refused calls

None. As in the first round, a footer is added automatically to everything posted from here, so the Strix comment is `@strix-security review` plus that footer. If that review did not start, post the line by hand.

## Not verified

- Native smoke on Windows and macOS.
- Whether the keepalive End gets out of a closing tab in a real browser, above all with the API on another origin. The tests check the request only.
- The `@breeze/api` typecheck, the whole API and web unit suites, and the database contract and integration suites: left to CI. This round changes nothing there. CI results were not watched.
- No second reviewer read this round.

## Decisions for the owner

1. **Chords with a held modifier.** If Alt was held before the first frame, a chord with it stays unsent until Alt itself is pressed again, also when the other key is new. Sending the other key alone would be a different command.
2. **Keepalive covers every End of such a host**, Disconnect and sign-out too: the tab can be closed right after those as well.
3. Still open from the first round: decisions 3, 6 and 7. Decisions 1, 2 and 5 are settled by this round.
