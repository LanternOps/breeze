# Phone approvals: whose it is, how long it waits, and not lost

Branch `fix/phone-approvals-say-whose`. No pull request is open. Nobody tried this on a phone; the components themselves are not drawn in any test (the app has no runtime for that), only the logic beside them.

| Point | Result |
|---|---|
| M4: organization, time left, date | **Fixed now** |
| M5: a push hides or silently replaces the open approval; green flash too early | **Fixed now** |
| Correction to M4: do not name the organization twice | **Fixed now** |
| Correction to M5: the 404 case and the settled row | **Fixed now** |
| Correction: "This request was already decided." | **Fixed now** |
| From M25: the push banner names the settings of Android | **Fixed now** |

Nothing was found fixed already, and nothing was left out.

## What it does now

- **Organization:** its name stands under the client, as plain text like on the web. It comes from the list. `fetchOne` starts the list read beside the single read and does not wait for it, so the name can appear a moment after the request. If the list cannot be read, no name is shown.
- **Named once:** the list of devices of a software removal leaves the name out when it stands beside the client. When the Microsoft 365 tenant has the same name as the organization, only the tenant box shows it; with different names both stay.
- **Time left:** "Expires in 12 min" with the same steps as on the web, spoken as "12 minutes", by the server's clock. The ring measures from the request to its expiry.
- **Push:** the request is read first, then shown. On failure the open one stays, with a line and "Try again".
- **Settled meanwhile:** the message names the request and how it ended when the server sends the settled row. After a 404 it only says that the request is no longer available or no longer waiting. With another request on screen it adds "This is a different request."
- **Another request on screen:** the page enters anew from its top, and a screen reader hears "Now showing: …".
- **Green flash:** only after the server confirmed the approval.

## Deviations

1. The message about a settled request is a line on the page (a banner when no approval is open), not a toast. A toast is gone after two seconds.
2. `setFocus` with a request that is not loaded no longer takes the open one away. The chat and the Wisp thread call it that way, so they are fixed without a change in their files.
3. While a decision is on its way to the server, a new request waits for the answer. If the decision fails, the person stays where they are and a line offers the other request ("Show it").
4. Late answers: an older list does not replace a newer one, a decided request does not come back, and a list asked for before a push does not remove the pushed request.
5. If the request on screen is decided elsewhere and another one takes its place, that is now said too. When nothing else waits, the page closes silently as before.
6. Expiry is decided in one place, the sweep in `useApprovalQueueSync`. The reducer `markExpired`, its three tests and the "expired before you could respond" toast are gone; the message line replaces the toast.
7. "This request was already decided." stands as a toast when nothing else waits. When another request is on screen, the line names the decided one instead, because "this request" would point at the wrong one.
8. The report sheet closes when another request comes on screen; its confirm would have reported that one.
9. The red error banner is now a neutral one with a red border and has "Try again" beside "Dismiss".
10. The approvals service now also passes the `Date` of each answer to `serverClock.ts`. Time entries use the same clock.
11. The onboarding picture uses `CountdownRing` and `RequesterRow`; both still accept what it passes.

## Checks

- `apps/mobile`: 197 of 197 test files ran; 2747 tests passed, 3 skipped (skipped before this change too). Type check: no errors.
- `pnpm pre-pr`: 61 passed, 0 failed, 0 skipped.
- One reviewer read the finished difference and reported six defects. All six are fixed, five of them with a test. The sixth is the layout with very large text: the message lines now scroll in at most 30% of the height. It has no test. The fixes were not reviewed again.

## Seen red

- `approvalsOpening.test.ts` against the old behaviour (focus first, then load): 19 of 21 failed, among them "expected null to be 'b'" (the open approval was gone) and "expected 'a' to be 'b'".
- The green-flash test before the counter existed, and the server-clock test with the new line removed.
- Six tests for the corrections, and eleven tests for the findings of the review, before their fixes.
- `approvalTime.test.ts` and the first version of `queueMessages.test.ts` were only red because the modules did not exist yet.

## What to try on a phone

Needs: one phone signed in as an approver, a browser with a second approver, and an assistant or client that can ask for approvals.

1. One request of a known organization. Its name stands under the client, and "Expires in … min" beside the ring.
2. A request with about a minute left. The ring is nearly empty, the text changes to "Expires in under a minute", then a message says it expired.
3. A request from yesterday that still waits. The date stands beside the time.
4. Set the phone's clock ten minutes wrong and open a request. The time left is the same as in the browser.
5. Request B open. Make the network very bad or switch it off after the push for A arrives, and tap it. B stays, with "Couldn't load another request." Switch the network on and tap "Try again": A opens.
6. B open. Deny A in the browser, then tap the push for A. B stays and a message says what happened. Do it once with a Windows elevation (it says "denied") and once with a request of the assistant (it does not say how it ended).
7. The same with no other request waiting. A banner at the bottom says it.
8. B and C waiting, B open. Approve B in the browser. C appears with a message that names B.
9. Approve the only request. Nothing is green before the answer; then the flash plays over the app and the toast names the action. This is the step most worth a look.
10. Approve B while A is waiting. The flash plays and A is on screen.
11. A software removal by the assistant, and a Microsoft 365 request. The organization is named once.
12. Steps 5, 6 and 8 with VoiceOver and with TalkBack. The message and "Now showing: …" are spoken, and the time left is spoken with "minutes".
13. Steps 5 and 6 with the largest text size. Approve, Deny and the request itself stay reachable.
14. Android with notifications not allowed for the app, then sign in. The banner names Android settings.

## Decisions for the owner

1. **A push that arrives while Face ID is open.** The decision is not "on its way" yet, so the new request can take the page. The right request is still the one approved, as before, but the flash or "Approve failed. Try again." then appears over the other one. Recommendation: hold the new request back while the prompt is open. It was left because it touches the moment around Face ID.
2. **A push that arrives while another approval is open** still takes the page once it is loaded, as before, also without a tap. Recommendation: keep it for a tap; for a push without a tap, offer a line "Another request is waiting. Show it".

## Lines for files of others

`apps/mobile/src/services/approvalCache.ts`, in `readCachedApprovals`, so that the saved list follows the server's clock too:

```ts
import { serverNowMs } from './serverClock';
// …
return parsed.filter((a) => new Date(a.expiresAt).getTime() > serverNowMs().ms);
```

One private note for the orchestrator: `apps/mobile/src/store/approvalsSlice.ts`

## Release note

**Approvals on the phone.** The approval page now names the organization a request concerns, says in words how long it still waits ("Expires in 12 min"), and shows the date when the request is not from today. When a notification arrives while another approval is open, the open one stays until the new one has loaded. If it cannot be loaded, you can try again. If it has ended in the meantime, the app says so. The screen turns green only after the server has confirmed your approval. On Android, the message about missing notifications now points to the Android settings.

## Pull request text

**Title:** fix(mobile): an approval says whose it is, how long it waits, and is not lost

Refs #14905

The approval page on the phone did not name the organization for most requests, drew a ring that always started full, and showed only a time of day. A push moved the page to the new request before it was loaded, so on a bad network the open approval disappeared, and when the new request was already settled another one stood there without a word.

**Approval page**
- The organization's name stands beside the client. It comes from the list of waiting approvals, and it is named once, also for software removals and Microsoft 365 requests.
- "Expires in 12 min" in words, spoken, by the server's clock. The ring measures the whole window.
- The date stands beside the time when the request is not from today.

**Push**
- The request is read first and shown afterwards. The open one stays while it loads and when it cannot be loaded, with "Try again".
- A request that has ended gives a message that names it, and how it ended if the server says so. The page says that another request is on screen and announces its title.
- A new request does not replace one whose decision is on its way to the server.
- Older answers never replace newer ones, and a decided request does not come back from a late list.
- The green flash plays after the server has confirmed the approval.

The banner about push messages names the settings of Android on Android. What is signed, when Face ID is asked for and which request it is bound to are unchanged.

**Tests:** all 197 test files of `apps/mobile` (2747 passed, 3 skipped), type check, `pnpm pre-pr` (61 passed). Not tried on a phone.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Round 2

Where this section and the text above differ, this section is right. Nobody tried it on a phone.

| Point | Result |
|---|---|
| 1. "Try again" over another request | **Fixed.** After a failed decision the other request is only offered ("Show it"), also when it loads later. Every error message of a decision or a report belongs to its own request and never stands over another one. |
| 2. A push while the prompt for face or finger is open | **Fixed.** The request counts as being confirmed from the press until the prompt has ended, also by cancel or an error. |
| 3. A tap during the swap | **Fixed.** Approve, Deny and "Hold to approve" ignore presses for 700 ms after a swap nobody asked for. |
| 4. The conversation goes around the hold | **Fixed.** `setFocus` uses the same check as `showOpened`. |
| 5. The page of B names A | **Fixed.** "“A” was approved. This is a different request.", spoken before "Now showing: …". The green flash does not play over B. |
| A push nobody tapped offers a line | **Built.** "Another request is waiting." with "Show it". When no approval is open, the request opens as before. |

**How the pause looks:** the two buttons fade in from 30% to full over the same 700 ms, together with the page that enters. They keep their colours and words. For a screen reader they are disabled for that time and usable right after it.

**What you may not expect**
- When the prompt ends without a decision, a waiting request is offered, not shown, as after a failed decision. This holds also for one whose notification was tapped before.
- While the prompt is open, the list, the clock and a single read do not take the request away either. If it has ended in the meantime, the server's answer or the next list says so.
- The pause also applies when a request the person tapped comes up only because the decision before it was answered. The moment of that swap is not theirs.
- A request raised by a conversation still takes the page of one that is not being decided, with the pause. The files of the conversation and of the Wisp thread use one action for an event and for a tap, so they cannot be told apart here.
- A push nobody tapped does not replace a tapped request that is still loading. It joins the queue without a line.
- The line also names a request that was just denied or reported, and an approve the server did not apply ("was not approved").
- A second press on Approve is ignored while the prompt of the first is open. If the system never ends a prompt, Approve stays without effect on that request until the app is restarted; Deny still works.

**Checks:** `apps/mobile` 197 of 197 test files, 2774 tests passed, 3 skipped. Type check without errors. `pnpm pre-pr` 61 passed, 0 failed, 0 skipped. No second review was made.

**Seen red:** 23 tests against the code of round 1, with at least one for each of the points 1 to 5 and for the offered push. The test that an error message stands only over its own request was seen red with the message left without its request, as in round 1. Not covered by a test: the components that use all this (700 ms timer, fade, prompt), because the app cannot draw them in a test.

**To try on a phone, in addition**
1. A open, press Approve. While the prompt is open, let a push for B arrive. Confirm: A is approved, then B comes up with a line that names A, and nothing is green over B.
2. The same, but cancel the prompt. A stays and the line offers B.
3. A and B waiting. Approve A and tap the same place twice quickly as B comes up. No prompt for B opens. After a moment the button works.
4. A open, a push for B arrives, do not tap it. A stays with the line; "Show it" opens B. Repeat and tap the notification: B opens.
5. Approve A without a network while B is waiting. "Approve failed. Try again." stands over A only.
6. Step 3 with VoiceOver and with TalkBack: the line about A and the title of B are spoken, and the buttons can be used.

Both decisions for the owner above are done with this. Step 10 of the list above changes: no green over the next request.

**Changed lines of the pull request text**

Under "Push", replace "The request is read first and shown afterwards. …", "A new request does not replace one …", "Older answers never replace newer ones …" and "The green flash plays …" with:

- A tap on the notification reads the request first and shows it afterwards. The open one stays while it loads and when it cannot be loaded, with "Try again".
- A push nobody tapped does not take the page of an open approval. A line offers it with "Show it".
- No other request takes the page while one is being confirmed with face or finger, or while its decision is on its way to the server. When that decision fails, the other one is only offered, and the error message stands only over its own request.
- After a swap the person did not ask for, the buttons fade in and ignore presses for 700 ms. Next, Previous, "Show it" and a tap on a notification have no such pause, unless the request had to wait for a decision.
- An older list never replaces a newer one, and a decided request does not come back from a late list.
- The page of the next request names the one just decided. The green flash plays after the server has confirmed the approval, and only when no other request is on screen.

Last paragraph:

**Tests:** all 197 test files of `apps/mobile` (2774 passed, 3 skipped), type check, `pnpm pre-pr` (61 passed).
