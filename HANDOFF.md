# Phone app: tickets and time

Branch: `fix/phone-tickets-and-time`, 10 commits on `origin/main` at `264f33fea7`. No pull request was opened. The second round is described at the end.

| Point | Result | What it does now |
|---|---|---|
| M10 Resolve | fixed now | One tap on **Resolved** opens **Resolution note (visible to requester)**. Its own button **Resolve ticket** resolves. The error message after the first tap is gone. |
| M13 Replies marked read too early | fixed now | The ticket is read first. Replies are marked read after that read is drawn. Coming back to the page or the app, and the return of the network, read again. Pull to refresh works. A failed read marks nothing and says so. |
| M17 Ticket list | fixed now | A filter change clears the rows and shows "Loading tickets…". A failure stands in the place of the list with **Try again**. More tickets load while scrolling, with "50 of 213 tickets". Closed is sorted newest first. |
| M18 Lost text | fixed now | One draft for each ticket (text, visibility, resolution note) and one for the new ticket, per account. Text typed during a send stays. After a time limit the agreed sentence appears, with **Open ticket list**. A refusal shows the server's sentence. |
| M19 Timer | fixed now | A stored stop is sent as soon as the phone is connected, then again after 5 s, 15 s, 30 s, 1 min, 2 min and every 5 min. Its line has **Send now**. On another ticket the button says **Start timer here** and does that. |

No point was fixed already, and none was left out. Notes still start as internal.

## Deviations

1. **Drafts at sign-out are removed by the timer bar**, not by `services/auth.ts`, which is not in "Yours". The bar exists for the whole signed-in session and reacts to a deliberate sign-out. If that removal fails, the error is reported internally but the person is not told. The lines for the better place are below.
2. **Attachments are not in a draft.** Only text and choices are kept.
3. **"On the screen" means drawn on the ticket page**, not scrolled into view. See decision 2.
4. **For a comment the sentence says "Check the conversation"** instead of "Check the list", because that is where the comment would be. The page reads the ticket again by itself.
5. **The Reply / Internal note tabs are locked while a comment is being sent**, so that a failed internal note cannot come back as a reply.
6. **A 408, 502, 504 or 520–524 counts as "no answer"**, also for a timer start. Before, the phone took it for a refusal although the server may have started the timer.
7. **Stopping a timer still switches the composer to Internal note, also over an unsent reply.** The reviewer suggested keeping the reply. I left it: the note about the work would otherwise be typed into a public reply.
8. A failed comment or status change is shown as a fixed line on the page instead of a short toast. It is a toast only when the person has left the page.
9. `shouldReplayNow` and its 6 tests were removed in round 1. That was a mistake: the new retry did not replace it. With an empty queue, the phone no longer asked the server on reconnect. Round 2 brings back the behaviour and the 6 tests, now against `createBacklogRetry`.
10. The phone app has no component test runtime, so there is a small one for tests: `screens/tickets/miniReact.testkit.ts`. The app never imports it.

A small gap remains: the server marks *all* replies of a ticket as read. A reply that arrives between the phone's read and that call is marked without having been shown. Closing it needs an "up to this comment" value in the API.

## Checks (round 1)

| Check | Result |
|---|---|
| All tests of `apps/mobile`, last commit of round 1 | 200 of 200 files ran; 2,791 passed, 3 skipped, 0 failed (before the work: 193 files, 2,687 passed, 3 skipped) |
| Type check of `apps/mobile`, last commit of round 1 | clean |
| `pnpm pre-pr`, last commit of round 1 | 61 passed, 0 failed, 0 skipped |
| Review | one reviewer, one round, 9 findings: 8 fixed, 1 left on purpose (deviation 7) |

Nothing was tried on a real phone or with a screen reader. Large text and VoiceOver/TalkBack names were checked in the code only.

## What was seen red

- **List (M17):** 10 tests failed before the change: the old rows stayed, and there was no second page. The sort test failed with "expected null to be 'newest'".
- **Timer logic (M19):** 27 tests failed. 25 of them failed because the functions did not exist yet. The other two failed on behaviour: the old sentence, and the role being blamed for a bad network.
- **Timer bar:** run against the old bar, 4 of 5 tests failed. The stored stop was not sent, and a stopped timer came back as running.
- **Ticket page and new ticket:** run against the old screens, 16 of 18 tests failed. 4 of the 5 new-ticket tests failed there only because the old button had no accessibility name, so they are weak proof about the old screen.
- **Review fixes:** each of the 8 had a test that failed first (9 tests).
- **Not seen red first:** the small modules for reading, drafts, sends in progress and failure sentences (34 tests) were written together with their code. The ticket page tests cover the same rules and were seen red.

## What to try on a phone

Needed: a technician account, two open tickets A and B, a customer contact who can reply on A, and more than 50 closed tickets.

1. Ticket A: tap **Resolved** once. The box opens without an error, and **Resolve ticket** is grey. Type a note and tap it. The ticket is resolved.
2. Open ticket A and lock the phone. Let the customer reply, then unlock. The reply appears, and only then the dot in the list goes away.
3. The same in flight mode: the page says that new replies may be missing, and the dot stays. Turn flight mode off. The reply appears by itself.
4. Pull down on ticket A. It refreshes.
5. List: tap **Closed**. The open tickets disappear at once. Scroll down: the count grows past 50.
6. Turn on flight mode and tap **Open**. The failure stands in the place of the list. Turn it off and tap **Try again**.
7. Ticket A: type an internal note, close the app completely and open ticket A again. The note is there, still as an internal note.
8. On a slow connection, send a note and go on typing at once. The sent part disappears, and the new words stay.
9. **New ticket**: fill in the form, go back, and open it again. "Draft restored" and everything typed is there. **Start over** empties it.
10. Sign out and sign in with the same account. No draft is left.
11. Start a timer on A, turn on flight mode and stop it. After 3 seconds the line with **Send now** appears. Turn flight mode off. The entry is sent by itself, with the time of your tap.
12. Start a timer on A and open B. The button says **Start timer here**. Tap it: A has an entry with an end, and the timer runs on B.
13. Repeat 12 in flight mode, then reconnect. A has one entry, not two.
14. Set the largest system text and turn on VoiceOver or TalkBack. Go through the resolve box, the **Send now** line and "Draft restored".

## Decisions for the owner

1. **Order of Closed.** "Newest" is the day a ticket was *created*, as on the web. An old ticket that was closed today is therefore far down. Recommendation: sort Closed by last change, on the phone and the web together.
2. **When a reply counts as read.** Now: when the page has drawn it. In a long ticket it can still be below the visible part. Recommendation: keep it, and add "up to this comment" to the API first if it should be stricter.
3. **A key against double tickets.** The app can only warn after a time limit. Recommendation: let the API accept a key for each new ticket and each comment, so that a second try returns the first one.

## Lines for files of others

Taken; the orchestrator puts them in later. `apps/mobile/src/services/auth.ts`, in `clearAuthData`, in the deliberate branch:

```ts
import { TICKET_DRAFTS_KEY, clearTicketDrafts } from '../screens/tickets/ticketDrafts';

...(options.deliberate === true
  ? [
      { key: QUEUE_KEY, run: () => clearQueueForSignOut() },
      { key: TICKET_DRAFTS_KEY, run: () => clearTicketDrafts() },
    ]
  : []),
```

A removal that fails is then reported like the other ones. After that, the `signingOut` effect in `TimerBar.tsx` and `selectSigningOut` in `ticketsSlice.ts` can go.

## Release note

**Phone app: your notes stay, and the timer sends itself**

- Text you have not sent stays on your phone, for each ticket and for a new ticket, until you send it or sign out.
- One tap on **Resolved** opens the resolution note. **Resolve ticket** finishes it.
- Replies are marked read only after the app has loaded them. Pull down on a ticket to refresh it.
- The ticket list loads more as you scroll, shows how many there are, and says so when it can't load. Closed tickets show the newest first.
- If a new ticket gets no answer in time, the app tells you that it may already be saved and takes you to the list, with the newest ticket at the top.
- A timer you stopped without a connection is sent by itself, or at once with **Send now**. On another ticket, **Start timer here** stops the old timer and starts a new one.

## Pull request text

**Title:** fix(mobile): keep unsent ticket text, mark replies read once shown, and send stored timer stops

**Body:**

## Summary

- **Tickets:** unsent text is kept per ticket and for a new ticket, for the signed-in account. Resolving has its own box and button with the web's words. Replies are marked read only after a fresh read has been drawn on a page that nothing covers. The ticket page has pull to refresh.
- **List:** a filter change clears the rows, a failure stands in the place of the list, more pages load while scrolling, and Closed is sorted newest first.
- **Time:** a stored stop is sent by itself with growing pauses, and has **Send now**. Each reconnect asks the server which timer is running. An entry whose start was never confirmed waits for that answer. **Start timer here** on another ticket stops the old timer and starts the new one without losing time or counting it twice.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way. Revert the PR; drafts left on a phone are then simply not read.

**Blast radius:** tickets and time tracking in the phone app. No API, schema, native code or version change.

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: all 201 test files of `apps/mobile` (2,825 passed, 3 skipped), type check, `pnpm pre-pr`
- [x] Added new tests, including tests that run the real timer bar, ticket page and new-ticket form

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Round 2

| Point | What it does now |
|---|---|
| 1 Running timer after a start without network | Every change from offline to online asks the server once, also with an empty queue. That shows the running timer and confirms a start that had timed out. If the server does not answer, the phone asks again with the same growing pauses. It also does so when the first question at app start gets no answer while the phone counts as connected. |
| 2 Work recorded twice | An entry with `unconfirmedStart` is posted only after the server has answered which timer is running. Until then it stays in the queue, and everything behind it waits too. A retried entry also waits when the week's entries cannot be read, because its end may have been sent already. Stop tapped during the question no longer brings the timer back. |
| 3 Replies under an approval | `useTicketRecord(ticketId, connected, covered)`. Covered counts like having left the page. When the cover goes, the ticket is read again and then marked. |
| 4 **Open ticket list** | Opens all open tickets with `sort=newest`, on every page of the list. A chip **Newest first** shows this; a tap on it, or on **Closed**, goes back to the usual order. |
| 5 App closed during Create | The draft is marked on the phone before the request leaves. A refusal takes the mark away, but not the mark of an earlier try that got no answer. A session that ended during Create leaves no mark. |
| 6 Stop answered with 502 or 504 | Stored and sent later. Start and Stop use the same list: 408, 502, 504, 520, 522, 523, 524. |
| 7 A note that is only a photo | Stays internal when live chat starts. Attachments count in every state, also while uploading or failed. |

**To connect further covers:** in `TicketDetailScreen.tsx`, `covered` comes from `selectTakeoverVisible(state.approvals)`. Add others with `||`.

### Good to know

- **If the server refuses the question (point 2)**, for example with a 403, the entry waits for as long as that lasts. After three tries the bar shows its existing message for a refused role.
- **One way to a double entry remains.** A start times out but reaches the server, the person taps Stop, and the server's timer is ended by something else before the phone gets its answer: on the web, or by starting another timer. The server then truthfully says that this timer is not running, and the entry is posted. Comparing with closed entries by start time could overwrite a real second visit, so I did not do it. A key for each start in the API would close this.
- **A session that ends during Create (point 5)** can end after the server has made the ticket. As asked, there is no warning then.

### Seen red

Each point had a failing test before its change. Run against the code of round 1:

- **Point 1:** 5 tests. The bar stayed empty, the start stayed unconfirmed, and the restored reconnect test got 0 sends instead of 1.
- **Point 2:** 3 tests. The entry was posted although nobody had answered. The test for Stop during the question guards a case that only point 1 makes reachable. It fails when the second look at the queue is taken out.
- **Point 3:** 2 tests. Replies were marked under the approval.
- **Point 4:** 5 tests. The list query had no `sort=newest`. The 3 tests of the store failed because the new actions did not exist yet.
- **Point 5:** 2 tests. The draft had no mark during the send, and a session that ended showed the warning. The 3 other new tests (refusal, reopened page, earlier try) passed before as well; they guard the new mark.
- **Point 6:** 4 tests, one for each status. The stop was reported as failed.
- **Point 7:** 2 tests. The note became a reply.

### Checks

| Check | Result |
|---|---|
| All tests of `apps/mobile`, final commit | 201 of 201 files ran; 2,825 passed, 3 skipped, 0 failed |
| `npx tsc --noEmit`, final commit | clean |
| `pnpm pre-pr`, final commit | 61 passed, 0 failed, 0 skipped |

There was no second reviewer round, and nothing was tried on a real phone.

### To try on a phone, in addition

1. Start a timer, close the app completely, turn on flight mode and open the app. Turn flight mode off. The bar shows the timer, and the ticket says **Stop timer**.
2. Open a ticket and let an approval come up. Let the customer reply, then decide the approval. The reply appears, and only then the dot goes away.
3. On a very slow connection, tap **Create ticket** and close the app completely at once. Open **New ticket** again. "Draft restored" comes with the warning, and **Open ticket list** shows the newest ticket first.
4. Add only a photo to an internal note, then let live chat start. The composer stays on **Internal note**.
