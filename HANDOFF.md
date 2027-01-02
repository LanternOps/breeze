# The phone app: the ends of six packages joined

Branch: `fix/phone-clean-up`, from `fix/phone-joined-1`. No pull request was opened. Nothing was tried on a phone.

| Point | Result |
|---|---|
| 1. Drafts at sign-out | **Fixed now.** `services/auth.ts` removes them, only when the person taps Sign out. The older effect in the timer bar stays for now: its file is not mine, lines below |
| 2. Sign-in page after a timed-out second factor | **Fixed now.** The sign-in page opens, not the server choice, also after "Sign in with a different account" |
| 3. One rule for issues | **Fixed now.** Pill, headline, strip and alert card use `issueRule.ts`. The headline no longer says "all healthy" while a low alert is open |
| 4. Spoken names | **Fixed now:** avatar, model switch, "Billable", "Tap to retry". **Was fixed already:** History and New chat (`ChatHeader.tsx`), the sign-in error (`LoginScreen.tsx`) |
| 5. Onboarding samples, "iOS Settings" | **Fixed now:** the samples. **Was fixed already:** the banner names iOS or Android by the phone (`screens/approvals/queueMessages.ts`) |
| 6. Wisp settings and late answers | **Fixed now** |
| 7. Small ends | **Fixed now:** unused biometric code, status of a chat alert, unconfirmed Wake, comment above `fetchPage`, acknowledge kept when the address is refused |
| 8. Saved approvals and the clock | **Fixed now.** The server's clock decides |
| The joined work read as a whole | **Done.** Five small differences fixed, the rest listed below |
| `features/mobile.mdx` | **Corrected** from top to bottom |

No point was left out.

## Found when reading the joined work

**Fixed**

- **A command without an answer.** A 408 or a 520 to 524 on Reboot, Shut down or Wake read "Failed"; for a ticket and the timer the same answer already counted as "no answer". Now all use one list, and the page says "Not clear".
- **A third clock.** The Wisp thread measured the end of an approval with the phone's clock. It now uses the server's, like the approval page.
- **"Could not refresh".** The findings list, a finding and the ticket list use the shared line with "Try again" that alerts and devices use. Before, the findings showed the technical message in red, without another try.
- **Words.** "Could not refresh … What you see may be out of date." is the same for tickets, devices, alerts and findings. The end of both long lists says "Showing 50 of 213 …", "Show more" and "Could not load more …".
- "Couldn't load tickets" and "Couldn't refresh" (device metrics) now say "Could not", like their neighbours.

**Listed, not changed**

- **The same answer check in five forms:** `freshRecord.ts` (alert, device), `ticketReader.ts`, `deviceListCoordinator.ts`, the request ids in the stores, and the counters in Home, Wisp, the timesheet and the model picker. `freshRecord` and `ticketReader` could become one. The findings list and a finding have no such check: of two reads, the last answer wins.
- **Growing pauses in four places:** `timerBarLogic.ts`, `systemsRealtime.ts`, `SystemsScreen.tsx` (after an acknowledge) and the check of the session. Each has its own steps for a reason; a shared helper would save few lines.
- **"Signed out meanwhile" in four forms:** the session number in `services/sessionGeneration.ts`, the request ids, the number in `ticketDrafts.ts` and the owner of the time queue. They guard different things.
- **Colours of a severity:** four copies paint high red and low amber (`IssueRow`, `RecentRow`, `AlertDetailScreen`, `SearchSheet`), unlike the pill, strip, headline and card. See decision 1.
- **Chat and Wisp** treat only 502 and 504 as a lost connection (`isStreamLostError`). The longer list would change when Retry reads first, so I left it.
- **Ticket page:** it keeps its own "could not refresh" box, because that one is announced as an alert and has its own spoken name. Only its words changed.
- **Words still mixed:** "Couldn't" and "Could not" on approvals, search, history and location; "Retry" on attachments and the session banner, "Try again" elsewhere.
- **An alert action without an answer** says that it failed, with the reason. It can be tapped again without harm, unlike a restart.

## Deviations

1. `SystemsScreen.tsx` got one line: it passes to the headline that lower alerts are open.
2. A high alert is now amber in the bar at the top of Systems and on the chat card, and a low one grey on the card. It follows from one rule.
3. Point 8 was committed before point 7.
4. `selectSigningOut` stays in `ticketsSlice.ts`, because `TimerBar.tsx` still reads it. Until its effect goes, drafts are removed twice at a sign-out. That does no harm.
5. A status that the app does not know is left out of a chat alert, so the page reads it from the server.
6. The value of the old "Biometric" switch stays unused on the phone. It is only "true" or "false".
7. The handoff branch has several commits, because the state was pushed while working. Each holds only this file.
8. **A mistake of mine, corrected:** the commit of point 4 had replaced the five billing tests of `SuggestionConfirmSheet`. The reviewer found it. They are back unchanged, with the test for "Billable" beside them.
9. **Point 2 is built differently from the lines in the sign-in package.** The navigator now remembers that a server was chosen. This also covers "Sign in with a different account", which led to the server choice too.
10. **Left from the review: a failed Wisp save.** It shows the value from before the save until Settings is opened again, also when a newer read was dropped for it. The ticket settings behave in the same way, and the point asked for their pattern.
11. **Left from the review: an acknowledge refused for the address.** The alert stays hidden with "Couldn't confirm 1. Will retry.", as after an expired session or too many requests. Before, it came back at once, but the acknowledge was lost.

## Checks

| Check | Result |
|---|---|
| `npx vitest run` in `apps/mobile` | 235 of 235 files, 3318 tests passed, 3 skipped (the same 3 as before), 0 failed |
| `npx tsc --noEmit` in `apps/mobile` | no errors |
| `pnpm pre-pr` | 61 passed, 0 failed, 0 skipped |
| Review | one reviewer, one round, 6 findings: 3 fixed, 1 listed as decision 1, 2 left with a reason (below). The fixes were not reviewed again |

Not run: the build of the documentation site, and CI.

## Seen red

All of these failed on behaviour before the change, then passed:

- **Point 1:** the drafts were never removed by `auth.ts` (called 0 times).
- **Point 2:** the server choice opened instead of the sign-in page.
- **Point 3:** 6 tests, for example a resolved alert counted in the pill, and "all healthy" with a low alert open.
- **Point 4:** 4 tests for the missing names.
- **Points 5 to 8:** 9 tests: onboarding 1, Wisp settings 4, saved approvals 1, Wake 1, acknowledge 1, chat alert 1.
- **The joined work:** 6 tests: a 408 read as "failed", the approval judged by a fast phone clock, the ticket list without the shared line, and the words at the end of the list.
- **Not seen red:** the test for the two findings pages. Its first run failed on a wrong mock in the test, not on behaviour.
- **The review:** 1 test for leaving the second factor of the first sign-in. The test for "Billable" was rewritten, and failed when the name was changed.

## To look at in a browser

Nothing here runs in a browser except the documentation:

1. Data: the documentation site of this branch. Open **Features > Mobile App** and read "What Counts as an Issue", "Remote Actions" and "Navigation". The tables and lists are drawn correctly.

Everything else needs a phone: see "To try on a phone".

## Decisions for the owner

**New**

1. **One colour for each severity?** Since point 3 the bar at the top of Systems paints a high alert amber, while its row just below, the alert page and search still paint it red, and low amber. Recommendation: one shared colour from `issueRule.ts`, with high in amber everywhere.

**Still open from the six packages**

2. **A 409 when the app starts** signs the person out; while the app is open it does not. Recommendation: the same rule in both cases, as a change of its own.
3. **A timer that was started offline** is lost when the session ends by itself. Recommendation: keep it, but first store whose timer it is (lines below).
4. **A key against double entries** for new tickets, comments and timer starts. Recommendation: let the API accept one.
5. **Order of Closed tickets:** by the day they were created, as on the web. Recommendation: by last change, on both.
6. **When a reply counts as read:** when the page has drawn it. Recommendation: keep it, and add "up to this comment" to the API if it should be stricter.
7. **Maintenance in the device list.** Recommendation: yes, once the server sends `maintenanceUntil`.
8. **Search by site and operating system.** Recommendation: wait until the server can search them.
9. **A list behind "Open alerts · 3".** Recommendation: yes, as a follow-up. An open low alert older than a day is in no list today.
10. **Keep unsent chat messages when the app is closed.** Recommendation: no, until somebody asks.
11. **Stop in the Wisp thread.** Recommendation: yes, as a small follow-up.
12. **Severities in `/mobile/summary`,** for exact numbers in a very large fleet. Recommendation: yes, with the next change there.

## Lines for files of others

**`apps/mobile/src/components/TimerBar.tsx`:** remove the import of `clearTicketDrafts`, the use of `selectSigningOut`, and the effect that clears the drafts. After that, `signingOut` and `selectSigningOut` in `store/ticketsSlice.ts` can go, with their test.

**`apps/mobile/src/services/authedFetch.ts`,** in `fetchWithAuthRefresh`. Without it, approvals, search and Systems say "Invalid or expired token" when the address is refused:

```ts
const { refreshAccessTokenDetailed, currentAddressRefusal } = await import('./api');
// before `if (refreshed.kind !== 'refreshed') return res;`
const refusal = refreshed.kind === 'refused' ? currentAddressRefusal() : null;
if (refusal) {
  return new Response(JSON.stringify({ error: refusal.message, code: refusal.code }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' },
  });
}
```

Tests that mock `./api` need `currentAddressRefusal: () => null`.

**`apps/mobile/src/services/aiChat.ts`:** the same in `authedFetch`, and in the stream before `emitHttpError(xhr)`:

```ts
const refusal = refreshed.kind === 'refused' ? currentAddressRefusal() : null;
if (refusal) {
  opts.onError(new StreamHttpError(refusal.message, 401, { error: refusal.message, code: refusal.code }));
  return;
}
```

**`services/localTimer.ts`, `components/TimerBar.tsx`, `services/auth.ts`,** for decision 3, together and in this order: store the user id with the timer; drop a timer of somebody else at sign-in, as `reconcileQueueOwner` does for the queue; then move `LOCAL_TIMER_KEY` in `clearAuthData` to the part for a deliberate sign-out. The last step alone would give the timer to the next person on the phone.

**Server (`apps/api`)**

- Second factor: send the code `mfa_session_expired`. The app accepts it already.
- `GET /devices/:id`: send `openAlertCount`, `openTicketCount`, `lanIp`, and the public address as `publicIp`.
- `GET /mobile/alerts/inbox` and the mobile search: send `device.displayName` and the organization's name.
- `GET /mobile/devices`: search with `ILIKE`, also in the display name; send `maintenanceUntil`.
- `GET /alerts/:id`: send `category`.
- `GET /orgs/organizations` gives at most 100 rows; the phone asks for 200.
- `routes/mobile.ts`: the comment above `GET /devices` says that the phone never reads `nextCursor`. It does now.

**`apps/mobile/src/navigation/MainNavigator.tsx`,** optional: the alert and device pages need only an id.

```ts
SystemsAlertDetail: { alert: Pick<Alert, 'id'> & Partial<Alert> };
SystemsDeviceDetail: { device: Pick<Device, 'id'> & Partial<Device> };
```

**Documentation:** nothing outside `features/mobile.mdx`.

One private note for the orchestrator: `apps/mobile/src/store/approvalsSlice.ts`

## To try on a phone

One person can walk this from top to bottom. Do it once on an iPhone and once on Android.

**What you need**

- A test server with a partner, two organizations and more than 100 devices. One device is online and may restart and go off; one is offline with another online device at its site.
- Account T: technician, password only. Account S: text message as second factor. Account L: may acknowledge alerts but not change them.
- A second phone with T signed in, a browser with a second technician, and a customer contact at `example.com` who can reply to tickets.
- Tickets A and B open, and more than 50 closed ones. In the first organization: three high alerts, one low, and an open Fleet Hygiene finding. In the second: every device online, and only one low alert.
- An assistant that can ask for approvals, and one connected app.

**A. Sign in**

1. New installation, account S. Choose the server and sign in. "We sent…" appears, and one message only. Resend counts down from 30, also while the app is in the background.
2. Tap "Sign in with a different account": the sign-in page opens, not the server choice. Sign in as S again, wait 6 minutes, then enter a code. The sign-in page opens, not the server choice, with "This sign-in timed out. Start again." and the address.
3. Sign in as T. With the phone in light mode, the clock and battery are readable on every page.
4. Android, notifications not allowed: the banner names the Android settings. Allow them.

**B. Home**

5. The strip says the same number of issues as Systems. The low alerts are not counted.
6. Ask "how is my fleet?". The card says "20 of N devices shown" when it looked at a part. Ask for the open alerts: a high one has an amber dot. Tap the alert card: its buttons are there at once.
7. Flight mode, send "test one": "This may not have been sent." Flight mode off, Retry: the message is there once, with an answer.
8. Ask for something that takes 20 seconds. Flight mode at the first word, wait, flight mode off. The full answer comes, and the question is there once.
9. Ask for a long answer and tap Stop. The text so far stays.
10. On a slow connection tap one conversation in History, then at once another. The second one opens.
11. An organization without AI budget left: the reason appears, not "No reply."
12. A Wisp thread older than two hours: reply, and the answer comes in the same thread. In flight mode the reason and Retry appear.

**C. Approvals**

13. One request: the organization's name, "Expires in … min" and the ring. Set the phone's clock one hour ahead, close the app and open it in flight mode: the waiting request is still there. Set the clock back.
14. Request A open, a push for B arrives: A stays, with "Show it". Tap the notification: B opens.
15. A open, press Approve, and let B arrive while the phone asks for your face or finger. Confirm: B comes up with a line that names A, and nothing is green over B. Tap twice quickly: no second question opens.
16. B open, deny A in the browser, then tap the push for A. B stays, with a message about A.
17. B open, network off, tap a push for A: "Couldn't load another request." Network on, "Try again": A opens.
18. Approve the only request. Green appears only after the answer.

**D. Systems**

19. Tap the second organization. The top says "lower-severity alerts open", not "all healthy". Go back to all organizations.
20. Open the finding from Active Issues. Flight mode, pull down: the finding stays, with "Could not refresh this finding…" and "Try again".
21. Device list: search for a device late in the alphabet, in small letters. Scroll, use "Show more", compare Offline with Systems. In flight mode pull down: the rows stay with a notice.
22. The online device: Reboot, Cancel: nothing happens. Reboot, confirm: the answer names the device. Confirm Shut down and cut the network at once: it says "Not clear", not "Failed".
23. The page of an online device: pull the device's cable, wait until the web says offline, confirm Shut down: it says that the command waits. Cancel it on the web.
24. Wake for the offline device: no question, and the answer names the relay.
25. Start maintenance on the web: the device page says Online and "In maintenance until …".
26. Open an alert, acknowledge it on the web, then tap Acknowledge: the colleague is named. Resolve another with a long note; the keyboard does not cover the buttons. Back in Systems it is gone.
27. Swipe an alert to acknowledge it, in flight mode, and close the app. Open it with a network: the acknowledge is sent.
28. Sign in as L on the second phone: an active alert has Acknowledge but no Resolve.

**E. Tickets and Time**

29. Ticket list: tap Closed. The open tickets disappear at once; the end says "Showing 50 of …" and more load while you scroll. In flight mode pull down: the notice reads like the one in the device list.
30. Ticket A: one tap on Resolved opens the note. Close the box again.
31. Lock the phone, let the customer reply, unlock: the reply appears, then the dot goes away. Repeat with an approval over the ticket: the dot goes only after the approval has closed.
32. Type an internal note in A, close the app, open A: the note is there, still internal. Add only a photo and let a live chat start: it stays internal.
33. New ticket, type, go back, open it again: "Draft restored".
34. On a very slow connection tap Create ticket and close the app. Open New ticket: the warning appears, and "Open ticket list" shows the newest first.
35. Start a timer on A, flight mode, stop it: "Send now" appears after 3 seconds. Flight mode off: it is sent, with the time of your tap.
36. Start a timer on A, open B, tap "Start timer here": A has one entry with an end, B runs. Repeat in flight mode.
37. Close the app with a timer running, open it in flight mode, then go online: the bar shows the timer.

**F. Settings and sessions**

38. Close the app, open it, flight mode, open Settings: "Could not load …" with "Try again", and "Not loaded" for ticket messages. Flight mode off, "Try again".
39. On a slow connection change a Wisp setting at once after Settings opens, close Settings and open it again: your value stays.
40. Lock for over a minute: the phone asks for your face, finger or passcode. There is no "Biometric" switch.
41. Write a note in ticket A. End the session from the browser, and wait up to 15 minutes: "Your session has ended. Sign in again." with the address. Sign in as T: the note is still there.
42. Tap Sign out and sign in again as T: the note is gone.
43. Change the password in the app: the sign-in page says so. Sign in with the new one.
44. A partner with an IP allowlist: leave the allowed network for 15 minutes. You stay signed in. Close and open the app: still signed in. Acknowledge an alert there, then go back to the allowed network: it is sent.
45. Revoke this phone from the second one: "This device has been deactivated".

**G. Screen reader and large text**

46. VoiceOver, then TalkBack. Named: "Settings" on the avatar, "History", "New chat", "Send message", "Stop answer", "Tap to retry" as a button, the switch for the model, "Billable" in a suggested time entry, the password fields, every switch in Settings. Each alert row says severity, organization, device, status and time. Errors, toasts and "Now showing: …" are spoken once.
47. Largest system text: the sign-in page, the approval page, an alert, the findings notice, Settings and two unsent messages can be read, and their buttons reached.

## Release note

**The phone app tells you what is really going on**

- **Signing in.** When your session ends, the app opens the sign-in page, says why and fills in your address. After a password change it asks for the new password. A text message code is sent once, and again only when you tap **Resend code**. A phone that was revoked says so.
- **Home.** A message to Breeze AI that did not go out stays on screen as **Not sent**, with its reason and **Retry**, until you close the app. Retry looks at the conversation first. You can stop an answer while it is written. A reply in an older Wisp thread gets an answer again.
- **Approvals.** The page names the organization and says how long the request still waits. Another request no longer replaces the one you are deciding, and the screen turns green only after the server has confirmed your approval.
- **Systems.** **Reboot** and **Shut down** ask first and name the device, and then say whether the command was sent, waits, was cancelled or may not have arrived. Alerts and devices show their current state. You can resolve an alert with a note, and search all your devices by name. Home and Systems now count issues in the same way, and "all healthy" no longer appears while a low alert is open.
- **Tickets.** Text you have not sent stays on the phone until you send it or sign out. Replies are marked read only after the app has loaded them. The list loads more as you scroll.
- **Time.** A timer you stopped without a connection is sent by itself, or at once with **Send now**. **Start timer here** moves the timer to another ticket.
- **Settings.** When something could not be loaded, the app says so and offers **Try again**. The **Biometric** switch is gone because it had no effect: the app lock works as before.
- **VoiceOver and TalkBack** now have names for the buttons, switches and fields, and read errors aloud.

## Pull request text

**Title:** fix(mobile): the phone app says what is true, keeps what you typed, and asks before it acts

**Body:**

## Summary

On a bad network, or after a colleague was faster, the phone app showed old states as current, lost typed text and failed without a reason. This is the whole work on it, by tab.

**Signing in**
- A token refresh that the server refuses with 401 or 403 opens the sign-in page with the reason and the e-mail address. No answer, 409, 429 and 5xx keep the session while the app is open. An address outside the IP allowlist keeps it also when the app starts.
- A password change leads to the sign-in page at once. A second factor by text message sends one message for each challenge, then only Resend. An expired challenge returns to the sign-in page.
- A revoked phone says so also when the server gives no reason.

**Home and Wisp**
- A message that did not reach the server stays as "Not sent", with its reason and its own Retry. It is kept in memory only. Retry reads the stored conversation first and follows an answer that is already there.
- Stop takes the place of Send while an answer is written. An error with a reason is no longer replaced by "No reply."
- Wisp failures are visible and can be retried. An expired Wisp conversation goes on in a new one.
- One rule (`issueRule.ts`) says what an issue is, for the pill, the strip, the cards, the headline and Systems: critical, high or medium, and not acknowledged. High counts as a warning.

**Approvals**
- The page names the organization, says "Expires in 12 min" by the server's clock, and shows the date when the request is not from today.
- No other request takes the page while one is being confirmed or while its decision is on its way. A push nobody tapped only offers its request. After a swap the person did not ask for, the buttons ignore presses for 700 ms.
- A request that has ended is named, with how it ended where the server says so. The green flash plays after the server has confirmed the approval.

**Systems**
- Reboot and Shut down ask with the web's words, and question and result name the device. They are offered only after the device was read, Shut down only for a connected one. The result follows the server's `delivery`. A request without an answer is "Not clear", not "Failed"; so is a Wake that the server could not confirm.
- Alert and device pages are read on focus. An alert can be resolved with a note, for people with `alerts:write`. A colleague who was faster is named.
- Search, status and paging of the device list come from the server. "Offline" means the status `offline`.
- Alert rows show the severity as a word, the organization and the device.

**Tickets and Time**
- Unsent text is kept for each ticket and for a new ticket, for the signed-in account. It is removed when it is sent or when the person signs out, not when the session ends by itself.
- Replies are marked read only after a fresh read has been drawn on a page that nothing covers.
- A failed read stands in the place of the list, more pages load while scrolling, and Closed starts with the newest.
- A stored stop is sent by itself with growing pauses, or with **Send now**. An entry whose start was never confirmed waits until the server has said which timer runs. **Start timer here** stops the old timer and starts the new one.

**Settings**
- Lists and switches that could not be read say so and offer "Try again", instead of "none" or default values. An older answer no longer replaces a saved setting.
- The "Biometric" switch is removed; it had no effect. When the app asks for a face, a finger or the passcode is unchanged.

**Everywhere**
- Buttons, switches and fields have spoken names, and failures are announced once. Status bar icons are always light.
- The documentation page of the app is corrected.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way. Revert the PR; drafts left on a phone are then simply not read.

**Blast radius:** the phone app. No change in the API, the database, native code or the version.

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: all 235 test files of `apps/mobile` (3318 passed, 3 skipped), type check, `pnpm pre-pr` (61 passed, 0 failed, 0 skipped)
- [x] Added new tests

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] **Settings rule 9:** no setting is added and one is removed. "Biometric" stood in one place before and in none after; its level was this phone. Ticket and Wisp settings keep their home, level and resolver.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Round 2

Branch `fix/phone-clean-up`, commits `809bbbd4d0` (point 1) and `7eb342e4e8` (points 2 and 3). Nothing merged, no pull request opened. The two texts at the end of this section replace those further up, as a whole.

| Point | Result |
|---|---|
| 1. Leaving the second factor | Done. The two navigators have the keys `second-factor` and `sign-in`. The fix of round 1 indeed had no effect in the running app; its test had strings in the navigator's place and could not show it. |
| 2. "healthy" with a low alert open | Done. The row of an organization says "4 devices · no issues". The fleet card says "12 devices · all online.", see below. |
| 3. Spoken names, wrong code | Done. Seven fields had no name, as the review counted. A wrong code is announced once, and again after the next try. |
| 4. Both texts | Below, whole. |

**The fleet card says "all online", not "no issues".** It gets only devices from the tool, no alerts, so "no issues" could stand above an open critical alert. Its line for a part of the fleet already said "all 20 online".

**The seven names:** "Verification code" or "Recovery code" (second factor), "Server URL" (custom server), "Reason for denying" (approval), "Reason for dismissing" (finding), "What would have been better? Optional" (Wisp feedback), "What did you do?" (time suggestion), and for the message field of Home and Wisp its own hint, such as "Ask Breeze AI". `components/inputNames.test.ts` reads every `<TextInput>` of the app and fails for one without a name.

**The test of point 1** (`navigation/AuthNavigator.test.ts`, which replaces the old one) runs the library's own `createNativeStackNavigator` with its `StackRouter` in a navigation container, drawn by the real React. Only the native view is replaced, by one that draws the page on top. No dependency was added: `react-dom` is the one Expo brings along.

### Seen red

| Test | Before the change |
|---|---|
| New phone, server chosen, second factor left | `expected 'ServerSelect' to be 'Login'`, the reported fault. With the keys but without `setInitialRoute('Login')` it is red too, so both are needed. |
| A phone that knows its server | Green before and after; it guards the ordinary way. |
| Row of an organization (3) and fleet card (2) | The old words "healthy" and "all healthy" |
| Name of the code field | `expected undefined to be 'Verification code'` |
| Wrong code announced once | No announcement at all |
| Every input field has a name | Listed the seven places |

### Checks

On `7eb342e4e8`, one after the other:

- `npx vitest run` in `apps/mobile`: 237 of 237 files, 3320 passed, 3 skipped, 0 failed
- `npx tsc --noEmit` in `apps/mobile`: no errors
- `pnpm pre-pr`: 61 passed, 0 failed, 0 skipped

### Release note, round 2

**The phone app tells you what is really going on**

- **Signing in.** When your session ends, the app opens the sign-in page, says why and fills in your address. After a password change it asks for the new password. A text message code is sent once, and again only when you tap **Resend code**. A phone that was revoked says so.
- **Home.** A message to Breeze AI that did not go out stays on screen as **Not sent**, with its reason and **Retry**, until you close the app. Retry looks at the conversation first. You can stop an answer while it is written. A reply in an older Wisp thread gets an answer again.
- **Approvals.** The page names the organization and says how long the request still waits. Another request no longer replaces the one you are deciding, and the screen turns green only after the server has confirmed your approval.
- **Systems.** **Reboot** and **Shut down** ask first and name the device, and then say whether the command was sent, waits, was cancelled or may not have arrived. Alerts and devices show their current state. You can resolve an alert with a note, and search all your devices by name. Home and Systems now count issues in the same way, and the top of Systems no longer says "all healthy" while a low alert is open.
- **Tickets.** Text you have not sent stays on the phone until you send it or sign out, for the last 50 tickets. Replies are marked read only after the app has loaded them. The list loads more as you scroll.
- **Time.** A timer you stopped without a connection is sent by itself, or at once with **Send now**. **Start timer here** moves the timer to another ticket.
- **Settings.** When something could not be loaded, the app says so and offers **Try again**. The **Biometric** switch is gone because it had no effect: the app lock works as before.
- **VoiceOver and TalkBack** now say a name for every input field and every switch, and read a failed sign-in and a wrong code aloud.

### Pull request text, round 2

**Title:** fix(mobile): the phone app says what is true, keeps what you typed, and asks before it acts

**Body:**

## Summary

On a bad network, or after a colleague was faster, the phone app showed old states as current, lost typed text and failed without a reason. This is the whole work on it, by tab.

**Signing in**
- A token refresh that the server refuses with 401 or 403 opens the sign-in page with the reason and the e-mail address. No answer, 409, 429 and 5xx keep the session while the app is open. An address outside the IP allowlist keeps it also when the app starts.
- A password change leads to the sign-in page at once. A second factor by text message sends one message for each challenge, then only Resend. When the challenge expires, or the person wants another account, the sign-in page opens, also on a phone that has only just chosen its server.
- A revoked phone says so also when the server gives no reason.

**Home and Wisp**
- A message that did not reach the server stays as "Not sent", with its reason and its own Retry. It is kept in memory only. Retry reads the stored conversation first and follows an answer that is already there.
- Stop takes the place of Send while an answer is written. An error with a reason is no longer replaced by "No reply."
- Wisp failures are visible and can be retried. An expired Wisp conversation goes on in a new one.
- One rule (`issueRule.ts`) says what an issue is, for the pill, the strip, the cards, the headline and Systems: critical, high or medium, and not acknowledged. High counts as a warning. With a low alert open, the headline of Systems does not say "all healthy"; the row of an organization says "no issues", and the fleet card "all online".

**Approvals**
- The page names the organization, says "Expires in 12 min" by the server's clock, and shows the date when the request is not from today.
- No other request takes the page while one is being confirmed or while its decision is on its way. While another request is on screen, a push nobody tapped only offers its request. After a swap the person did not ask for, the buttons ignore presses for 700 ms.
- A request that has ended is named, with how it ended where the server says so. The green flash plays after the server has confirmed the approval.

**Systems**
- Reboot and Shut down ask with the web's words, and question and result name the device. They are offered only after the device was read, Shut down only for a connected one. The result follows the server's `delivery`. A request without an answer is "Not clear", not "Failed"; so is a Wake that the server could not confirm.
- Alert and device pages are read on focus. An alert can be resolved with a note, for people with `alerts:write`. A colleague who was faster is named.
- Search, status and paging of the device list come from the server. "Offline" means the status `offline`.
- Alert rows show the severity as a word, the organization and the device.

**Tickets and Time**
- Unsent text is kept for the last 50 tickets and for a new ticket, for the signed-in account. It is removed when it is sent or when the person signs out, not when the session ends by itself.
- Replies are marked read only after a fresh read has been drawn on a page that nothing covers.
- A failed read stands in the place of the list, more pages load while scrolling, and Closed starts with the newest.
- A stored stop is sent by itself with growing pauses, or with **Send now**. An entry whose start was never confirmed waits until the server has said which timer runs. **Start timer here** stops the old timer and starts the new one.

**Settings**
- Lists and switches that could not be read say so and offer "Try again", instead of "none" or default values. An older answer no longer replaces a saved setting.
- The "Biometric" switch is removed; it had no effect. When the app asks for a face, a finger or the passcode is unchanged.

**Everywhere**
- Every input field and every switch has a spoken name. A failed sign-in and a wrong code of the second factor are announced once. Status bar icons are always light.
- The documentation page of the app is corrected.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way. Revert the PR; drafts left on a phone are then simply not read.

**Blast radius:** the phone app. No change in the API, the database, native code or the version.

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: all 237 test files of `apps/mobile` (3320 passed, 3 skipped), type check, `pnpm pre-pr` (61 passed, 0 failed, 0 skipped)
- [x] Added new tests

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] **Settings rule 9:** no setting is added and one is removed. "Biometric" stood in one place before and in none after; its level was this phone. Ticket and Wisp settings keep their home, level and resolver.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
