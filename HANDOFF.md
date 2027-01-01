# A look before version 1.0: the phone app
## State
Finished. A reviewer tried to refute every finding from the code: none fell, and ten were corrected.

Start commit: `99a0e6ac1eba62333fad28d7bb2131bf5700c870` (`fix/shared-parts-joined-22`). No product code was changed.

Paths: `M/` is `apps/mobile/src/`, `A/` is `apps/api/src/`, `W/` is `apps/web/src/`.
"Test" means a small scratch test (vitest, the app's own reducers and functions) that showed the behaviour. There were 15, all ran and showed what is written here, and all are deleted. Everything else is proven from the quoted code. Nothing was tried on a phone.

## In short
Three things hurt most at night. No alert is ever pushed to the phone. After a password change the app stays open but its requests fail, and it never shows the sign-in page. Reboot and Shut down on a device act on one tap. Approvals are well built, but they do not say whose customer they concern, and a bad network can hide one that was already on screen.

## What was looked at

| Screen | Good | Not good |
|---|---|---|
| Choose the server | Checks the form of the address, works with the keyboard open | Does not check that Breeze answers there |
| Sign-in | Password manager works, second tap is blocked | Raw network text ("Request timed out after 15000ms"), fields without a spoken name (25) |
| Second factor | Paste, sends itself, change of method | SMS loop, timed-out sign-in is a dead end (14) |
| Second factor must be set up | Cannot be skipped | No "I have finished" button; the way on is "Sign out" |
| Phone was revoked | A page of its own exists | Does not appear after the normal revoke (15) |
| Start and "can't reach your server" banner | Opens at once from the stored session, keeps it without a network | Looks at the session only at the start (1) |
| App lock | Never stuck, Sign out is always offered | See the private notes |
| First-run pages | Can be skipped, scroll | Page dots have no spoken name |
| Home, empty | Chips fill the text and do not send it | Number of issues differs from Systems, and it gets old (12) |
| Home, conversation | Catches up after the background, late events of an old turn are ignored | Messages vanish or go twice (11), no Stop (20) |
| History of conversations | Loading, empty and failed exist | A late answer can open the wrong one (11) |
| Wisp thread | Paused, revoked and expired are worded | A reply that fails before the first word is silent (24) |
| Search | Old requests are cancelled, failure is not "no matches" | Old rows stay under a new word; device rows do not name the organization |
| Approval on the full screen | Face ID is bound to the request shown, queue with Previous/Next/Later, polls, clears settled ones | 4, 5, 6, 7 |
| Systems (alerts, organizations) | Undo after Acknowledge, last known data stays on failure, says itself when it shows only a part | Rows without severity word and organization (22) |
| Alert page | Restart asks with the device name and reads the state again first | Does not follow the real status (8) |
| Findings list and page | All states exist, group actions report each device | Nothing beyond raw server text on errors |
| Device list | Late answers are dropped | Ends at 100 (16) |
| Device page | Empty fields show a dash, Wake explains each failure | 3, 9 |
| Ticket list | Empty and failed are told apart, late answers are dropped | Old rows under a new filter, ends at 50 (17) |
| Ticket page | Internal note is the default, second tap is blocked, a tap on a push opens the right ticket also from a cold start | 10, 13, 18, 19 |
| New ticket | Organization and contact handled well | Every error is called a connection problem (18) |
| Timer bar, timesheet | Work survives a restart and belongs to its account | 19; the text "Re-enter it from the timesheet" names something the timesheet does not have |
| Suggested times | The turned-off state is handled | A quick change of day can show the other day's sessions; every refusal 409 reads "already logged" |
| Settings | A failed save goes back to the old value, the push row says the true state | 23 |
| Change password | Clear rules, server text is shown | 1 |
| Signing out | Asks, wipes the phone also without a network | On a stalled network nothing seems to happen for up to 15 seconds |

**Do the numbers on Home equal the lists?** No, see 12. **Does a notification open what it names?** Ticket and Wisp pushes: yes, also from a cold start. Approval pushes: yes while the request is open and the network works, otherwise 5. Alert pushes: none exist, and a tap would open nothing (2). There is no chosen organization in the app that a push could conflict with; only Systems has a local organization filter.

## Two walked paths

**On call, 03:00, phone locked, bad network.** (a) A server goes down. The alert is created, e-mail and the other channels go out, the phone stays silent (2). (b) An approval is asked for. The push is given up after 60 seconds without a signal (6). (c) It arrives and the person taps it. The app unlocks and shows the ordinary app until the request is loaded; an approval that was open vanishes at the tap. If loading fails, a red line "Network request failed" with "Tap to dismiss" appears, and the other approval does not come back (5). (d) It loads. The person reads client, action, risk and a time of day, but not which customer and not how long is left (4). (e) They want to look at the device first: not possible, there is no "Later" for a single request (7). (f) They approve. The screen turns green before the server has answered; on a lost answer it then says "Approve failed. Try again.", and a quick second try may say "Already decided elsewhere." although it was this person (5).

**At a customer, one hand free.** (a) Opens Systems, sees red dots without a customer name (22). (b) Opens the alert, taps Acknowledge, reads "Acknowledged", and the green Acknowledge button is still there (8). (c) Goes to the device through search: address, user and alert counts are dashes (9). The thumb taps Shutdown by mistake: the machine goes down without a question (3). (d) Opens a ticket, types half a note, taps Stop in the timer bar, and lands on the other ticket with the note gone (18). (e) Taps Resolved, writes a frank note, and the customer reads it (10).

## Findings

### 1. After a password change the app is broken and never asks to sign in
- **Where:** Settings > Change password; any screen when the session has ended.
- **What happens:** The person changes the password and reads "Password updated." From then on nothing loads any more: some screens say "Invalid or expired token", others "Could not load devices." or "Failed to fetch approvals: 401". The same follows when the password is changed on the web, or the session ends on the server while the app is open. They expect "Sign in again" and the sign-in page; only killing the app brings it.
- **Proof:** `A/routes/auth/password.ts`, the change-password transaction calls `advanceUserEpochs` and `revokeAllRefreshFamilies(…, 'password-change')` and returns no new token. `A/middleware/auth.ts:730` refuses the old one. `M/services/api.ts:552-577` handles `refreshed` and `no_verdict`; a refused refresh falls through to an ordinary error. Apart from a revoked phone (15), the only automatic sign-out is the check at app start (`M/navigation/RootNavigator.tsx:229`). `M/screens/chat/components/SettingsSheet.tsx:271-274` only closes the sheet. Test: with both answers 401 the caller gets the 401 and the old token stays stored.
- **Fix by:** the existing listener pattern `onDeviceBlocked` in `services/api.ts`: one "session refused" listener in RootNavigator that signs out with `deliberate: false`, and after a password change the same path with a sentence.
- **Files:** `M/services/api.ts`, `M/navigation/RootNavigator.tsx`, `M/screens/chat/components/SettingsSheet.tsx`. **M, client only.**

### 2. No alert is ever pushed to the phone, and a tap on one would open nothing
- **Where:** push messages; Settings > Notifications.
- **What happens:** A critical alert is raised at night. The phone stays silent, although Settings says "Approval pushes and alerts are delivered to this phone" and the documentation promises critical alerts in real time. The person learns of it in the morning.
- **Proof:** `A/services/notifications.ts:187` `subscribeToAlertEvents()` is the only code that turns an alert into a push, and nothing calls it; `git log -S` shows no caller in the whole history (the function of the same name that was once called belongs to `notificationDispatcher.ts`). `sendPushToUser` has no other caller. Promise: `M/screens/chat/components/pushUnavailableCopy.ts:83`, `apps/docs/src/content/docs/features/mobile.mdx:8`. App side: `M/navigation/pushRouting.ts:8-10` "alert pushes have no tap handler yet"; test: the route of an alert payload is `null`. When it is switched on, two more things are needed: `getUsersForAlert` reads only `organization_users`, so a technician of the partner would get nothing; and the message names no Android channel, so the "alerts" channel of the app is unused.
- **Fix by:** ticket pushes are the example for the whole way (`A/services/expoPush.ts`, `M/navigation/PushTapRouter.tsx`): registered subscriber in `A/services/eventSubscribers.ts`, preferences, lock-screen-safe text, tap opens the alert by its id.
- **Files:** `A/services/notifications.ts`, `A/services/eventSubscribers.ts`, `M/navigation/pushRouting.ts`, `M/navigation/PushTapRouter.tsx`, `M/navigation/navigationRef.ts`, `M/services/notifications.ts`, `M/screens/chat/components/pushUnavailableCopy.ts` (the sentence), docs. **L, client and API.** See decision A.

### 3. Reboot and Shut down act on one tap, without a question
- **Where:** device page.
- **What happens:** A touch on "Reboot" or "Shutdown" sends the command at once; then a box says "shutdown command sent." without the name of the device. The person expects the question that the web and the phone's own alert page ask. A machine that was shut down by mistake must be switched on by hand.
- **Proof:** `M/screens/devices/DeviceDetailScreen.tsx:464` and `:474` call `handleAction`, which sends at once (`:235-246`). Web: "Are you sure you want to shut down {{hostname}}? The device will go offline and will need to be manually powered on again." (`W/locales/en/devices.json:468-472`, used by `W/components/devices/DeviceActions.tsx`). Alert page: `M/screens/alerts/alertActions.ts:53`.
- **Fix by:** the question on the alert page (`rebootConfirmMessage`), with the web's texts; name the device also in the result.
- **Files:** `M/screens/devices/DeviceDetailScreen.tsx`. **S, client only.**

### 4. An approval does not say which customer it concerns, nor how long is left
- **Where:** approval page.
- **What happens:** The person reads who asks, what, the risk, and a time such as "3:12 AM". The organization is named only for Microsoft 365 requests and for a removal of software by the assistant, not for the rest. The ring around the letter always starts full, also with 20 seconds left, and has no number and no spoken text. A request from yesterday shows only the time of day.
- **Proof:** the server already sends `orgName` with every row of the list (`A/routes/approvals.ts:730-743`), and the web shows it (`W/components/approvals/ApprovalsInbox.tsx:1761`); the phone's type has no such field (`M/services/approvals.ts:47` has only `customerTenant`), and `M/screens/approvals/ApprovalScreen.tsx:493` shows only that (and the device list of a removal, `approvalDeviceListCopy.ts:46`). The single read `GET /approvals/:id`, used after a push, does not send it (`A/routes/approvals.ts:1041-1060`). Ring: `M/screens/approvals/components/CountdownRing.tsx:36-41` measures the whole time from the moment the page opens. Time: `RequesterRow.tsx:12` `toLocaleTimeString`.
- **Fix by:** the approvals page of the web as example: organization line, "Expires in 12 min", date when it is not today.
- **Files:** `M/services/approvals.ts`, `M/screens/approvals/ApprovalScreen.tsx`, `CountdownRing.tsx`, `RequesterRow.tsx`, `A/routes/approvals.ts`. **M, client and API.**

### 5. A push on a bad network hides the approval on screen, or shows another one without a word
- **Where:** approval page, right after a push.
- **What happens:** Approval B is open. A push for A arrives and its details do not load: B disappears too, and a line "Network request failed — Tap to dismiss" stays. Without another push or approval event, nothing loads until the app is left and opened. If A was already settled by a colleague, one of two things happens. For most requests "That approval is no longer available." appears and B disappears with it. For a Windows elevation or a diagnostic access request the page shows B with Approve, and nothing says that A is settled: a half-asleep person takes B for A. The green flash comes before the server has answered.
- **Proof:** `M/navigation/ApprovalGate.tsx:109-110` and `:127-128` set the focus before the load. `M/store/approvalsSlice.ts`, `fetchOne.rejected` sets `focusId = null` and does not go back to B; this includes the 404 that the server gives for a settled request with an action intent (`A/routes/approvals.ts:1037-1038`). `fetchOne.fulfilled` with a settled row, which comes only for requests without an intent, calls `dropAndRefocus` silently. Polling runs only while something has the focus (`M/screens/approvals/useApprovalQueueSync.ts:41`). Two tests show both cases. Green flash: `M/screens/approvals/ApprovalScreen.tsx:222-226`, before `dispatch(approve(…))`.
- **Fix by:** load first, then focus; on failure keep B and offer "Try again"; on a settled one the toast "That request was already approved/denied/expired". The pattern is in the same slice (`pickRefocus`).
- **Files:** `M/navigation/ApprovalGate.tsx`, `M/store/approvalsSlice.ts`, `M/screens/approvals/ApprovalScreen.tsx`. **M, client only.**

### 6. An approval push is dropped after 60 seconds without a signal
- **Where:** push message of an approval.
- **What happens:** The phone is in a cellar for two minutes. The request waits for up to 24 hours (MCP clients and agents; a chat request only 5 to 60 minutes), but the push is never delivered, and nothing reminds. The person sees it only when they happen to open the app.
- **Proof:** `A/services/expoPush.ts:13` `APPROVAL_PUSH_TTL_SECONDS = 60`, used for every approval (`:179`, `:523`). `A/services/actionIntents/intentService.ts:587` and `:592`: 24 hours for requests of MCP clients and of agents. The comment at `:10-12` gives the reason (a stale prompt is worthless), which fits a chat but not a request that lives a day. No second push was found in the API, except that a Wisp nudge can name the same approval and lives four hours.
- **Fix by:** the lifetime of the push is the time left of the request (the ticket pushes already choose per kind, `:299`).
- **Files:** `A/services/expoPush.ts` and its callers that know `expiresAt`. The callers: `intentService.ts`, `aiAgentSdk.ts`, `diagnosticAccess/grants.ts`, `routes/agents/elevationRequests.ts`, `routes/auth/testApproval.ts`, `routes/approvals.ts`. **S, API only.**

### 7. One open approval locks the whole app, for up to 24 hours
- **Where:** approval page.
- **What happens:** With a single request the page covers everything and has no "Later". The person cannot look at the device, the ticket or the alert before deciding. What remains is approve, deny, or report a colleague as suspicious.
- **Proof:** `M/navigation/ApprovalGate.tsx:175` `onRequestClose={() => undefined}`; "Later" only with `queueTotal > 1` (`ApprovalScreen.tsx:432`); `deferFocused` does nothing for a single request (test). The app has no other list of approvals.
- **Fix by:** "Later" always, and a visible row "1 approval waiting" on Home that opens it again. It is deliberate today, so see decision B.
- **Files:** the files of 5, plus `M/screens/chat/HomeScreen.tsx`. **M, client only.**

### 8. The alert page does not follow the real status
- **Where:** alert page.
- **What happens:** After "Alert marked as acknowledged" the green Acknowledge button is still there. A second tap says "Failed: Could not acknowledge." An alert that a colleague closed meanwhile still looks open, although for many alerts the page has just read the fresh one. From search, a resolved alert carries the word ACKNOWLEDGED. There is no Resolve and no way to the device.
- **Proof:** `M/screens/alerts/AlertDetailScreen.tsx`: everything is drawn from `route.params.alert` (`:229`, `:293`); the fresh record is used only for the date and the restart button, and it is read only for some alerts (`alertActions.ts:35-40`). The server answers 409 "Alert is already acknowledged" (`A/routes/mobile.ts:1169`), the thunk passes it on as a text, and `:147` `err instanceof Error` throws it away (test). Resolved as acknowledged: `M/services/api.ts` `mapAlert` (test) and `M/screens/systems/SystemsScreen.tsx` `alertFromSearch`. A route for Resolve exists (`A/routes/mobile.ts:1239`) and has no user in the app; the documentation says the phone can resolve.
- **Fix by:** always read the alert, and draw status and buttons from the fresh record; the status words of the web alert page; Resolve with the optional note.
- **Files:** `M/screens/alerts/AlertDetailScreen.tsx`, `M/store/alertsSlice.ts`, `mapAlert` in `M/services/api.ts`, `M/screens/systems/SystemsScreen.tsx`. **M, client only.**

### 9. The device page is a copy of the row it was opened from
- **Where:** device page.
- **What happens:** After an hour it still says ONLINE, and the buttons follow that. Opened from search or from a card in the conversation, address, user, open alerts and open tickets are dashes, though the server knows them. A device in maintenance reads WARNING here, and OFFLINE when opened from a card. "Open alerts · 3" opens nothing.
- **Proof:** `DeviceDetailScreen.tsx:207` `const { device } = route.params;` and only the metrics are loaded (`:217`). `getDevice` has one user, `FindingDetailScreen.tsx:156`. `deviceFromSearch` (`SystemsScreen.tsx`) and `toDevice` (`M/screens/chat/blocks/DeviceCard.tsx:39-43`) fill only a few fields; any status other than online, offline or warning becomes offline there. `mapStatus` in `M/services/api.ts` turns maintenance, quarantined, updating and pending into "warning"; the web has a word for each.
- **Fix by:** open by id and read on focus, as the ticket page does; carry the real status word. The single read must first get the missing fields: `GET /devices/:id` (`A/routes/devices/core.ts:1685`) sends no open alert count, no open ticket count and no `lanIp`, and calls the public address `lastSeenIp`. Without them a fresh read would turn known values into dashes.
- **Files:** `M/screens/devices/DeviceDetailScreen.tsx`, `M/screens/chat/blocks/DeviceCard.tsx`, `SystemsScreen.tsx`, `mapStatus` in `api.ts`, `A/routes/devices/core.ts`. **M, client and API.**

### 10. The resolution note goes to the customer, and the phone does not say so
- **Where:** ticket page, Resolved.
- **What happens:** The box says "Resolution note (required to resolve)", on a page where notes are internal by default. The person writes for colleagues; the customer gets it by e-mail and sees it in the portal. The web says "Resolution note (visible to requester)". The box also has no button of its own: Resolved must be tapped a second time.
- **Proof:** `M/screens/tickets/TicketDetailScreen.tsx:957`; `W/locales/en/tickets.json:852`; `packages/shared/src/utils/emailTemplates.ts:271-272` puts `{{resolution_note}}` in the mail; `A/services/ticketService.ts:1831-1838` makes it visible in the portal.
- **Fix by:** the web's label and its "Resolve ticket" button.
- **Files:** `M/screens/tickets/TicketDetailScreen.tsx`. **S, client only.**

### 11. Messages in the conversation vanish, go out twice, or open the wrong chat
- **Where:** Home.
- **What happens:** (a) On a flickering network, a message that never reached the server is removed without an error, when the next read succeeds and the conversation before it was finished. (b) If the connection was lost but the work was done, "Tap to retry" sends the whole request again. (c) If a new conversation cannot be started, the text stands as sent with an error line below, but it is gone from the box and there is no retry. (d) Retry on an older answer sends the newest question. (e) Two quick taps in the history can open the first one last.
- **Proof:** (a) `M/screens/chat/HomeScreen.tsx`, `onError` calls `reconcileFromServer`, and `reconcileHistory` replaces all messages (`M/store/aiChatSlice.ts`); test: message gone, no error, status idle. (b) `handleRetry` calls `handleSend(lastContent)` without reading the conversation again; the API has a `retry` flag for this (`A/routes/ai.ts:1232`). (c) `failAssistantMessage` with the id of the user's row marks nothing (test). (d) `handleRetry` reads `lastUserContentRef`, not the message that was tapped. (e) `handleSelectSession` has no generation check, `reconcileFromServer` has one.
- **Fix by:** the web's `W/stores/aiStore.ts`, which reads first and sends again only what was never stored.
- **Files:** `M/screens/chat/HomeScreen.tsx`, `M/store/aiChatSlice.ts`, `M/screens/chat/turnState.ts`, `M/screens/chat/components/UserMessage.tsx`. **L, client only.**

### 12. Home and the cards say other numbers than the lists
- **Where:** the strip on Home, the fleet card and the alert card in the conversation.
- **What happens:** Home counts low alerts as issues, Systems does not. With three low alerts Home says "3 issues", and the tap opens Systems, which says "all healthy". The strip is also never read again while Home stays open, so an old number stands next to a fresh pill. The fleet card says "150 devices, all healthy." after looking at 20 of them; only a small line below says "Showing 20 of 150." The alert card counts high alerts as "critical", the pill above counts them as "warning".
- **Proof:** the strip uses `summary.alerts.active`, all severities (`M/screens/chat/components/homeFleetStripCopy.ts:18`); Systems counts only critical, high and medium (`M/screens/systems/useSystemsData.ts:81-85`, `:397`); test with three low alerts: "3 issues" and "10 devices, all healthy." Read once: `HomeFleetStrip.tsx`, `useEffect(…, [])`. Cards: `M/screens/chat/blocks/FleetStatusRow.tsx:33-50`, `AlertSummaryRow.tsx:28`, against `StatusPill.tsx:31-32`.
- **Fix by:** one shared function for "what is an issue" for both screens, read on focus; the fleet card says "all healthy" only when it has seen all devices.
- **Files:** `homeFleetStripCopy.ts`, `HomeFleetStrip.tsx`, `FleetStatusRow.tsx`, `AlertSummaryRow.tsx`, `M/screens/systems/heroCopy.ts`. **M, client only** (an exact strip needs the severities in `/mobile/summary`).

### 13. Unlocking the phone marks replies as read that were never shown
- **Where:** ticket page.
- **What happens:** A ticket is open, the phone is locked, the customer answers, the phone is unlocked. The page shows the old conversation, and the unread mark is gone. The person believes that nobody answered.
- **Proof:** `M/screens/tickets/TicketDetailScreen.tsx:372-374` calls `markRead()` when the app comes back, and nothing loads the ticket. The page has no pull to refresh. The server marks every reply of the ticket.
- **Fix by:** `refreshThread` first, in the same file, then the mark.
- **Files:** `TicketDetailScreen.tsx`. **S, client only.**

### 14. The second factor by SMS can loop, and a timed-out sign-in is a dead end
- **Where:** second factor.
- **What happens:** When the code cannot be sent, the app sends again at once, and again. It does not stop at the server's limit either, because that refusal starts the next try; the title still says "We sent a 6-digit code". A person who needs more than five minutes gets "Invalid or expired MFA session" for every further code; the only way out is called "Sign in with a different account".
- **Proof:** `M/screens/auth/MfaChallengeScreen.tsx:60-70`: the error handler sets `smsSent` to false, and the effect depends on `smsSent`. `A/routes/auth/login.ts:594` `PENDING_TTL_SECONDS = 300`; `M/store/authSlice.ts:298-301` keeps the challenge on every error.
- **Fix by:** send once per challenge, then only with Resend; on an expired session "This sign-in timed out. Start again" with the e-mail kept.
- **Files:** `MfaChallengeScreen.tsx`, `M/store/authSlice.ts`. **S, client only.**

### 15. A revoked phone is signed out without a word
- **Where:** any screen of a phone that was revoked from another phone.
- **What happens:** The person is thrown to the sign-in page without a reason. The page "This device has been deactivated" exists but does not appear. After signing in again the phone is still refused, and nothing explains it.
- **Proof:** the app sends no reason with a revoke, so the server answers `reason: null`. `M/navigation/RootNavigator.tsx:80` stores that null, and `:337` shows the page only when `blockedReason !== null`; the sentence for "no reason" at `:361` can never be seen. `blockedHandledRef` stays true (`:78-79`), so the second refusal is ignored.
- **Fix by:** keep "blocked" and "reason" apart.
- **Files:** `M/navigation/RootNavigator.tsx`. **S, client only.**

### 16. The device list ends at 100 without saying so
- **Where:** Systems > View all devices.
- **What happens:** With 250 devices the chip says "All 100". A search for a machine beyond that says "No devices match that filter.", and the person believes it is not in Breeze. "Offline" counts devices in maintenance too, so it is higher than the offline number on Systems. (The code says that this is on purpose, but the chip does not.) During the first load the list is empty under "All 0"; after a failure it says "Could not load devices." and "No devices to show." together, without a button to try again.
- **Proof:** test: 100 of 250 come back, and the total is thrown away (`getDevices` in `M/services/api.ts`). `M/screens/devices/deviceListFilters.ts:17` says itself "The caller owns saying so"; `M/screens/devices/DevicesListScreen.tsx:207` does not. The documentation claims that the screen says it. Offline: `matchesStatus` and `statusCounts` (test: 2 in the list, 1 on Systems). The API has `search`, `status` and a cursor (`A/routes/mobile.ts:515`, `:1405`).
- **Fix by:** search and load more on the server; until then the sentence that Systems already has (`SystemsScreen.tsx:821-825`); the ticket list's "Try again".
- **Files:** `DevicesListScreen.tsx`, `deviceListFilters.ts`, `getDevices` in `api.ts`. **M, client only** (search by display name needs the API).

### 17. The ticket list shows the wrong tickets under a new filter, and ends at 50
- **Where:** Tickets.
- **What happens:** A tap on Closed on a slow network leaves the open tickets under "Closed"; if loading fails they stay, with one small red line. The list ends at 50 without a word. Closed comes oldest first, so the ticket that was just closed is missing.
- **Proof:** `M/store/ticketsSlice.ts:74-82` changes only the filter (test: old rows stay), and the failed case keeps them. `M/services/tickets.ts:134` `DEFAULT_LIMIT = 50`, no sort is sent; `TicketsScreen.tsx` loads no further page. Server default: `A/routes/tickets/tickets.ts:390`, oldest first within a priority. Web: `W/components/tickets/ticketsPageHash.ts:52` `statusGroup=closed&sort=newest`.
- **Fix by:** clear the rows when the filter changes, load more on scroll, the web's sort for Closed.
- **Files:** `ticketsSlice.ts`, `M/services/tickets.ts`, `M/screens/tickets/TicketsScreen.tsx`. **M, client only.**

### 18. Typed text is lost, and a retry can create a second ticket
- **Where:** ticket page, new ticket.
- **What happens:** A half-written reply is gone after going back, or after Stop in the timer bar for another ticket. Words typed while a comment is being sent are wiped. When the answer of the server takes longer than 15 seconds, the app says "Could not create the ticket. Check the connection and try again."; the second try creates a second ticket. The same sentence appears for every refusal.
- **Proof:** the text lives only in the page (`TicketDetailScreen.tsx:180`), which is built anew for each ticket (`:169`); the app has no question before leaving (no `beforeRemove` anywhere). Stop opens the other ticket (`M/components/TimerBar.tsx:425-428`). `:585` `setComment('')` after the wait, while the field can still be edited. Time limit `M/services/fetchWithTimeout.ts:21`; the one sentence `CreateTicketScreen.tsx:190`; no key against repeats is sent.
- **Fix by:** a draft per ticket, as the web does (`W/components/tickets/TicketComposer.tsx:88`); "It may already be saved, check the list" after a time limit.
- **Files:** `TicketDetailScreen.tsx`, `CreateTicketScreen.tsx`. **M, client** (a key against repeats: also API).

### 19. The timer: a stop that stays on the phone, and a button that says something else
- **Where:** timer bar, ticket page.
- **What happens:** When Stop fails on a bad network, or the timer was started offline, the stop is stored with "it will sync when you reconnect". If the phone counts as connected, nothing sends it, and there is no button: the timer keeps running on the server. On a ticket with a timer running elsewhere the page says "Starting here stops that one", but the only button is "Stop timer", and it jumps to the other ticket.
- **Proof:** `M/components/timerBarLogic.ts:42-51` sends only on the change from offline to online, or at app start (test); `onStop` in `TimerBar.tsx` stores and does not send. Button: `TicketDetailScreen.tsx:985-996`, sentence `:1005`. The server already stops the old timer when a new one starts.
- **Fix by:** try again after storing, and a "Send now" on the waiting line; "Start timer here" on another ticket.
- **Files:** `M/components/TimerBar.tsx`, `timerBarLogic.ts`, `TicketDetailScreen.tsx`. **M, client only.**

### 20. A running answer cannot be stopped, and its error is hidden
- **Where:** Home.
- **What happens:** Breeze does the wrong thing. There is no Stop for an answer (only a running plan has one). Typing "stop" cuts off the live answer on the phone, and the new message is refused. When the budget for one question runs out before the first word, the person reads "No reply. Tap to retry." instead of the reason.
- **Proof:** the API has `POST /sessions/:id/interrupt` (`A/routes/ai.ts:1405`), and the web has the button (`W/stores/aiStore.ts`, `interruptResponse`); no code of the app calls it. `M/screens/chat/HomeScreen.tsx`: `handleSend` first ends the local stream. Error: `onDone` always runs `finishAssistantMessage` with "No reply. Tap to retry."; test: the budget text is overwritten.
- **Fix by:** the web's Stop button; keep an error that is already there.
- **Files:** `HomeScreen.tsx`, `M/screens/chat/components/Composer.tsx`, `M/store/aiChatSlice.ts`, `M/services/aiChat.ts`. **M, client only.**

### 21. The phone in light mode has an unreadable clock and battery
- **Where:** every screen.
- **What happens:** With the phone in light mode the clock, the signal and the battery are dark on an almost black app.
- **Proof:** `apps/mobile/App.tsx:205` chooses dark icons for the light scheme; it is the only status bar in the app, and the screens always take the dark colours (`useApprovalTheme('dark')`, `palette.dark`).
- **Fix by:** light icons always, until the app has a light look. See decision C.
- **Files:** `apps/mobile/App.tsx`. **S, client only.**

### 22. Alert rows do not say in words how bad it is, nor whose it is
- **Where:** Systems, active issues and recent; alert page.
- **What happens:** Critical and high have the same red dot, medium and low the same amber one; only the alert page has the word. No row and no alert page names the organization. VoiceOver reads neither. Low alerts are only under Recent, while the active list says "No active issues across your fleet." A device with a display name has that name in the device list and its hostname on its alerts.
- **Proof:** `M/screens/systems/components/IssueRow.tsx:31-45`, subtitle only `alert.deviceName`; `RecentRow.tsx:17` has the same colours and no second line at all. The web list has both columns (`W/components/alerts/AlertList.tsx:413-419`). Names: `A/routes/mobile.ts:1093` selects only the hostname, `mapDevice` prefers the display name; the shared rule is `W/lib/deviceDisplayLabel.ts:11`.
- **Fix by:** the word of the severity and "organization · device" in the second line, as the device row does (`deviceRowMeta`).
- **Files:** `IssueRow.tsx`, `RecentRow.tsx`, `A/routes/mobile.ts`. The alert page comes with 8. **M, client and API.**

### 23. Settings shows "none" when it could not load, and a switch that does nothing
- **Where:** Settings.
- **What happens:** A person lost a phone and wants to revoke it. On a bad network they read "No paired devices yet." and "No apps connected.", not that loading failed. The switch "Biometric: Use Face ID / Touch ID for approvals" stands on Off while approvals ask for it, and changing it changes nothing. After a failed load of the ticket push settings a short message appears, and then the defaults stand there as if they were the person's own.
- **Proof:** `SettingsSheet.tsx:531` and `:554` look only at the length; the four fields for loading and error in `M/store/lifecycleSlice.ts:18-21` are read by no screen. The stored switch is read for behaviour only in `authenticateIfEnabled` (`M/services/biometrics.ts:149`), which has no caller. `SettingsSheet.tsx:825` disables the switches only while offline or saving.
- **Fix by:** the AI approval row in the same sheet, which has loading and failed; remove the switch.
- **Files:** `SettingsSheet.tsx`, `M/services/biometrics.ts`, `M/store/notificationPrefsSlice.ts`. **M, client only.**

### 24. A failed reply to Wisp is silent
- **Where:** Wisp thread.
- **What happens:** The thread stays open for some hours, the person answers, and nothing follows: no dots, no error, every time until they leave the thread and open it again. If the failure comes in the middle of an answer, "Tap to retry" appears and does nothing.
- **Proof:** `M/screens/wisp/wispThreadState.ts:257-266` marks only a row that is already being written; the stored `error` is drawn nowhere in `WispThreadScreen.tsx`. `:674` gives the list no `onRetry`. The id of the old conversation is used again (`:426`) and never cleared on a failure; the server ends a conversation after two idle hours.
- **Fix by:** the error line of Home, and a new conversation after "expired", as the web does.
- **Files:** `M/screens/wisp/WispThreadScreen.tsx`, `wispThreadState.ts`. **M, client only.**

### 25. Main buttons and switches have no spoken name
- **Where:** Home, Settings, sign-in, approvals.
- **What happens:** VoiceOver and TalkBack read nothing useful for History and New chat on Home, for the switches in Settings, and for the three password fields. Failures in the conversation and at sign-in are not announced. On Android the push banner tells the person to go to "iOS Settings".
- **Proof:** `M/screens/chat/components/ChatHeader.tsx:60-85`, a button with only a drawing inside and no `accessibilityLabel`; `settingsRows.tsx:38-44`, a `Switch` without a label; `ChangePasswordSheet.tsx:92`; the app has no `accessibilityLiveRegion` and announces only the "can't reach your server" banner. Android: `ApprovalGate.tsx:346`.
- **Fix by:** the labelled buttons of the plan card and the queue buttons on the approval page.
- **Files:** `ChatHeader.tsx`, `settingsRows.tsx`, `ChangePasswordSheet.tsx`, `M/screens/auth/LoginScreen.tsx`, `M/components/Toast.tsx`; the banner with 5. **S, client only.**

## Packages
No two packages touch the same file. Where a finding needs a file of another package, that part moves there; it is written in the table.

| Package | Findings | Files |
|---|---|---|
| P1 Session, sign-in, shell | 1, 14, 15, 21 | `App.tsx`, `RootNavigator.tsx`, `MfaChallengeScreen.tsx`, `LoginScreen.tsx`, `authSlice.ts`, `services/api.ts`. It owns `api.ts`, so the small changes there for 8 (`mapAlert`), 9 (`mapStatus`) and 16 (`getDevices`) are done here first |
| P2 Approvals | 4, 5, 6, 7, the Android text of 25 | `ApprovalGate.tsx`, `approvalsSlice.ts`, `services/approvals.ts`, `screens/approvals/**`, `A/routes/approvals.ts`, `A/services/expoPush.ts` and the five other callers named in 6. The row "1 approval waiting" on Home is a new file that P5 puts in |
| P3 Alert pushes | 2 | `A/services/notifications.ts`, `A/services/eventSubscribers.ts`, `pushRouting.ts`, `PushTapRouter.tsx`, `navigationRef.ts`, `M/services/notifications.ts`, `pushUnavailableCopy.ts`, `apps/docs/**` (also the corrections of decisions A, C and D). After P4, because the tap opens the alert by id |
| P4 Alerts, devices, Systems | 3, 8, 9, 16, 22 | `screens/alerts/**`, `screens/devices/**`, `screens/systems/**`, `alertsSlice.ts`, `chat/blocks/DeviceCard.tsx`, `A/routes/mobile.ts`, `A/routes/devices/core.ts`. After P1 |
| P5 Conversation | 11, 12, 20, 24, the header of 25 | `HomeScreen.tsx`, `aiChatSlice.ts`, `turnState.ts`, `services/aiChat.ts`, `Composer.tsx`, `UserMessage.tsx`, `ChatHeader.tsx`, `HomeFleetStrip.tsx`, `homeFleetStripCopy.ts`, the two summary rows, `screens/wisp/**`. The shared function for "issue" is a new file; P4 uses it in `heroCopy.ts` |
| P6 Tickets and time | 10, 13, 17, 18, 19 | `screens/tickets/**`, `screens/time/**`, `ticketsSlice.ts`, `services/tickets.ts`, `TimerBar.tsx`, `timerBarLogic.ts` |
| P7 Settings | 23, the rest of 25, the sentence after a password change of 1 | `SettingsSheet.tsx`, `settingsRows.tsx`, `ChangePasswordSheet.tsx`, `biometrics.ts`, `notificationPrefsSlice.ts`, `Toast.tsx` |

Order: first the small ones that help at once (3, 10, 13, 15, 21, 6). They are in files of P1, P2, P4 and P6, so merge them before those packages start. Then P1, P2, P4, then P3, P5, P6, P7.

## Not proven
- With the keyboard open or with large text, the change-password sheet, the suggested-time sheet and the two pickers of New ticket may hide their buttons. No scrolling or keyboard handling was seen in the first two; needs a phone.
- The timer bar, the week bar, the pill (fixed height 32) and the search field (40) may cut large system text. Nothing in the app limits text size.
- Small grey text on the dark background may have too little contrast. Not measured.
- An account that signs in only through the company's sign-in gets "Invalid email or password" on the phone, which has no such sign-in and no hint. May be a known limit.
- After returning from the background the conversation may stop before the last answer: a finished tool counts as the end when two reads, three seconds apart, are equal.
- Stop on a running plan seems to disappear after the app was in the background.
- Dismissing a suggested time without a network and then Undo may still dismiss it later.
- The organization search in New ticket has no guard against a late answer. How often it matters is open.
- A Wisp thread may be reachable only through its push; no other entry was found.

## Decisions for the owner
- **A. Alert pushes (2).** Send them in 1.0, or take the promise out of Settings and the documentation until they come? **Recommend: take the sentence out now, build the pushes as a package of their own**, with critical and high as default, per-user settings like tickets, and the partner's technicians included. They are what an on-call person buys the app for, but sending to the wrong people or too often is worse than a week's delay.
- **B. "Later" for a single approval (7).** Today it is deliberately not possible. **Recommend: allow it**, with a visible "1 approval waiting" on Home. The person should be able to look at the device before they approve.
- **C. Light mode (21).** The documentation promises an automatic light and dark look; the app is always dark. **Recommend: dark only for 1.0**, light status bar icons, and correct the documentation.
- **D. Resolve an alert on the phone (8).** The documentation says it is possible, the server can do it, the app has no button. **Recommend: add it** with an optional note.
- **E. Name of the tab.** The tab is "Systems", the web says "Devices". **Recommend: keep "Systems"** as long as the page shows alerts, organizations and devices together, and decide it together with the word list in `docs/agents/ui-coherence.md`.
- **F. The start commit.** The base branch moved while this was written; the app and the four API files behind approvals, alerts and pushes did not change in it. **Taken: the commit from the start**, so that all line numbers belong together.

## Private notes
- One private note for the orchestrator: `apps/mobile/src/navigation/AppLockGate.tsx`
- One private note for the orchestrator: `apps/mobile/src/services/api.ts`
- One private note for the orchestrator: `apps/api/src/services/notifications.ts`

## Not looked at
- Nothing was tried on a phone or a simulator: gestures, real VoiceOver and TalkBack, contrast, keyboard cover and the delivery of pushes are judged from code only.
- The native parts (`ios/`, `android/`, signing modules), the build and store settings.
- The details of script proposals, operator plans and ticket replies inside an approval were opened only where the approval page calls them.
- Pausing and reading aloud of voice input, analytics, crash reports, translations (the app is English only).
- Technician location suggestions were read, but not walked step by step.
- The web pages were opened only for comparison.
