# Handoff: keyboard and focus

PR: #15398, https://github.com/LanternOps/breeze/pull/15398 (`fix/keyboard-and-focus`, tip `e149cef46a`). Not merged. No issue closed.

All six points held on main. None needed an API change, a new setting or new words.

## Points

| Point | Held | What changed | Test | Seen red |
|---|---|---|---|---|
| 1. Escape in dialogs | Yes | `Dialog.tsx` no longer reads a disabled button as "busy"; `focusLost()` counts a control that was just disabled. Eleven dialogs that relied on that guess now refuse to close while saving in their own `onClose` | `Dialog.test.tsx`, and "stays open on Escape" in each of the eleven | Yes |
| 2. Add filter | Yes | `FilterBar` remembers the new condition; its chip takes the focus, else "Add filter" | `FilterBar.test.tsx`, 4 tests | Yes |
| 3. Old filter keys | Yes | `useListHashState.ts` writes only on the page it was mounted on | `useListHashState.test.ts`, 2 tests | Yes |
| 4. Script library | Yes | Shared `Dialog` | `ScriptsPage.library.test.tsx` | Yes |
| 5. Service principals | Yes | Shared `Dialog` for all three windows, asks before discarding | `PartnerServicePrincipalsPage.keys.test.tsx` | Yes |
| 6. Focus falls to the body | Yes, every list named | One hook, `shared/list/useListFocus.ts` | `useListFocus.test.tsx` and tests on software inventory, patches, findings, scripts, network changes, organization overview, timesheet | Yes, with the hook switched off |

The rule of point 6: the same control in the same row, else that row's first control, else the row now in its place, else the list's heading or its search. After "Load more" it is the first new row. It does nothing while a dialog is open or when the person pressed elsewhere.

## Checks

Every new test was seen failing first, for the reason it names. Tests use the real components and the keyboard.

| Check | Result |
|---|---|
| Web suite, shard 1/4 | 751 files, 11749 tests passed |
| Web suite, shard 2/4 (`e149cef46a`) | 751 files, 13359 tests passed |
| Web suite, shard 3/4 | 750 files, 10834 tests passed |
| Web suite, shard 4/4 | 750 files, 10870 tests passed, 1 todo |
| `astro check` (web types) | 0 errors, 0 warnings |
| `pnpm pre-pr` (`e149cef46a`) | 58 passed, 0 failed, 0 skipped |
| Chromium, a small page with the shared `Dialog` and `useListFocus` | 9 of 9 steps, including rows drawn twice with one copy hidden |

Shards 1, 3, 4 and `astro check` ran on `e35b0dd176`. After it came two removed baseline lines and a merge of main that touches only reports on the web side; CI covers the final commit.

The first run of shard 2 failed twice. The baseline of hand-written overlays still named the two files fixed here; those lines are gone. `refreshKeepsRows.test.tsx` ("a batch before a refresh that fails") failed once and then passed in eight runs alone, in the same shard in CI and in the second run. The cause is not known.

`Cargo Audit` fails on main too: a new advisory for `zbus`. This branch changes no Rust.

CI on `e149cef46a`: "CI Success" passed and 62 checks passed. `Cargo Audit` failed, as on main. "Portal Dev E2E (non-blocking)" was still running when last read.

## Review summary

Review run: in-session reviewer subagent

It read the diff against main and ran nothing. Findings:

| Finding | Outcome |
|---|---|
| Change site (one device and bulk) also relied on the removed guess, so Escape closed it while saving | Fixed, with two tests |
| `useListFilterHash` had no guard for another page's address | Not changed here; it came with #15395, now merged in |
| The focus rule could scroll the page back after a press | Fixed: it scrolls only after a key |
| In lists without marked rows it could take another item's button of the same name | Fixed: only a unique match counts, and the device grid marks its cards |
| A control above the rows was not found again after a loading state | Fixed |
| Waiting on the heading had no end | Fixed: a key or a press ends it |
| Cancel still worked while a service principal or key was being saved | Fixed |
| A second filter on one field could focus the older chip | Fixed |

Each fix has a test that was seen failing first, except the marked cards of the device grid, which have no test of their own.

The `@strix-security review` comment was posted after the last push. Its answer was not read.

## Refused calls

None of the GitHub writes was refused.

## Not verified

- The pages in a running app with a real API. The browser check used the shared parts on a small test page.
- Safari, Firefox and a screen reader.
- API, agent and integration suites were not run locally; only `apps/web` changed.
- Why `refreshKeepsRows.test.tsx` failed once.
- The marks on the device grid cards have no test of their own.

## Decisions for the owner

The conservative option was taken for each; say so if another is wanted.

1. **Dialogs without their own guard now close on Escape during a save**, as their backdrop and Cancel already did. Dialogs that must stay need the guard in `onClose`.
2. **One test of #15266 was replaced**, because it asked for the opposite of point 1.
3. **The window with a new service principal key closes only with Done.** Escape and the backdrop do nothing, since the key is shown once.
4. **Service principal edit and issue ask before typed input is thrown away.** A double press on Save sent two requests; it now sends one.
5. **The script library also closes on a press on the backdrop**, as other shared dialogs do.
6. **The focus rule applies to every `ObjectList` and to the service principals page**, not only to the lists named.
7. **`useListFilterHash.ts` was not touched.** Its guard came with #15395, now merged in.
8. **The page that creates a configuration policy changes its own path in place.** A list there keeps working but stops writing its state to the address (point 3).
9. **`ScriptExecutionModal.test.tsx` fakes fewer timers**, because jsdom queues one of its own when the focus moves. It still fails when the modal's cleanup is removed.
10. **`Cargo Audit` needs its own fix**: `zbus`, RUSTSEC-2026-0724, patched in 6.9.0.

## Release note

Escape closes a dialog also while its last button is unavailable, and the keyboard focus stays where you work.
