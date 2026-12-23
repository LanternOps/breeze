# Wave C3b (#14902), round 2: double taps, Undo, late answers

**PR:** #15108, https://github.com/LanternOps/breeze/pull/15108
**Branch:** `feature/14884-shared-ui-parts/wave-14902`. Not merged, issue not closed. Web only, no API change.
Round 1 is in `handoff/cloud-14902-device-more-actions`; its table of actions still holds.

## Read this first

**A second tap that the browser counts as a new press still answers the question.** The guard works from the browser's own count of presses (`detail`). In Chromium a second tap after 120 or 300 ms counts as the second of a pair and is swallowed. After 450 ms it counts as a new press, and if it lands on the confirm button the command is sent. See decision 1.

## The points

1. **Double tap (must fix).** `armGestureTailGuard` is exported from `Dialog.tsx` and armed in `activate` of `ActionMenu.tsx` for `event.detail > 0`, before `onSelect`. Every menu has it.
2. **Safety rules without a test (must fix).** Tests added; each fails when the rule is broken on purpose (list below).
3. **Reboot confirmed while a script is being sent.** The question stays open and a message says "Another action is still being sent. Try again in a moment." (`devices:deviceRecord.actionBusy`, 8 languages). The confirm button works again when the request is done. In the page's own question (Delete permanently) the button waits instead; Cancel works. A script chosen meanwhile keeps the picker open, with what was typed.
4. **Late answers.** After Remove or Delete permanently of A the page goes to the list, and after a script on A the address is written, only while A is still shown; also when the person has gone to a page that is not a device. The message names A. If a permanent delete of A is refused because the uninstall is not confirmed and A is no longer shown, the message is "Failed to delete A", not the question "Delete anyway?" over B.
5. **44 px.** Items of `ActionMenu` are at least 44 px high with `pointer-coarse:`. Measured: 44 (60 and 76 with more lines) by touch, 32 and 48 with a mouse, as before.
6. **Docs** say both names, "More actions" and "Actions". The unused import of `isCommandQueueable` is gone; the comment that named it is corrected.

**Added after the review:** Remove and Delete permanently could be confirmed again while Undo was shown. Each had an Undo of its own, so undoing one did not stop the other. The second one is refused now until the first is undone or answered.

## Double tap in Chromium (touch, API stubbed, real touch events)

Each item was brought to the place where its confirm button appears. "Sent" is what the double tap sent.

| Item | Window | Gap | `detail` | Before | After |
|---|---|---|---|---|---|
| Reboot | 375×812, 412×839 | 120, 300 ms | 1, 2 | `POST …/commands {"type":"reboot"}` | nothing, question open |
| Reboot | 375×812, 412×839 | 450 ms | 1, 1 | sent | **sent** |
| Reboot in safe mode | 375×812, 412×839 | 120, 300 ms | 1, 2 | `POST …/commands {"type":"reboot_safe_mode"}` | nothing, question open |
| Reboot in safe mode | 375×812, 412×839 | 450 ms | 1, 1 | sent | **sent** |
| Shut down (menu scrolled) | 375×667, 412×700 | 120, 300 ms | 1, 2 | `POST …/commands {"type":"shutdown"}` | nothing, question open |
| Shut down (menu scrolled) | 375×667, 412×700 | 450 ms | 1, 1 | sent | **sent** |
| Reboot in a row menu of the Devices list | 412×839 | 120, 300 ms | 1, 2 | `POST /devices/bulk/commands` | nothing, question open |
| Reboot in a row menu of the Devices list | 412×839 | 450 ms | 1, 1 | sent | **sent** |

In every "nothing" case one tap on the confirm button 700 ms later sent exactly one request. That the guard ends with the next new press, that keys are unaffected and that links still navigate is held by unit tests. An item that opens a page (Deploy software) opened it in the browser at 375 and 1280 px. No item opens a second menu today; the guard acts only on presses with `detail` 2 or more, so it would not stop one.

These runs were made before the changes that followed the review; `ActionMenu.tsx` and `Dialog.tsx` did not change after them. The run of point 3 in the browser (375 and 1280 px: question open, message shown, nothing sent, then one request) was made then too.

## iPhone

I know no source that settles how iOS Safari counts taps in `detail`. A public reproducer (`pixelverse-llc/ios-safari-click-detail-reproducer`, linked to WebKit bug 298652) says that it is always 1 in click events there. I could not read the bug. **If that is so, the guard does nothing on an iPhone and point 1 is still open there.** Please try it on a real one.

## What is left of `MenuSlot.tsx`'s reasons

- A menu button that is busy or cannot open, with the reason: still needed.
- Word of when the menu opens and closes (isolation is asked for only while it is open): still needed.
- Item height: no longer missing in `ActionMenu`. `MenuSlot` never dealt with it. Icons are still missing there.

## Seen red

Before the fixes: 4 tests of the menu (double press ×3, height) and 10 of the page (point 3 ×3, point 4 ×7). For the review's findings: 6 more, then fixed.

Faults put in on purpose, one at a time, with the number of tests that failed; all taken out again:

| Fault | Failed |
|---|---|
| Undo of Remove does not stop the request | 3 |
| Undo of Delete permanently does not stop the request | 3 |
| Page sends Reboot and Remove to the first device | 4 |
| Page sends the script to the first device | 2 |
| Row remembers the first device | 3 |
| Row keeps its question over a change of device | 3 |
| Page takes a second press (`actionInProgress`) | 4 |
| Row takes a second press (`running`) | 1 |
| Row looks at drawn state instead of `running` | 1 |
| A confirmed action does not hold the row | 1 |
| A second removal is accepted | 2 |
| The script picker does not ask whether something is being sent | 2 |

Two of these passed unnoticed with my first tests (row remembers the first device, a confirmed action does not hold the row); the tests were extended until they failed.

## Review

Review run: in-session reviewer subagent (one, the new commit only, reading only). No wrong-device request and no doubled request that the commit adds. Eight findings:

- Fixed: second removal during Undo; the page's question said "Processing…" for another action's request; a refused script closed the picker; an address with the id in capitals counted as another device; the type of `onAction` in `DeviceDetails` hid the answer `false`.
- Left, both older than this change or rare: "Delete anyway?" does not wait for another action that is being sent; a removal that ends while the person's next page is still loading can still take them to the list.
- Left: the message for a refused delete of a device no longer shown does not give the reason.

The fixes after the review were not reviewed a second time.

## Checks (after the last code change)

| Check | Result |
|---|---|
| all of `src/components/devices` (4 shards) | 375 files, 5,960 passed |
| `src/components/shared`, `src/components/security` and the other users of `ActionMenu`, direct or through the shared list and record parts | 192 files, 2,536 passed |
| `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 101 files, 1,808 passed, 1 todo |
| `eslint src` (web) | clean |
| `astro check` | 5,472 files, 0 errors, 0 warnings |
| `pnpm pre-pr`, complete | 58 passed, 0 failed, 0 skipped |

All of it ran on e9b2b300c3, the tip of the branch: the last code change and `origin/main` merged after it. Main has moved by one commit since (agent code only); it is not merged. The API contract tests were not repeated: no API code changed on this branch.

## Refused or failed calls

No call was refused. A footer is added on the way to every comment I send, so the comment `@strix-security review` does not consist of that line alone. If the review did not start, post the line by hand.

One slip: a run with a planted fault was cut off and left the fault in the working copy. I found it before the commit and took it out; it was never pushed. The commit was compared with git after the next full run of faults.

## Not verified

- Point 1 on a real phone, above all an iPhone.
- On a real device: Connect Desktop, isolation and release, Restart agent.
- A screen reader; Firefox.
- Left to CI: the API suites, the rest of the web suite, integration shards, E2E.

## Release note

The device's More actions menu is the same on desktop and phone, and a disabled action says why. A double tap on a menu item no longer confirms the question it opens. Removing a device no longer takes you away from another device you have opened in the meantime.

## Decisions for the owner

1. **A second tap after about 300 ms, and iPhones.** I did what the brief describes and no more. To cover both, `ActionMenu` could also ignore a touch at the same place for about half a second after an item was chosen, whatever its count. That bends the rule that the next real press always works, for that place and time only, and it changes every menu, so I left it to you. I recommend it for these actions.
2. **"Another action is still being sent" is also the message for a second Remove during Undo.** It is true but not very exact; a text of its own is one more key.
