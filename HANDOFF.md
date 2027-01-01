# Handoff: keyboard for alerts, channels and the monitor editor

Branch `fix/keys-alerts-and-monitors`, made from `fix/shared-parts-joined-26`. No pull request is open.

| Point | Result | In short |
|---|---|---|
| T12 Saving a monitor | One half **was fixed already**, the rest **fixed now** | Already: Save no longer reads the monitor again and takes the form away. It goes to the list of monitors (`monitoring/MonitorEditor.tsx`, `onSubmit`, with `MonitorEditor.leave.test.tsx`). Now: the focus stays on Save while it runs and after a refused save, also after Enter in a field; the result of "Test" is read out; the first read has words in place of a bare spinner; after Retry the focus is on the title of the page. |
| T14 Place lost after Acknowledge | **Fixed now**, on `/alerts` and in the tab Alerts of a device | The buttons stay while the row saves. The focus stays in the row, or goes to the next one when the row leaves the list. |
| T21 Notification channels | **Fixed now** | Each error is read out and tied to its field, and the focus goes to the first wrong field. Fields and bins of the form, and the buttons of the three lists, have names with the object in them. |

## Deviations

1. **"What was typed while the monitor was saved stays" is met by a lock.** The fields take no input while a save runs. That was there before, on purpose, with its own test (`MonitorEditor.loadState.test.tsx`), so nothing can be typed that could be lost. I kept it.
2. **`useRead` and `ReadRegion` are not used in the monitor editor.** The second read is gone, and the change would have been large in a file that somebody else changes too. It uses `StateRegion`, `LoadingState` and `ErrorState`.
3. **The footer of the monitor form now stands outside the locked `fieldset`.** Inside it, Save could not keep the focus. Delete has its own `disabled` for the same time.
4. **The error of the first wrong field can be heard twice:** once as an alert, once as the description of the field that gets the focus. The finding asks for both.
5. **After a bin is pressed by mouse or touch, the focus goes to the Add button, not to a field,** so that no on-screen keyboard opens. By keyboard it goes to the neighbouring field.
6. **The error of a list of addresses or numbers now goes as soon as each row is right.** Before, it stayed until the next Save.
7. **Two existing tests changed.** `AlertsPage.test.tsx` expected the button to be gone while the row saves; that was the fault. `DeliveryPage.records.test.tsx` looks for the Test button by its new name.

## Checks

| Check | Files | Result |
|---|---|---|
| `src/components/alerts/`, `src/components/monitoring/`, `src/lib/i18n/` and the tests of `DeviceAlertHistory`, on the final commit | 185 of 185 | 2575 tests passed |
| `src/components/devices/`, whole folder, on the first commit; no file of this folder changed after it | 452 of 452 | 7905 tests passed |
| The other web tests that read the source from disk (those in the folders above are counted there) | 194 of 194 ran | 193 passed, 1 failed: `keyUsage.test.ts`, on my own change. Corrected; it passed in the first row's run. The other 193 were not run again after that one-line change. |
| `npx astro check` in `apps/web`, final commit | 7013 files | 0 errors, 0 warnings, 513 hints |
| `pnpm pre-pr`, final commit | 71 checks | 71 passed, 0 failed, 0 skipped |

Not run: API, contract and integration tests, because no file under `apps/api` changed. Nothing was looked at in a browser.

One reviewer read the finished difference, one round. It had four findings; all were right and are fixed: Retry inside the monitor form sent the focus to the title, an open row menu lost the focus when the answer came, the stale list error (deviation 6), and the keyboard on touch (deviation 5).

## What was seen red

- T12 and T14: 16 of 17 new tests failed first, because the buttons were gone, the focus was on `body`, or there was no live region. The 17th is a guard for behaviour that was right already.
- T21: 14 new tests failed first: no name, no alert, no `aria-invalid`.
- The review: 4 tests failed before their fix. One of them failed for a wrong reason at first; it was corrected and then seen red against the earlier commit (the focus was on the title).
- `keyUsage.test.ts` failed once on my own change (a key chosen inside `t()`). Corrected, and run again.

## To look at in a browser

1. `/alerts`, with three or more active alerts, the filter on Active. Tab to Acknowledge, press Enter, repeat. The focus is always in a row. The spinner beside the buttons must not make the row jump, also at phone width.
2. The same page with the filter on all states. The row stays, and the focus stays in it.
3. The same page, slow network. Press Acknowledge, open the menu of that row before the answer comes. The menu closes and the focus is on its button.
4. A device with two or more active alerts, tab Alerts: as step 1.
5. `/alerts/delivery`, new email channel with a name and no address, with a screen reader. Press Save. The error is read out and the focus is in the address. Look also at the gaps between the fields while there is no error (an empty region takes its gap back with a negative margin).
6. The same form with two addresses, on a phone. Press a bin. No on-screen keyboard opens.
7. `/alerts/delivery`, with one channel, one routing rule and one escalation policy. Tab through the rows with a screen reader: each button says what it does and to what.
8. `/alerts/monitors/[id]`, slow network, a user who may edit. Press Enter in the name. The focus is on Save while it runs, in Chrome, Firefox and Safari. Let one save fail: the focus is still on Save.
9. The same page, a monitor and a device online. Press Test and run it: the result is read out.
10. The same page, the network off for the first read. Press Retry with the network on again: the form comes and the focus is on the title.

## Decisions for the owner

1. **Should the fields of the monitor stay locked while it saves?** Recommendation: yes. A successful save leaves the page, so anything typed in that time would be lost.
2. **Should an error be heard as an alert and as the description of the field?** Recommendation: keep both; a doubled message is better than a missed one. Decide again after step 5.

## Lines for files of others

- `alerts/ResolveButton.tsx`: it is still `disabled` while its row saves, so a person whose focus is on it loses it. In place of `disabled={disabled}`:
  ```tsx
  aria-disabled={disabled || undefined}
  ```
  with `if (disabled) return;` between `e.stopPropagation();` and `onResolve();` (the other order would open the alert), and `aria-disabled:cursor-not-allowed aria-disabled:opacity-50` in place of the two `disabled:` classes.
- `alerts/NotificationChannelList.tsx`, the Test button (only the names were mine). In place of `disabled={isTesting}`:
  ```tsx
  aria-disabled={isTesting || undefined}
  ```
  with a guard on `isTesting` in its click handler and `aria-disabled:opacity-50` in place of `disabled:opacity-50`.
- Documentation: I found no line that needs a change, after a short search of the page about alerts only.

Seen and left, not part of the three points:
- "Show more" in `devices/DeviceAlertHistory.tsx` is `disabled` while it reads.
- Closing the test panel of a monitor, and deleting a row in the delivery lists, drop the focus.
- A few existing labels in Turkish ("Testi", "Teşekkür") and Spanish ("Resolución", "Prueba") read oddly as button texts. The new names of the Test button begin with the text that is seen, so they repeat it there.

## Release note

Alerts, notification channels and monitors are easier to use with the keyboard and a screen reader. After you acknowledge an alert, you keep your place in the list. The notification channel form reads its errors out and takes you to the first field to correct, and every button says what it acts on. Saving a monitor no longer loses the focus, and the result of a monitor test is read out.

## Pull request text

**fix(web): alerts, notification channels and the monitor editor keep the keyboard's place**

Refs #14905

People who work with the keyboard lost their place after common actions on alerts and monitors, and the notification channel form failed without a word.

- **Alerts** (`/alerts` and the tab of a device): the buttons of a row stay while it saves, `aria-disabled`. Afterwards the focus is in the row that changed, or in the next one when it left the list (`useListFocus`).
- **Notification channel form:** errors are in `role="alert"` regions that are there before the text, tied to their fields. The focus goes to the first wrong field. Address, number and header fields and their bins have names. An error of a whole list goes once every row is right.
- **Delivery lists:** the buttons of channels, routing rules and escalation policies name their object.
- **Monitor editor:** Save keeps the focus while it runs and after a refused save. The test result is in a `role="status"` region. The first read and its failure use the shared states.

New texts are in all 8 languages. The footer of the monitor form moved out of the locked `fieldset`, so that Save can hold the focus; Delete is disabled for the same time.

**Tests:** new tests with real key presses for each of these, each seen red first. `AlertsPage.test.tsx` expected the button to vanish while a row saves and now expects it to stay.
