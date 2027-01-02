## State

Done, with the second round (see "Round 2" at the end, which also corrects the release note and the pull request text). Branch `fix/lost-answers-tickets`, based on `origin/fix/shared-parts-joined-63` at `a99969190d`. No pull request is open. Nothing was looked at in a browser.

| Point | Result | Commit |
|---|---|---|
| 1. A reply goes out twice | fixed now | `5f869c700c`, `b1ed0d754b` |
| 2. A new ticket is made twice | fixed now | `8453991ecb` |
| 3. The second resolution note is thrown away | fixed now | `486d91dbba` |
| 4. Resolve can be pressed again and again | fixed now | `a6fd79269a` |
| 5. Two people answer the same customer | fixed now | `03f1ec5781` |
| 6. Logged time and parts are doubled | fixed now | `68bf683c37` |
| 7. Starting a timer | fixed now | `a5cd9a67b4` |
| After the review | fixed now | `c743217094`, `63d643d725` |

None was fixed already, none was left out.

## How it works

- `lib/watchOutcome.ts` tells a refusal from "nobody knows"; `lib/billingWrite.ts` passes it on.
- `lib/outcomeCheck.ts` reads until an answer comes: again on `online`, when the window comes back, and with Retry. What is not there at the first look is looked for once more three seconds later, because the server can still be at work when the connection breaks.
- `hooks/useOutcomeCheck.ts` and `components/shared/OutcomeNotice.tsx` are the same for a component. `stores/ticketOthers.ts` and `components/tickets/TicketOthersLine.tsx` are point 5.

## Deviations

1. **More commits than points.** Point 1 has two: the API stores an internal note as `internal`, and my first check looked for another word. The review fixes are one commit, with one more for the translation key check.
2. **New files outside "Yours"**: those named above, and `components/tickets/useResolveOutcome.ts`. They hold shared parts or keep the lines in `TicketWorkbench.tsx` few.
3. **Two test files of the timesheet changed** (`TimesheetPage.test.tsx`, `TimesheetPage.twoForms.test.tsx`, four lines): its "Log time" is the same form, and "not known" now stands in the form and not in a message.
4. **Point 2, a form without a subject:** the server makes the subject, so the page names a ticket made since the press and the person decides.
5. **Point 3:** when the person has gone to another ticket, a message that stays has the note to copy. The note is posted without the files of the reply box.
6. **Point 4:** a lost answer on the "pending" form is as before; a second press there changes nothing on the server.
7. **Point 5:** an internal note of somebody else is no news, and an internal note of one's own is never held. The reply of the customer is no news either. When the answer was on another day, the line has the date too.
8. **Point 6:** when the lists do not show the entry, the message now says that it was not saved. "Not known" stays for a list that cannot be read or does not reach back far enough.

## Known limits

- A server that is still at work after the second look cannot be told from one that did nothing. A second press then makes a second one, as today. Only a key for each request on the server would end that.
- "Made since the press" uses the `Date` header. Where the web app and the API have different origins the browser hides it, and a computer clock that is more than two seconds fast can then make saved work look not saved. See "Lines for files of others".

## Checks

| Check | Result |
|---|---|
| Web tests of the changed folders (`stores`, `lib`, `hooks`, `components/{tickets,shared,time}`) and every web test that reads the source from disk | 835 of 835 files, 15573 tests passed, 1 todo. The web app has 3842 test files; the others did not run. |
| `npx astro check` | 7387 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 80 of 81 passed. `golangci-lint` failed because the header `pcap.h` was missing on the machine; with `libpcap-dev` installed that lint alone ran with 0 issues. The whole `pre-pr` did not run again. |
| API, contract and integration tests | not run: no API file changed |
| Review | one reviewer, ten findings: eight fixed, one fixed in part (the request still at work), one not fixed (the clock, needs the API) |

## Seen red

| Point | Red before the fix |
|---|---|
| 7 | 4 of 10: said "failed" though the timer ran |
| 1 | 17 of 19: said "failed", no read; then 1 for the internal note |
| 2 | 8 of 9: no look at the list |
| 4 | 2 of 3: a second request went out |
| 3 | 8 of 11: said "resolved", the note was gone |
| 6 | 15: no read, Save worked at once |
| 5 | 21 of 21, most of them because the function or the line was not there yet |
| Review | 12: each for its finding |

## To look at in a browser

"Lost after the server" = let the request reach the API and drop its answer (a route in Playwright that fetches and then aborts). "Lost before" = abort at once.

1. A ticket with a requester. Send a reply, lost after: "The reply was sent", the box is empty, one reply in the conversation. Lost before: after about three seconds "Not sent", the text is back.
2. The same, and go to another ticket with a draft of its own while it is checked: that draft stays, the message names the first ticket.
3. The same with the ticket read blocked too: the notice stands with Retry. Go offline and online: it reads again.
4. New ticket with a subject, lost after: the ticket opens. Lost before: the form stays.
5. New ticket with a ticket form that has no subject, lost after: the page names the ticket.
6. Two people with the resolve form of one ticket open. Both press Resolve with different notes: the second sees the name, keeps the text, and can post it as an internal note.
7. Resolve and Pending with an answer that takes five seconds: the button says that it works, a second press does nothing, the focus stays.
8. Two people on one ticket. One types a reply, the other answers: within 30 seconds the line stands above the box. Listen with a screen reader: read once, the focus stays.
9. The same, with the window of the first hidden for a minute and Send pressed at once on return: not sent, the line and "Press Send again" stand there; the second press sends.
10. Log time and Add part, lost after and lost before, in the ticket and "Log time" in the timesheet. With the keyboard: Retry and Save can be reached while it is checked.
11. Start a timer on a ticket, lost after: "Timer started", the header shows it.
12. All notices at 360 px width, in German, light and dark.

## Decisions for the owner

1. **Should the API take a key for each request (reply, ticket, time, part)?** Recommended, as work of its own: it is the only full end to doubles.
2. **Should an internal note of a colleague also be news in point 5?** Recommendation: no, as built; the line is about what the customer got.

## Lines for files of others

- `apps/web/src/components/tickets/TicketTimeBilling.tsx`, the start button (about line 497): it waits and can be reached, but has no reason while a lost start is checked. The reason stands in the message with Retry. If it should stand at the button too, use `OutcomeNotice` with `aria-describedby` there.
- `apps/api/src/services/corsPolicy.ts`, `CORS_EXPOSE_HEADERS`: add `'Date'`, so that the clock of the server can be read where the origins differ.
- `apps/docs/src/content/docs/features/ticketing.mdx`, after the paragraph "Press `Cmd+Enter`…" (about line 214):
  > If no answer comes back from the server, Breeze reads the conversation to see whether the reply was sent, and only then lets you send it again. While you write a reply, a line above the box tells you when a colleague has answered or changed the status. If that is only found when you press Send, the reply is held once; press Send again to send it.
- The same file, at the end of "Resolving a ticket" (about line 78):
  > If a colleague resolved the ticket first, their note stays. Breeze tells you, keeps your text, and offers to add it as an internal note.

## Release note

Replies, new tickets, resolutions, logged time, parts and timers no longer end up twice so easily when the connection drops. Breeze checks whether the work was done before it lets you try again. While you write a reply you also see when a colleague has answered or changed the status, and a resolution note is no longer lost when somebody else was faster.

## Pull request text

**fix(tickets): look up lost answers before a second try, and show when somebody else answered**

When the answer of the server was lost, tickets said "failed, retry" though the work was done, and the second press made a second reply, ticket, time entry or part.

- A lost answer is now told apart from a refusal. The page says that it is not known, keeps what was typed, reads what would show the result, and lets the button work again after that. Found work counts as a success.
- The read is repeated when the browser is online again or the window comes back, and with Retry. Before "not done" is said, it looks twice.
- Resolve and Pending cannot be pressed again while the answer is slow.
- A resolution note that the server did not take, because somebody else had resolved the ticket, is said, kept, and can be added as an internal note.
- While a reply is being written the ticket is read every 30 seconds, and once at Send for three seconds at most. A line above the box says who answered, or the new status. Found only at Send, the reply is held once.

No change of the API, no migration, no setting. New words in all 8 languages.

Tests: 835 web test files (15573 tests), `astro check` without errors, `pnpm pre-pr` with 80 of 81 passed; the Go lint needed `libpcap-dev` and then passed alone. Not looked at in a browser.

Refs #14905

## Round 2

Seven points from the reading of the branch, all fixed, one commit each, each with a test that was red first. Same branch, same base. No pull request is open. Nothing was looked at in a browser.

| Point | State | Commit |
|---|---|---|
| 1. A reply goes twice when the server is slow | fixed | `6cbf05dac1`, `2d5549a270` |
| 2. A resolution note is lost | fixed | `e59983bfe8` |
| 3. A colleague's ticket is taken for one's own | fixed | `b476317a79` |
| 4. Typing during the check is lost | fixed | `30f71d977e` |
| 5. The customer's new message is not shown | fixed | `3299b3e14d` |
| 6. Lost answer of Send at an AI draft | fixed | `6e918fc65a` |
| 7. Start timer waits without a reason | fixed | `99827dc198` |

### How each point works now

1. A message that got no answer and was not found is remembered with its words, kind, files and the time of the first press. The next press with the same words and kind reads the conversation first, 3 seconds at most in all (it is one read together with the look for news of others). When it is there, it counts as sent and nothing goes out. When the read is slow or fails, the message goes out. What is remembered ends with the sign-out and with a reload of the page.
2. Both messages stay until they are closed, name the ticket, and have "Copy" with the note as it stands in the form.
3. Only tickets with the source `manual` are looked at, and each candidate is read (ten at most). With a ticket form the server puts the answers below the typed words, so both are compared. If something else stands between them (the introduction of the form, which the page does not know), or no subject was typed, the page does not decide: it shows "Check whether it is yours" with the link, and the form stays.
4. The fields stand in a `fieldset` that is switched off. The focus waits on the button and goes back to the field; after an added part it goes to "Add part". "Edit" and "Add part" in the list wait too, because they would take the form away from the part that is being looked for.
5. Every comment that the conversation does not have yet brings it up to date, also internal notes. The line says "The customer wrote at {{time}}.", before the status. The messages of one customer hold the same reply once only; an answer of another colleague after that can hold it once more.
6. The same words, the same look, `OutcomeNotice` at the card; the buttons of the card wait with the reason, and its text cannot be changed meanwhile. What was not found is remembered as in point 1, so the same words typed by hand look first. Only the sending was changed, in `useTicketAiAssist.ts`; the look is in a file of its own, `useDraftSendCheck.ts`.
7. `OutcomeNotice` stands at the button, and the message with Retry is not shown as well. When the panel goes while the check is open, the message says it from then on.

### Deviations

- "Send as AI assistant" says that it is not known, in place of "failed", and reads the drafts again. It does not look in the conversation: that reply comes later and by another author, so the conversation cannot say whether the press was taken.
- The mock of `stores/auth` in `useTicketAiAssist.test.ts` keeps the other exports now (one line), because the file reaches the ticket store.
- Small new files: `stores/ticketSent.ts`, `hooks/useFieldsLock.ts`, `components/tickets/{sentTicketMatch,useDraftSendCheck}.ts`.

### Known limits

- Point 1: changed words are another message. Somebody who changes one letter after "not in the conversation" can still send a second one.
- Point 3: a colleague's ticket with the same subject and the same description, made by hand in the same organization since the press, is still taken for one's own.

### Checks

| Check | Result |
|---|---|
| Web tests: `src/{stores,lib,hooks,locales}`, `src/components/{tickets,shared,time}` with everything below them, and every web test that reads the source from disk | 841 of 841 files, 15754 tests passed, 1 todo. The web app has 3844 test files. |
| `npx astro check` | 7393 files, 0 errors, 0 warnings |
| `pnpm pre-pr`, API, contract and integration tests | not run in this round: only files of the web app changed |
| Second reviewer | none in this round; the finished difference was read once more by the author, which gave `2d5549a270` |

### Seen red

| Point | Red before the fix |
|---|---|
| 1 | 8 of 26: a second request went out, no read before it. Later 1 of 27: a file that was added since was taken away |
| 2 | 4 of 17: a short message without the note, without the number of the ticket, without the name |
| 3 | 8 of 20: the other ticket was opened |
| 4 | 2 of 22 and 1 of 57: the fields were open |
| 5 | 4 of 21, 1 of 6, and 1 of 1 in the whole ticket: no news, the conversation was not read again |
| 6 | 7 of 8: said "failed", no look. In the first of them the test itself was also wrong at first; it was corrected together with the fix |
| 7 | 2 of 82: no reason at the button |

### To look at in a browser

1. A ticket with a long conversation, scrolled to the middle, text in the reply box. Let the customer write (portal or mail). Within 30 seconds: the line says so, the message is at the end, and the place where you read has not moved. In the tests there is no layout, so this is the one to look at first.
2. New ticket and Add part with the network cut at the press: the fields look switched off, the notice and Retry can be used, and the focus ring is on the button.
3. The notice under "Start timer" and the one at the draft of the assistant, on a narrow screen.

### Corrected text for the release note

Replies, new tickets, resolutions, logged time, parts and timers no longer end up twice so easily when the connection drops or the server is slow. Breeze checks whether the work was done before it lets you try again. While you write a reply, new messages come into the conversation, and a line says when the customer wrote, a colleague answered or the status changed. A resolution note that could not be saved stays at hand to copy.

### Corrected sentences for the pull request text

In place of the sentence on the resolution note:

- A resolution note that the server did not take, because somebody else had resolved the ticket, is said, kept, and can be added as an internal note. After leaving the ticket the message stays and has the note to copy.

In place of the sentence on the reading while a reply is written:

- While a reply is being written the ticket is read every 30 seconds, and once at Send for three seconds at most. New comments come into the conversation. A line above the box says who answered, that the customer wrote, or the new status. Found only at Send, the customer's messages hold the reply once.

New sentences:

- A message that was not found after a lost answer is remembered: the next press with the same words looks again before it sends.
- A new ticket counts as found only when it was made by hand and has the same subject and description.
- While a new ticket or a part is looked for, its fields are locked.
- Send at a draft of the AI assistant and Start timer follow the same rule, with the reason at the button.

In place of the sentence on the tests:

- Tests: 841 web test files (15754 tests), `astro check` without errors. `pnpm pre-pr` ran before the last round: 80 of 81 passed; the Go lint needed `libpcap-dev` and then passed alone. Not looked at in a browser.
