# The phone app: devices ask before they go down, and alerts show their real state

Branch: `fix/phone-alerts-and-devices`, from `origin/main` at `264f33fea7`. No pull request was opened.

| Point | Result | In short |
|---|---|---|
| M3: Reboot and Shut down without a question | fixed now | Both ask with the web's words and the device's name. The result names the device too. Wake asks nothing. |
| M8: the alert page shows an old state | fixed now | Every alert is read on focus and on return to the app. Status, dates and buttons follow that answer. Resolve with an optional note. A colleague who was faster is named. The device is a link. |
| M9: the device page shows the row it came from | fixed now | The page shows the row at once and reads the device by its id on focus. Known values stay; only what the answer carries is replaced. "Open alerts · 3" is text, because the app has no list of one device's alerts. |
| M16: device list | fixed now | Search, status and paging come from the server. "Showing 100 of 240 devices". First load, empty and failed are three states; failed has "Try again". |
| M22: severity only as a colour, no organization | fixed now | "High · Organization · Device" on each row and on the alert page, visible and spoken. |
| Low alerts left out | fixed now, one rest | An empty Active Issues list says that low and info alerts are not listed. The headline above it is `heroCopy.ts`, which is not mine: see "Lines for files of others". |

Nothing was "fixed already". One finding went further than described: the device list counted everything that is not online as "Offline", not only maintenance.

## The rule for "Offline" (M16)

"Offline" is the status `offline` and nothing else, in the list and in Systems. This is what the server's summary counts. The old code counted maintenance and all other states as offline **on purpose** ("is this machine healthy"). That is gone. The status says `maintenance` only until the next heartbeat writes `online`; from then on the device counts as Online (corrected in round 2).

## Deviations

- **Files outside "Yours".** Two existing tests were adapted, because they call `getDevices` or expect its old shape: `src/services/listPaging.test.ts` and `src/services/api.deviceMapping.test.ts`.
- **`api.ts`.** Besides the named functions I added the types they need, `mapDevice` changes that `getDevice` and `getDevices` share, and one new call, `getDeviceOpenCounts`. The single read has no open counts, so the page asks the mobile list for that one device. This call can go once the server sends them.
- **A search asks the core list** (`/api/v1/devices`), not the mobile one. The mobile list matches only the hostname, and only in its exact letter case.
- **Search covers names only.** The old filter also looked at site and operating system, but only in the loaded page. The server does not search those.
- **Order.** Offline devices come first only when the whole list came in one page. A longer list keeps the server's order by hostname; otherwise rows would jump as more arrive.
- **Shut down is offered** only for a connected device: online, or in maintenance and seen in the last 5 minutes (round 2). Every button is off while the status is not known.
- **The question says when a command only waits**, for every status but online.
- **Severity "info"** is shown as Info. The search result used to turn it into Low.
- **A chat card without a device id** no longer opens a device page.
- **The chat's device card** (`DeviceCard.tsx`) uses the server's status words, no longer "warning".

## Checks

All on the last commit of the branch:

- All tests of `apps/mobile`: 206 of 206 files passed; 2829 tests passed, 3 skipped, 0 failed.
- `npx tsc --noEmit` in `apps/mobile`: no errors.
- `pnpm pre-pr`: 61 of 61 checks passed, 0 skipped.
- Not run: the docs site build, and CI (there is no pull request).

## Seen red

- `api.alertAndDeviceState.test.ts` against the old code: 20 of 22 failed, for example `warning` instead of `maintenance` and a resolved alert that counted as acknowledged.
- `DeviceDetailScreen.test.ts` against the old page: 8 of 9 failed (command sent at once, no name, status from the row). One later test, "a fresh read without an address keeps the one the list gave", was red on its own first.
- `AlertDetailScreen.test.ts` against the old page: 11 of 11 failed. Some of them failed because the button or link did not exist yet.
- The tests for the review's findings: 6 failed before the fix.
- **Not seen red against the old code:** the tests of new modules (`freshRecord`, `deviceListCoordinator`, `alertRowCopy`, `nameAlerts`, `searchTargets`, `alertsSlice`) and `DevicesListScreen.test.ts`, which could not load the old screen. Instead I broke the new code in 13 places, one at a time (late answers, second tap, paging, the three states, severity word, kept names). Each one turned at least one test red. `nameAlerts` and `searchTargets` were not part of that.
- Four fixes of the review have no test of their own: metrics state of a reused device page, counts the server could not give, the chat card without an id, and when the Systems page shows the new sentence.

## Review

One reviewer read the finished difference, without running anything. It found no blocker. Fixed: the category vanished after the fresh read; a dismissed alert named nobody; a wrong name could stand for a moment after an acknowledge; a reused device page showed the metrics state of the device before; known counts could vanish; a chat card without an id; the sentence about low alerts was missing in most cases; three statements in the docs. Left, because the files were not mine: the delivery state of a command (done in round 2) and two comments, below.

## What to try on a phone

Nothing was tried on a phone or simulator. Android and iOS both matter for 1, 4 and 9.

1. **Reboot.** An online test device. Tap Reboot, then Cancel: nothing happens. Tap again, close the question with Back (Android), tap again: the question must come back. Confirm: the answer names the device.
2. **Shut down.** An online test device that may go off. The question names it.
3. **Wake.** An offline device with another online device at its site. No question.
4. **Resolve.** An active alert. Tap Resolve, write a long note, turn on flight mode, tap Resolve: an error appears above the sheet and the note is still there. Turn flight mode off and tap again. The keyboard must not cover the buttons.
5. **Back to Systems.** Right after step 4 go back: the alert is gone from Active Issues without a pull.
6. **A colleague is faster.** Two accounts, one active alert. Open it on the phone, acknowledge it on the web, then tap Acknowledge on the phone: it names the colleague.
7. **Coming back.** Open an alert, put the app in the background, resolve the alert on the web, return: status, date and buttons change.
8. **Device list.** An account with more than 100 devices. Search for a device that is late in the alphabet, in small letters. Scroll to the end and use "Show more". Compare the Offline number with Systems.
9. **No network.** Open the device list in flight mode: "Could not load devices." with "Try again". Then load it, go to flight mode and pull: the rows stay with a notice.
10. **Maintenance.** Start maintenance for an online device on the web and wait for its next message: the list says Online, and its page says Online and "In maintenance until …".
11. **Large text and VoiceOver/TalkBack.** Largest system text on Systems, an alert, the device list and the Resolve sheet. With the screen reader, each row says title, severity, organization, device, status and time.
12. **Only low alerts.** An organization whose only open alerts are low: the page must not say that it is all clear.

## Decisions for the owner

1. **Should the device list show maintenance?** I recommend it as a follow-up. The mobile list would have to send `maintenanceUntil` first; its status filter finds a device only until the next heartbeat.
2. **Should the phone search site and operating system again?** I recommend leaving it at names until the server can search them. A search over one page gives wrong "no match" answers.
3. **Should "Open alerts · 3" open these alerts?** I recommend it as a follow-up. It needs a new screen and a route in the navigator.

## Lines for files of others

**Server (`apps/api`)**

- `GET /devices/:id`: send `openAlertCount`, `openTicketCount` and `lanIp`, and send the public address as `publicIp`. Today it is called `lastSeenIp`.
- `GET /mobile/alerts/inbox` and the mobile search: send `device.displayName` and the organization's name.
- `GET /mobile/devices`: search with `ILIKE`, and in the display name too; send `maintenanceUntil`.
- `GET /alerts/:id`: send `category`, as the inbox does.
- `GET /orgs/organizations` gives at most 100 rows, though the phone asks for 200. Names of further organizations can be missing.
- `routes/mobile.ts`, the comment above `GET /devices` says that the phone never reads `nextCursor`. It does now.

**`apps/mobile/src/services/api.ts`**: `sendWakeAction` drops `delivery: 'unconfirmed'`, which the server sends when it could not confirm the magic packet. The page then still says "Wake sent". In the same file, the comment above `fetchPage` says that nobody walks the cursor; the device list does now.

**`src/screens/systems/heroCopy.ts`**: the headline knows only critical, high and medium alerts, so with only low ones open it can still sound all clear. `useSystemsData` now returns `lowerAlertsOpen` for it.

**`src/screens/chat/blocks/alertLike.ts`**: pass the status on, so that the page has its buttons before the read:

```ts
// AlertLike
status?: string | null;
// toAlert
status: (a.status as Alert['status']) ?? undefined,
```

**`src/screens/onboarding/OnboardingScreen.tsx`**, sample alerts: `deviceName: 'PRINT-01', organizationName: 'Acme Corp'` instead of `deviceName: 'PRINT-01 · Acme Corp'`, and the same for `BACKUP-03`. The row now has its own place for the organization.

**`src/navigation/MainNavigator.tsx`**: both detail pages now need only an id. The routes still take a whole object; nothing has to change, but a route by id would be simpler:

```ts
SystemsAlertDetail: { alert: Pick<Alert, 'id'> & Partial<Alert> };
SystemsDeviceDetail: { device: Pick<Device, 'id'> & Partial<Device> };
```

## Release note

**Phone app: safer actions and current alerts**

- Reboot and Shut down now ask first and name the device. Afterwards the app says whether the command was sent, waits for the device, was cancelled, or may not have arrived.
- An alert shows its current status when the phone is online, and who acknowledged, resolved or dismissed it. With the permission to change alerts you can resolve one, with a note. Tap its device to open it.
- A device page shows the device's current status and details when the phone is online, and a running maintenance with its end.
- The device list searches the names of all your devices, shows how many there are and loads more as you scroll. Offline counts the same devices as the Systems tab.
- Each alert shows its severity as a word, its organization and its device. Screen readers read all of it.

## Pull request text

**fix(mobile): devices ask before they go down, and alerts show their real state**

## Summary

On the phone, Reboot and Shut down were sent at the first tap. Alert and device pages showed the row they were opened from, which could be out of date, and the device list filtered only the devices it had loaded.

- **Device page:** Reboot and Shut down ask with the web's words, and question and result name the device. The page shows the list's values at once, reads `GET /devices/:id` on focus and replaces only what the answer carries. Reboot and Shut down are offered only after that read, Shut down only for a connected device. The result is worded from the server's `delivery`, and a request without an answer is not called failed. A running maintenance shows with its end.
- **Alert page:** every alert is read on focus. Status, dates and buttons follow the answer. Resolve takes an optional note, uses the existing route and is offered only with `alerts:write`, which that route already asks for. If a colleague was faster, the page names them. The device is a link.
- **Device list:** search, status and paging come from the server, with its totals. First load, empty and failed are three states. "Offline" now means the status `offline`, as in Systems; it used to include every device that was not online.
- **Alert rows:** severity as a word, organization and device, also for screen readers. An empty list says that low and info alerts are not listed.

An older answer never replaces a newer one: `freshRecord` does this for the two detail pages and `deviceListCoordinator` for the list. Both are plain modules with tests for late answers and failures.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the phone app's Systems tab

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests

All 206 test files of `apps/mobile` pass (2829 tests, 3 skipped), as do its type check and `pnpm pre-pr` (61 of 61).

## Round 2

| Point | Result |
|---|---|
| 1. Shut down can wait without a word | Fixed. Reboot and Shut down are offered only on a device that was just read. Before that, during a re-read and after a failed read, both buttons say "Checking" and are off. `sendDeviceAction` returns `delivery`, `deliverBy` and `cancelReason`; both pages word the result from it: sent, waits, not clear, cancelled. |
| 2. When Shut down is offered | Fixed with the web's rule: `online`, or maintenance and seen in the last 5 minutes. It is checked again at the tap. |
| 3. Maintenance reads "Online" | Fixed. The page shows the connection and below it "In maintenance until …", and redraws when the window ends. `mobile.mdx` and a comment in `deviceListFilters.ts` are corrected. |
| 4. Resolve without the permission | Fixed. New `src/services/alertWritePermission.ts` asks `/users/me`. Without `alerts:write` there is no Resolve. While it is not known the button is off; if the question fails, there is "Try again". Nothing about who may do what changed. |
| 5. No answer reads "Failed" | Fixed. A timeout, a broken connection and a gateway's 502 or 504 say that it is not known whether the command arrived, and to look at the device first. This holds for Wake too. A refusal by the server stays "Failed" with its reason. |

**Choices**

- An answer without `delivery` (an older server), or with a word the app does not know, reads "not clear" and not "sent".
- `queued_live` reads "sent", as on the web: the device is connected and takes the command at its next check-in.
- On the alert page, a failed read before the sending stays "Failed", because nothing was sent. After "not clear" or "cancelled" the button stays usable; it looks for a waiting restart before it sends.
- The result on the alert page now says "Reboot" like the device page; before it said "Restart sent" in every case.
- Without a network the two buttons stay on "Checking", below the notice with "Try again".

**Seen red first:** 28 tests failed on the old code, and the new test file of the permission could not load its module. One of the 28 (Wake) was a mistake in the test's own setup and was corrected. The guard at the tap (point 2) and the redraw at the end of maintenance (point 3) have no test of their own.

**Checks on the last commit:** `npx vitest run` in `apps/mobile`: 206 of 206 files, 2829 passed, 3 skipped. `npx tsc --noEmit`: no errors. `pnpm pre-pr`: 61 of 61. No second review was made.

**To try on a phone, in addition**

1. An online device: open its page, cut its network, wait until the web says offline, then confirm Shut down on the phone without leaving the page. It must say that the command waits. Cancel the command on the web afterwards, or the device goes off when it is back.
2. A person with `alerts:acknowledge` but not `alerts:write`: an active alert shows Acknowledge and no Resolve.
3. Confirm Reboot and cut the phone's network at once: the app must not say "Failed".

The pull request text, the release note, the checks and the lines for others above are up to date.
