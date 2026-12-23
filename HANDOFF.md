# Wave C3b (#14902), round 3: a second tap at the same place

**PR:** #15108, https://github.com/LanternOps/breeze/pull/15108
**Branch:** `feature/14884-shared-ui-parts/wave-14902`. Not merged, issue not closed. Web only.
Rounds 1 and 2: `handoff/cloud-14902-device-more-actions` and `…-r2`. The table of actions in round 1 still holds.

## What was done

1. **`armTouchTailGuard`** in `shared/Dialog.tsx`, beside `armGestureTailGuard`, armed at the same line of `activate` in `shared/ActionMenu.tsx`. Every menu has it.
   - For 500 ms after an item was chosen by touch or pen, a tap that starts within 24 px each way of it is swallowed whole, whatever its `detail`: `pointerdown`, `pointerup`, `pointercancel`, `touchstart`, `touchend`, `touchcancel`, `mousedown`, `mouseup`, `click`, `dblclick`. It listens on `window` in the capture phase, ahead of the page.
   - What pressed is taken from `pointerdown` or `touchstart` in the menu, not from the click. If neither was seen, `(pointer: coarse)` decides.
   - A tap that starts in time and is let go later is swallowed to its end, or its click would still count. The guard stays for that tap only.
   - Touch listeners are passive and `pointerdown` is not default-prevented: a scroll that starts there scrolls.
   - A tap elsewhere, a mouse and a key go through at once. The place stays guarded for the rest of the 500 ms.
   - It goes after its time, on `pagehide` and on `astro:after-swap`. It does not go when only the menu is taken away: a menu can disappear with the choice while its question opens.
2. **Second removal.** While Undo is offered: "This device is already being removed. Use Undo to stop it." (`devices:deviceRecord.removalPending`, 8 languages, with the word the Undo button has in each). Once the 5 seconds are over and the request is being sent, the general message is shown, because Undo is no longer there.

## Double tap in Chromium (touch, API stubbed, real touch events)

Each item was brought to the place of its confirm button. "Forced" sets `detail` to 1 for every press, as is reported for iPhones. After every "nothing", one tap on the button 700 ms later sent exactly one request.

| Item | Window | Count | 120 ms | 300 ms | 450 ms | One tap at 700 ms |
|---|---|---|---|---|---|---|
| Reboot | 375×812 | as it is | nothing | nothing | nothing | – |
| Reboot | 375×812 | forced 1 | nothing | nothing | nothing | sends 1 |
| Reboot | 412×839 | as it is | nothing | nothing | nothing | – |
| Reboot | 412×839 | forced 1 | nothing | nothing | nothing | sends 1 |
| Reboot in safe mode | 375×812 | as it is | nothing | nothing | nothing | – |
| Reboot in safe mode | 375×812 | forced 1 | nothing | nothing | nothing | sends 1 |
| Reboot in safe mode | 412×839 | as it is | nothing | nothing | nothing | – |
| Reboot in safe mode | 412×839 | forced 1 | nothing | nothing | nothing | sends 1 |
| Shut down | 375×667 | as it is | nothing | nothing | nothing | – |
| Shut down | 375×667 | forced 1 | nothing | nothing | nothing | sends 1 |
| Shut down | 412×700 | as it is | nothing | nothing | nothing | sends 1 |
| Shut down | 412×700 | forced 1 | nothing | nothing | nothing | sends 1 |
| Reboot, row menu of the Devices list | 412×839 | as it is | nothing | nothing | nothing | – |
| Reboot, row menu of the Devices list | 412×839 | forced 1 | nothing | nothing | nothing | – |

In round 2 every one of these sent the command at 450 ms. "–": not run.

Also seen at 375 px: a tap on Cancel, elsewhere, less than 200 ms after the choice closed the question and nothing was sent; a swipe that started where the item was, about 80 ms after the choice, scrolled the page; one tap on Deploy software opened its page.

## Seen red

- `touchTail.test.tsx`: 12 of its first 23 tests failed before the guard existed (11 for the behaviour, 1 for a fault in the test's own helper that was then corrected); the 11 that passed hold what must not change.
- My first version of the guard stayed registered after it had swallowed a tap and could take a later key press. These tests showed it; two more were added for it.
- The new text: 2 tests failed before it.

## Two slips of mine, both corrected

- The first resolution of the conflict in `ConnectDesktopButton.tsx` lost the `/**` line that both sides shared, so the file did not compile. The suites showed it before it was pushed.
- The guard's first two commits on the branch have two type errors in `Dialog.tsx` that `astro check` found; the next commit corrects them. The tip is clean.

## Checks (after the last code change)

| Check | Result |
|---|---|
| all of `src/components/devices` (4 shards) | 377 files, 6,066 passed |
| `src/components/shared` and `src/components/remote` | 154 files, 2,410 passed |
| the other users of `ActionMenu`, direct or through the shared list and record parts | 51 files, 756 passed |
| `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 101 files, 1,800 passed, 1 todo |
| `eslint src` (web) | clean |
| `astro check` | 5,497 files, 0 errors, 0 warnings |
| `pnpm pre-pr`, complete | 58 passed, 0 failed, 0 skipped |

All of it, and the double tap table above at 120, 300 and 450 ms, ran on `f82759d203`, the tip of the branch: the last code change and `origin/main` merged after it. The taps at 700 ms, on Cancel, the swipe and Deploy software ran earlier in the round; the guard has not changed since. The API contract tests were not repeated since round 1: no API code changed on this branch.

CI on `f82759d203`: 65 checks passed, 28 skipped, none failed. Main has moved by three commits since (#15122, #15117, #15123). They merge without a conflict and are not in; they touch `DeviceAlertHistory` and `PageHeader`, not the menu.

## What main brought during this round

- **#15113**: two conflicts in `ConnectDesktopButton.tsx`, the list of properties and the signature. Both new properties are kept: `renderMenu` from here, `onPreparingChange` from main.
- **#15121 (Open in browser, off by default)**: conflicts in `ConnectDesktopButton.tsx` and `DeviceActions.tsx`. It adds one more entry to the phone sheet and the compact menu, which this pull request removes. Taking either side of the conflict would have lost that entry on phones, so it is carried over: `renderMenu` hands the host those entries (`more`), and the record's menu puts them right after Connect Desktop. On Linux without a default tool, Connect Desktop itself opens the browser there and says so. The media check starts when the pointer or the focus reaches the menu. New: `DeviceActions.browserDesktop.test.tsx` (8 tests; 3 failed for this reason before the wiring). `ConnectDesktopButton.hosts.test.tsx` no longer opens the two menus that are gone.
- **#15084 (shared filter bar in device lists)**: merged without a conflict.

## Refused or failed calls

No call was refused. A footer is added on the way to every comment I send, so `@strix-security review` is not the only text of its comment. If the review did not start, post the line by hand.

## Not verified

- A real iPhone and a real Android phone. The forced count stands in for the iPhone; its order and timing of events do not.
- On a real device: Connect Desktop, isolation and release, Restart agent.
- A screen reader; Firefox.
- No reviewer has read this round's code, as asked. That includes the carrying over of #15121, which is more than a merge: `ConnectDesktopButton.tsx` (`more`), `deviceRecordMenu.ts` (`more`) and `DeviceActions.tsx`.
- Open in browser on a phone in a real browser; it has tests only.
- Left to CI: the API suites, the rest of the web suite, integration shards, E2E.

## Release note

The device's More actions menu is the same on desktop and phone, and a disabled action says why. A double tap on a menu item no longer confirms the question it opens. Removing a device no longer takes you away from another device you have opened in the meantime.

## Decisions for the owner

None open. One thing to know: a second tap more than 24 px from the first is taken as meant, as decided. A confirm button is about 38 px high, so a tap that lands that far off can still press it.
