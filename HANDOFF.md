# Handoff: the phone conversation and Wisp

Branch: `fix/phone-conversation` (from `origin/main` at 264f33fea7). No pull request is open.

| Point | Result |
|---|---|
| M11 (a) a message that never arrived vanishes | fixed now |
| M11 (b) Retry sends finished work again | fixed now |
| M11 (c) text gone when no conversation can be started | fixed now |
| M11 (d) Retry on an older answer sends the newest question | fixed now |
| M11 (e) two quick taps in History | fixed now |
| M12 strip, fleet card, alert card | fixed now. The pill already gives the same numbers, but from its own copy of the rule, because its file is not ours (lines below) |
| M20 Stop, and the hidden error | fixed now |
| M24 silent failure in the Wisp thread | fixed now |
| M25 spoken names, announced failures | fixed now |

None of the points was fixed already, and none was left out. Nothing was tried on a phone.

## Deviations

1. **Order of work.** Most of the code was written before its tests. To see them red, the finished tests were run against the old sources (see "Seen red"). Exceptions: one bug was found by a test (see "Checks"), and the cases from the review were written after their fixes.
2. **Messages that were not sent stand below the conversation**, directly above the text box, not inside it. `ConversationList.tsx` is not ours. It also means that reading the conversation again can never remove such a message.
3. **A third label.** When the server cannot be asked, the message says "This may not have been sent." instead of "Not sent". Retry reads the conversation first.
4. **Typing during an answer** keeps the text in the box. Sending is possible once the answer has ended or was stopped.
5. **A refused model** now leaves the message as "Not sent" with the reason; before, its text went back into the box. The same holds for a message behind the question "continue in a new chat or keep the model".
6. **"New chat" on a chat that never started** discards its unsent message. In every other case the message is kept.
7. **Wisp: an expired conversation rolls over by itself, once**, with the same reply. Home asks first ("Send in a new chat").
8. **`screenHarness.ts`** in `src/screens/chat` is a new test support file. It runs a screen's hooks without React Native, so that taps, late answers and the background can be tested.
9. **`deriveStripFleetSegments`** keeps a default for its new second argument only because `src/components/fleetBarSegments.test.ts` (not ours) calls it with one. The strip always passes the second argument.
10. `discardTurn` was removed from `aiChatSlice.ts`: nothing used it any more.

## Checks

| Check | Result |
|---|---|
| All tests of `apps/mobile`, final commit | 199 of 199 files; 2804 passed, 3 skipped, 0 failed (before: 193 files, 2687 passed, 3 skipped) |
| `npx tsc --noEmit` in `apps/mobile` | no errors |
| `pnpm pre-pr`, final commit | 61 passed, 0 failed, 0 skipped |
| Reviewer subagent, one round | 11 findings (4 high, 5 medium, 2 low), all from reading the code; all fixed |

- While the tests were being written, the screen test found a bug of our own: "New chat" threw an error when a message was on its way. It is fixed and has a test.
- The fixes after the review were not reviewed a second time. They have tests.
- The test that holds that finished messages are not drawn again (`ConversationList.rerender.test.ts`) is unchanged and passes.

## Seen red

- **New and changed tests against the sources of `origin/main`:** 105 of 233 failed. Examples with the right reason: the unsent list stays empty instead of holding "restart the spooler"; "No reply. Tap to retry." instead of "Monthly AI budget used up."; "second" is sent instead of "first"; the history opens "first" instead of "second"; the fleet card says "all healthy" for 20 of 150 devices.
- Many of the 105 are tests of new functions and fail there only because the function does not exist.
- Three of the 105 are not evidence. They are older tests in `aiChat.test.ts` (no verdict on a token refresh) that were upset by answers the new Stop tests had prepared and the old code never used.
- **The cases from the review against the commit before them:** 15 of 464 failed, all of them new or extended.

## What to try on a phone

1. **Not sent.** Data: any conversation. Turn on flight mode, send "test one". Expect "This may not have been sent." with Retry. Turn flight mode off, tap Retry. Expect the message once, with an answer.
2. **The work was done meanwhile.** Data: a question that takes about 20 seconds. Send it, turn on flight mode at the first word, wait until it is surely finished, turn flight mode off. Expect the full answer, by itself or after "Tap to retry", and the question only once. Compare on the web.
3. **No conversation can be started.** Data: a new chat. Flight mode on, send. Expect the text with Retry. Flight mode off, Retry.
4. **Retry on an older answer.** Data: a conversation with a failed answer and a later good one. Tap retry on the older one. Expect the older question to be sent.
5. **History.** Data: two conversations. On a slow connection open History and tap one, then at once open History again and tap the other. Expect the second one.
6. **Stop.** Data: a long answer ("describe every device"). Tap Stop in the middle. Expect the text so far to stay and the send button to return. Try also Stop directly after sending.
7. **AI budget.** Data: an organization whose monthly AI budget is used up. Send a message. Expect the reason, not "No reply."
8. **Issues.** Data: a fleet with only low alerts. Expect "no issues" on Home and the same on Systems. Raise a high alert, leave Home and come back. Expect "1 issue" on both, and "warning" in the pill and the alert card. Open Fleet Hygiene findings are part of both numbers.
9. **Fleet card.** Data: more than 20 devices. Ask "how is my fleet?". If the card looked at a part, expect "20 of N devices shown".
10. **Wisp after hours.** Data: a Wisp thread whose conversation is more than two hours old. Reply. Expect an answer in the same thread.
11. **Wisp failure.** Data: a Wisp thread. Reply in flight mode. Expect the reason and Retry. Then break the connection in the middle of an answer. Expect the red line and a working "Tap to retry".
12. **Background.** Data: a long answer on Home and one in Wisp. Put the app in the background for a minute and come back. Home catches up by itself; Wisp offers the retry, which shows the finished answer.
13. **Spoken names.** VoiceOver, then TalkBack. Expect "History", "New chat", "Send message", "Stop answer", "Retry: …", and that a failure is read out.
14. **Largest system text.** Data: two unsent messages. Expect both to be readable (the list scrolls) and the text box to stay reachable.

## Decisions for the owner

1. **Keep unsent messages when the app is closed?** Today they are lost then. Keeping them means storing message text on the phone. Recommendation: leave it as it is until somebody asks for it.
2. **Stop in the Wisp thread?** It was not in the brief, and the server route is the same. Recommendation: yes, as a small follow-up.
3. **Severities in `/mobile/summary`?** The strip counts from the alerts the phone has loaded, which is the same list Systems uses. An exact number for a very large fleet needs the server. Recommendation: yes, together with the next change of that route.
4. **May Home roll over to a new chat by itself, as Wisp does?** Recommendation: no. In Home the person chose the conversation, and a new one has lost its context.

## Lines for files of others

- `src/screens/chat/components/StatusPill.tsx`, `selectAlertCounts`: use the shared rule.
  ```ts
  import { countIssues } from '../../systems/issueRule';
  const { critical, warning } = countIssues(alerts);
  ```
- `src/screens/systems/heroCopy.ts`: take the split into critical and warning from `issueTier(alert.severity)`. Today the hero paints a high alert red, while the pill, the strip and the card count it as a warning.
- `src/screens/chat/blocks/AlertCard.tsx`: take the colour from `issueTier` too; it paints high like critical.
- `src/screens/chat/components/AiMessage.tsx`: give the "Tap to retry" line `accessibilityRole="button"`.
- `src/components/fleetBarSegments.test.ts`: pass the issues as the second argument, then the default in `homeFleetStripCopy.ts` can go.
  ```ts
  deriveStripFleetSegments(summary(devices), { critical: 0, warning: 2 })
  ```

## Release note

**Messages to Breeze AI that did not go out stay on screen.** They are marked "Not sent", with the reason and a Retry button for exactly that message. They are kept only while the app is open: a message that was not sent is lost when you close the app.

**Retry looks first.** After a lost connection the app reads the conversation before it sends anything. If any part of an answer is there, it follows that answer, also while it waits for an approval. Your request runs again only when there is no answer at all, or when Breeze itself reported that the answer failed.

**Stop.** You can stop an answer while it is being written. What is already there stays.

**Honest numbers.** Home and Systems now agree on what an issue is: an open alert of severity critical, high or medium, plus open Fleet Hygiene findings. When a card looked at only a part of your devices or alerts, it says so.

**Wisp.** A reply in an older thread gets an answer again, and if something goes wrong you see why and can retry.

**VoiceOver and TalkBack** now name the History, New chat, Send and Stop buttons and read out failures.

## Pull request text

**Title:** fix(mobile): unsent messages stay on screen, and Retry reads the conversation first

**Body:**

### Summary

- A message that did not reach the server stays as "Not sent", with its reason and its own Retry. These messages are kept in memory only and are lost when the app is closed.
- After a broken connection Retry reads the stored conversation first. If any row of an answer follows the question, the app follows the conversation as it is, also while an approval is pending. A message the server does not have is sent. A stored message runs again, with the server's `retry` flag, only when no row of an answer follows it, or when the server itself reported that the answer failed.
- Retry on an older answer uses the question of that answer. Of two quick taps in History, the last one wins.
- A Stop button takes the place of Send while an answer is written (`POST /ai/sessions/:id/interrupt`). What was written stays.
- An error with a reason is no longer replaced by "No reply."
- One rule says what an issue is (critical, high, medium; not acknowledged). The strip on Home, the cards in the conversation and Systems use it. The strip is read again on focus. A card that saw a part says so.
- Wisp: failures are visible and can be retried, and an expired conversation goes on in a new one.
- Spoken names for History, New chat, Send and Stop; failures are announced.

### How it works
- Messages that did not go out live in their own list (`unsent`), not in the transcript, so reading the conversation again cannot remove them.
- The decisions (`retryStep`, `matchStored`, `classifyRefusal`) are pure functions in `turnState.ts`, shared by Home and Wisp.
- `streamChat` reports exactly one outcome per stream. React Native reports a broken connection twice.
- After a second run whose fate is unknown, the next Retry compares the stored conversation with the one before that run. Any change since means that the run left something, and it is followed.
- `screenHarness.ts` runs a screen's hooks in Vitest; the wiring of Home and the Wisp thread is tested through it.

### Linked Issues

Refs #14905

### Merge Danger

**Door:** two-way (revert; no stored data changes)

**Blast radius:** the AI conversation on Home and the Wisp thread in the phone app

### Type of Change

- [x] Bug fix

### Testing

- [x] Existing tests pass: all of `apps/mobile` (199 files, 2819 passed, 3 skipped), type check
- [x] Added new tests
- [ ] Manual testing: not tried on a device

### Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included

No setting is added or moved. No change in the API, native code, `app.json` or dependencies. Docs: `features/mobile.mdx`.

## Round 2

The title, the release note, the pull request text and `mobile.mdx` above are already corrected. The tables "Checks" and "Seen red" describe round 1; the numbers of this round are below.

| Point | Result |
|---|---|
| 1. Work can be done twice | fixed. After a broken connection any row of an answer, finished or not, means: follow the conversation. Only a question without such a row runs again |
| 2. Sent twice by the question about another model | fixed. Retry on that message clears the question and `parkedRef` |
| 3. Typed text is lost in Wisp | fixed. While Retry reads, sending is off, the box can still be written in and keeps its text, and a line above it says why |
| 4. Spoken twice | fixed. The two announcements beside the shared message are gone |
| Texts | corrected, and the sentence about a third time is out |

**What else changed with these points**

- **Point 1, the wait in Wisp:** the app follows an answer for five minutes, the time the server waits for an approval (before: two). After that it says "Lost track of this reply. Tap to retry." instead of showing an unfinished answer as finished. That Retry follows again; it does not run the request.
- **Point 1, what still runs again:** an answer that the server itself ended with a reason (a timeout, the provider, the budget) runs again on Retry, as on the web. Steps that were finished before can then be done again. The documentation says so. If the connection of such a second run breaks too, it runs again only if the stored conversation has not changed since.
- **Point 1, an answer that is dead on the server** (for example after a restart in the middle) is followed too and never runs again. The person can write a new message.
- **Point 2, the same in time:** while "Continue in a new chat" is on its way, Retry sends nothing and says so; while Retry reads, "Continue" does nothing and says so. Without this, both could send the message.
- **Point 3:** if Wisp is paused while Retry reads, the reply stays as "Not sent". Before, it would have disappeared. On Home, a tap on Send that meets an answer which has just begun keeps the text too.
- **Point 4:** the failures on the conversation itself ("Not sent …", the red line) are still announced by us, because no shared message shows them. Where both used to appear for one failure in Wisp, only one is left.

**Link to the session:** it stood in no text of this file. It stands in the messages of the three commits of round 1; the new commit does not have it. Taking it out there needs a force push of a branch that is already pushed, so I left it. When the packages are put together, leave out the lines that begin with `Claude-Session:`.

**Seen red, this time before the code was changed:** 16 of 444 tests in `src/screens/chat` and `src/screens/wisp` failed, all of them new or changed. Examples: the request goes out a second time while an approval is pending (2 streams instead of 1); the question about another model is still there after Retry; the text of a reply is taken while Retry reads; the announcement is made beside the shared message.

**Checks on the final commit**

| Check | Result |
|---|---|
| All tests of `apps/mobile` | 199 of 199 files; 2819 passed, 3 skipped, 0 failed |
| `npx tsc --noEmit` in `apps/mobile` | no errors |
| `pnpm pre-pr` | not run again in this round |
| Review | none in this round |

**To try on a phone, in addition**

15. Data: a Wisp thread and a request that needs an approval. When the approval appears, put the app in the background, come back, tap "Tap to retry". Expect the app to go on waiting. Approve. Expect the answer, and the work done once (compare on the web).
16. Data: a conversation whose model cannot be changed in the middle. Choose another model, send, and when the question appears choose the former model and tap Retry. Expect the question to go away and the message once.
17. Data: a Wisp reply that failed in flight mode, and a slow connection. Tap Retry and write at once. Expect the line "Checking your last reply …" and your text still in the box.
18. VoiceOver, with the package for the shared message in: in flight mode tap "Tap to retry". Expect the failure to be spoken once.
