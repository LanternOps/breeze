## State
Done. The branch is complete and pushed.

# Handoff: Office add-ins, five packages as one branch

Branch `fix/addins-signed-in-stop-and-keep`, from `origin/main` at `08963a00ef`, head `03f731b3ee`. No pull request is open. No migration.

## Points

| Point | State | Where / in one line |
|---|---|---|
| Merge A, T, R, U, C | done | One merge commit each, in that order. `TimeWidget.refresh` is T's. `chatController.ts` is C's, with A's protection of the owner put in by hand |
| 1. Lost sign-in ends an answer that still runs | fixed now | No made-up `turn_complete` any more; the history is read after a lost sign-in; `running: true` keeps the pane busy. `unsentQuestions` was already gone in A, its test is kept |
| 2. A result after 401 | fixed now | `resultSender.ts`: goes again for 5 minutes; the request itself checks whose conversation it is |
| 3. `serverSentence` | fixed now | `chatErrors.ts`: both places are checked; from 500 on only a sentence beside a code |
| 4. Keys in an open panel under the sign-in screen | fixed now | `Panel.tsx` |
| 5. `signInEnded` while reconnecting | fixed now | `tech/messages.ts`, `useSignedOutGone.ts`, `paneMemory.ts` |
| 6. One `toolLabel` | fixed now | `core/lib/toolLabel.ts` stays, the other file is gone |
| 7. The question of Undo is announced | fixed now | `ChangesPanel.tsx`, with the comment at the top |
| 8. The undo record stays a spread | test added | Green from the start: it describes what has to hold |
| 9. Comment "(none)" | fixed now | `apps/outlook-addin/src/chat/captureContext.ts` |
| 10. Sign-in screen names the program's own document | fixed now | `SignInScreen.tsx`, `App.tsx` |
| 11. "Reload the task pane" | nothing left | No such sentence in the shared part, the four add-ins or the documentation page |
| N1. An email being written was not sent | fixed now | One `subjectOf` for every reader of the subject in Outlook, also the technician's; drafts are told apart by their object |
| N2. `error`, then `done`, after a gap | fixed now | The second end joins the read under way |
| Stop button | done | `chatController.ts` (`stop`), `Composer.tsx`, `client.ts` (`stopSession` through `conversationFetch`), types exported |
| `500 stop_failed` leaves an audit entry | fixed now | `sessions.ts`, with the result `failure` |
| Exchange of the sign-in | fixed now | `routes/clientAi/auth.ts`: refused calls do not count, 429 has `Retry-After`. CORS already lets the pane read it |
| Documentation and its index | done | `ai-for-office.mdx` in one edit, `docsIndex.json` built again |

## Deviations

1. **Opening a chat from the history:** the history is read first, then the stream is opened, then the history is read again when the answer may still run. The read that decides comes after the stream is open, as asked; the first one shows the chat at once.
2. **`running` absent** (an older server) is not simply "not known": then the last row decides, as in C, and only a chat that ends in the middle of an answer is asked again after 3, 10 and 30 seconds. `null` is always "not known", unless the chat is closed or its last row is older than 10 minutes.
3. **The button shows "Stop"** and is named "Stop answer" for a screen reader and in the tooltip. With the whole name it could not be as small as Send in a pane of 320 px. Send has a fixed width now, so nothing moves.
4. **Stop on an older server (404):** the cards that went are answered with "rejected" and what the answer asked for meanwhile is done as before. Otherwise that server would hold the answer for 5 minutes.
5. **When the answer ended before Stop was answered,** the history is not read again: its end has arrived on the stream.
6. **An end that never comes.** While an answer is known to run and no event arrives for 30 seconds, the history is asked. So neither a missed end nor a Stop leaves the pane busy for good.
7. **The result of a change that was being made when Stop was pressed** is refused by the server; the pane says nothing about it and shows the change as done. The same change reads "failed" when the chat is opened again later, because that is what the server stored.
8. The second click of a double click on Send does not press Stop, which stands there by then.
9. Banners of a lost sign-in are also left out for "Flag", "Try again" and "Ask again": the sign-in screen says it.
10. An email without a subject that was changed between two tries reads "(not the one from your first try)".
11. Requests and results in the history whose outcome is not known both read "Result not known"; "not done" and "no result" are gone.
12. `getMessageMetadata` in a draft: to and cc are objects of Office too, as the subject was. Older, and not changed.

## Checks

Node 22.24.0 (pinned: 22.23.4).

| Check | Files run | Result |
|---|---|---|
| `packages/office-addin-core`, tests and type check | 34 of 34 | 586 passed |
| `apps/outlook-addin` | 30 of 30 | 316 passed |
| `apps/excel-addin` | 20 of 20 | 148 passed |
| `apps/word-addin` | 13 of 13 | 77 passed |
| `apps/powerpoint-addin` | 13 of 13 | 62 passed |
| `apps/api`: `routes/clientAi`, `services/clientAi*`, `streamingSessionManager*`, `rate-limit`, `corsPolicy` | 74 of 74 | 1085 passed |
| `apps/api/src/__tests__/*.test.ts` (the contract tests) | 65 of 65 | 1206 passed |
| Integration tests of this area on a real Postgres | 5 | 65 passed |
| RLS coverage, strict | 1 of 1 | 117 passed |
| `pnpm pre-pr`, with the type check of `apps/api` | 69 checks | 69 passed, 0 failed, 0 skipped |

The API checks ran before the corrections of the review, which touch only the shared part of the add-ins; the five programs and `pre-pr` ran after them. Not run: the rest of the integration tests, `multiApi`, the full suite of `apps/api`, and real Office. `origin/main` has moved on by 6 commits since; a trial merge has no conflict.

### Seen red

Each test was written first and failed for its own reason: point 1: 4 tests, 2: 2, 3: 7, 4: 1, 5: 1, 7: 1, 10: 2, N1: 7, N2: 2, audit entry 1, exchange 1, Stop in the pane 7. Of the Stop tests of the controller and the history 26 were red; most only because `stop()` did not exist yet. A's protection was taken out for a try: exactly the two tests "another person signs in …" failed. Not seen red: point 8, and the case of an access that was switched off in point 2.

After the review 7 more were red, each for its own reason.

### Chromium

The four built panes with the Office doubles of the tests and a made-up server, 320×480 and 400×700. The panes have no dark colours. In all eight: a question, Stop at exactly the place and size of Send, a card, Stop with the keyboard, the card gone, "Answer stopped" and the focus in the text field, a Stop that fails and a second one that works, History by keyboard (Tab stays inside, Escape goes back to its button), a chat opened while its answer runs, the sign-in screen over that chat, and afterwards the half-written question and the whole answer, once. Nothing was wider than the pane. **Found there and corrected:** after a Stop that failed the focus was nowhere.

### Review

One reviewer read the whole joined difference, one round: six findings, nothing applied twice and nothing of one person with another. Five are fixed, each with a test that was red:

- The event stream opened late (after the question had gone): an answer that ended before was never seen, "Working…" stayed until Stop.
- The answer came, the confirmation of the question did not: the question said "Not sent".
- A dead connection during a pressed sign-in left the buttons off. The exchange ends after 30 seconds now. Office's own window has no limit, because a person may take their time there.
- "The answer could not be stopped" stayed after the answer had ended.
- A Stop that the pane had given up could still arrive and stop the next answer. It is taken back now.

Left, because the file is not in this package: line F below.

## To try on a real computer

Windows and Mac each unless stated; "Outlook ×4" is classic Windows, new Windows, Mac and web.

1. **Outlook ×4, a draft. Most important.** Write two paragraphs, put the cursor between them, ask for a sentence, Apply. It stands at the cursor, or at the top when Outlook no longer knows the cursor; both paragraphs are there.
2. **Any program, sideloaded; above all Office on the web and the Mac.** "Sign in with Microsoft": the window closes by itself and the chat opens. Close the window instead: "Microsoft sign-in was cancelled. Try again." Block popups, allow them, try again.
3. **Any program.** Ask for a long text and press Stop with the mouse, then once with Tab and Enter. The text so far stays, and you can type the next question at once.
4. **Excel and Outlook.** Ask for a change, leave the card open, press Stop. The card goes and nothing is changed.
5. **Word.** Ask for a large change, press Apply and at once Stop. The change is in the document once and under Changes.
6. **Outlook ×4.** Select one word of a draft, ask for another, click in the pane, Apply. It is replaced in the sentence. If the card is refused every time, that Outlook drops the selection at the click.
7. **Outlook ×4, a new email with a subject and some text.** Ask "what is missing?". The answer knows the text. Open a second draft and press "Try again" on a question that was not sent: the pane says that another email goes.
8. **Outlook, pinned pane.** Network off, ask about email A, open email B, network on, "Try again". The pane says that B goes. The same with two emails of one conversation.
9. **Outlook, Windows, a plain-text draft.** Two paragraphs arrive with their line breaks.
10. **Outlook, reply.** The reply window shows the same paragraphs as the card.
11. **Excel, formula.** A1:C1 = 20, 20, 2; D1 = `=SUM(A1:C1)`. Ask "write 1 into D1", Apply, Undo. The card shows the formula crossed out; afterwards D1 is the formula and shows 42.
12. **Excel, types.** A2 = `'007`, B2 = TRUE, C2 empty, D2 = the text `3/4`. Ask for "x" in A2:D2, Apply, Undo: all four as before. Repeat with the format Text, and with the format changed to Number before Undo.
13. **Excel, question of Undo.** Apply 1 and 2 in A4:B4, type 9 in B4, Undo: nothing changes and B4 is named. Undo again: both as before.
14. **Excel 365, spilled formula.** E1 = `=UNIQUE(C1:C5)`. Write 1, 2, 3 in E1:E3, Undo. No `#SPILL!`.
15. **Excel, large** (also on the web). A whole column selected: only the address goes and Excel does not stall. Clear 50,000 filled cells: the card appears with the rows.
16. **Excel.** Leave a cell in edit mode and ask. After at most 10 seconds the question goes, with "could not be read" under it.
17. **Word.** Replace a page, a picture, and a word that is there five times. The cards show both texts, "picture or object", and "5 places in the document".
18. **Any program.** Leave the pane open for more than 12 hours with a typed text, once asleep and once with the network off at waking. Either nothing visible happens, or the sign-in screen comes over the pane and the text is there afterwards.
19. **Any program.** During an answer change from Wi-Fi to a phone's hotspot. The answer is there once and whole.
20. **Any program.** With a card open close the lid for 6 minutes. Apply changes nothing and says so.
21. **Word.** Network off, Apply. The text is in the document once, and "Breeze was not told. Sending it again…" goes when the network is back.
22. **Any program.** "Use another account", choose the second one, close and open the pane: it is at the foot. Then "Sign out" and sign in again.
23. **Office on the web.** Type in the document while the session runs out. The typing stays in the document.
24. **Outlook, technician** (Windows classic and new, Mac). Type a ticket, go to another email and back: "Draft restored". The same with a time entry. Press "Create ticket" and change the email at once: on return the ticket is marked as linked.
25. **Outlook, technician.** With a typed ticket revoke the link under Settings → Outlook Add-in Bindings and press "Create ticket". The pane says that you were signed out. Link again: the sentence goes within 30 seconds and the text is there.
26. **Outlook, technician.** Pin the pane, let the session run out, click another email, sign in: the tickets of the new email appear. Open "Technician sign-in", "Use another account", "Back", then "Sign in with Microsoft": the former person comes, not the chosen one.
27. **Any program, Narrator or NVDA on Windows, VoiceOver on the Mac.** An answer is read once when it is complete; a card, an error and the question of Undo at once; "Answer stopped" once. Behind the sign-in screen nothing can be reached.
28. **Mac.** Open and close History with the mouse, then press Tab: the focus goes on from the History button.
29. **Windows, text size 150 %, the narrowest pane.** Nothing scrolls sideways and Stop is fully visible.

## Decisions for the owner

1. **Turn on "rewrite my draft" in Outlook?** The pane can do it; the assistant is not told. Recommendation: yes, in a change of its own (lines A).
2. **The sign-in exchange of Outlook counts refused calls still.** Recommendation: give it the same three lines soon (B). Without them an office with many open panes behind one address can wait long after an outage.
3. **A sign-out that also ends the session on the server.** Recommendation: yes, soon (C).
4. **Undo with real buttons** ("Undo anyway", "Keep") in place of a second press. Recommendation: yes, later.
5. **If step 1 fails on some Outlook.** Recommendation: keep inserting, and say "at the top of your draft" on the card there.
6. **May a contact without a login be the requester from the add-in?** Recommendation: yes (D).
7. **Forms that the role does not allow: hide or explain?** Recommendation: hide them with one sentence in their place (D).
8. **Store the id of the call in `ai_tool_executions`.** Recommendation: yes, later; today the match is by time, which is exact.
9. **Leave as built.** Recommendation for each: a Stop does not count toward the organization's message limit; a change closed by Stop reads "failed"; a question that failed stays under "Try again" and does not go back into the text field; "New chat" and "Sign out" drop a typed text; "Access revoked" has the technician link; a follow-up ticket gets no AI summary.

## Lines for files of others, still open

The full text of each stands in the report named, on its `handoff/…` branch.

| | File | What | Report |
|---|---|---|---|
| A | `services/clientAiTools.ts`, `services/clientAiSessions.ts`, and with them `core/contract/client-tool-contract.json` | `replaceDraft`, and "plain text, not HTML or Markdown" for `draft_reply` | apply-and-undo |
| B | `routes/officeAddin/auth.ts` | `refundOnReject` and `Retry-After`, as now in `routes/clientAi/auth.ts` | sign-in-again, Round 2 |
| C | `routes/officeAddin/auth.ts` (and `clientAi/auth.ts`, then `signOut()`) | `POST …/logout` | sign-in-again |
| D | `routes/officeAddin/{schemas,tickets,auth}.ts`, `services/officeAddin/emailContext.ts`, `shared/src/types/officeAddin.ts` | Tickets of an organization picked by hand, a contact as requester, its organization's name, what the role allows | technician-pane |
| E | `apps/web`, the texts of the policy page | "Apply changes without asking" in the same words as the pane | chat-follows-and-keeps |
| F | `services/streamingSessionManager.ts` (`getOrCreate`, the chat is rotated because the model or provider changed) | It publishes an error that asks to send the message again, and then answers that same message. The pane shows the sentence over the answer. For these chats the error should not be published when the message goes on | this one, from the review |

Small and not urgent, in this area: `webBaseUrl` in `config.json` for links from the technician pane; `bootId` in the start of Outlook is no longer needed.

One private note for the orchestrator, carried over from a report: `packages/office-addin-core/src/chat/chatController.ts`

## Release note

**Office add-ins: stop an answer, see what you approve, and nothing typed is lost**

- **Stop** ends an answer while it is being written. The text so far stays, and a change that was still waiting for you can no longer be applied.
- The chat follows the answer and no longer stays blocked after a lost connection. A question that could not be sent stays with "Try again", and each question shows what was sent with it.
- When your session ends, the add-in signs you in again in the background. If that is not possible, the sign-in screen comes over the pane, and your chat and typed text are there afterwards. The foot of the pane shows who is signed in, with "Sign out".
- Excel: Undo brings formulas back as formulas, and asks first if you changed the cells meanwhile. The card says when a formula is overwritten.
- Word and PowerPoint: the card shows the full new text. Word also shows the text that is replaced, and in how many places.
- Outlook: while you write an email, the assistant's text goes in at the cursor, or at the top if Outlook no longer knows the cursor, and no longer replaces the whole email. Replies keep their paragraphs.
- A change that nobody answered for 5 minutes goes away with an explanation.
- Outlook for technicians: the result of each step stays on the screen, a half-written ticket or time entry waits while you look at another email, and the AI summary no longer replaces the customer's text.

## Pull request text

fix(office-addins): stop an answer, sign in over the open pane, and show what is approved

## Summary

Five changes to the Office add-ins (Excel, Word, PowerPoint, Outlook) and the server routes behind their chat, as one branch.

**Stop an answer.** "Stop answer" stands in the place of Send while an answer runs. `POST /client-ai/sessions/:id/stop` closes the change that waits for approval and ends the answer; the text so far and its cost are kept. The pane takes its open cards away before it asks the server, ignores what the answer still asks for, and shows a change that was being made already as made. `GET /client-ai/sessions/:id` returns `running` and a `toolStatus` for each action, so that a rejected or unknown outcome is never shown as done.

**Sign in again over the open pane.** A pane that stayed open for more than 12 hours was dead. The session is now renewed in the background. Only a refusal puts the sign-in screen over the pane, which keeps its chat and typed text. Without a network one line says that the connection is being restored. Nothing is sent by itself after a sign-in, and nothing of one person goes out with the sign-in of another. Every "no access" screen has "Check again" and "Use another account". The Microsoft window, which did not finish since MSAL 5, works again.

**The chat follows the answer and never stays blocked.** After a lost connection or sign-in the history decides whether the answer runs; if nobody knows, the wait has a limit. A question that was not sent stays with "Try again", and each question says what went with it. A card goes when its answer is over or after 5 minutes. A result that did not arrive is sent again; the change itself is made once.

**What you approve is what happens.** Excel's Undo puts back formulas, texts and empty cells, and asks when the cells were changed since. Cards show the formulas and the full texts that go. Outlook inserts into a draft in place of replacing it, and a reply keeps its paragraphs. Apply is refused when what the card shows has changed.

**Outlook for technicians.** The result of each step stays on the screen, half-written tickets and time entries are kept per email, the chosen contact becomes the requester, and errors are sentences.

Also: a refused call of the sign-in exchange no longer counts and says how long to wait (`Retry-After`). A stop that failed leaves its audit entry too. The documentation page and its search index are updated.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way. No migration, no new setting. Older panes work with the new server, and the new pane works with an older server (it then says that stopping is not available).

**Blast radius:** the Office add-ins and their chat routes

## Type of Change

- [x] Bug fix
- [x] New feature

## Testing

- [x] Existing tests pass: all tests and type checks of `packages/office-addin-core` and the four add-ins, the routes and services of the add-in chat, the contract tests, the integration tests of this area on a real Postgres, and `pnpm pre-pr`
- [x] Added new tests: Stop in all its cases, the points where the five parts meet, and the five defects that the review found
- [x] Manual testing: the four built panes in Chromium at 320×480 and 400×700 with Office and the server stubbed: a card, Stop by mouse and keyboard, a Stop that fails, History by keyboard, and the sign-in screen over a running answer

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms (not yet in real Office on Windows, Mac and the web)
- [x] No secrets, credentials, or personal data included


## Round 2

Same branch, head `8fb4235ff4`. `origin/main` at `c19a92ce93` is merged in, and nothing else; there was no conflict, and `docsIndex.json` was built again on top of it. No pull request is open. The release note and the pull request text at the end of this section replace the ones above.

| Point | State | In one line |
|---|---|---|
| 1. A change can be made twice after Stop | fixed now | The text does not survive the interrupt, so a note goes with the next question. Such a change reads "Result not known" later |
| 2. An answer twice after a reconnect | fixed now | After a reconnect during an answer the history is read once more at its end, also when it said "done" before |
| 3. A chat that is not active is asked again for good | fixed now | 400, 404 and 410 end the asking; "This chat has ended. Start a new chat to go on." A question sent there gets the same sentence on 410 |
| 4. A late Stop | fixed now | `turnId` in the answer to a question and in the history; a Stop that names another answer gets `not_running` and touches nothing |
| 5. Comments | done | `auth/session.ts` and `client.ts`, as asked |
| 6. Texts | done | Below |

**Point 1, what was found.** The real assistant process (the version in the lockfile) was run against a stand-in for the model on the same machine: a tool call was open, its result was given, then the interrupt was sent. With the result given at once and 20 ms later, the assistant got not our text but that of its own program: "The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file)". So the text is stored, and the next question carries a note: which tools were open, that the change may already be in the document whatever its result says, and to read the place first. The note is made from the stored rows (`stoppedChange.ts`), so it also works after a restart of the API. It is sent once, is not stored with the question, and is not made for a read. With an open card that was never applied the note says "may" too: the server cannot tell the two apart.

**Point 4, why the id.** Checking for an aborted request is fewer lines but does not close it: the cancellation can reach the API after the session was read. The id is the budget reservation that every answer has already, so nothing new is stored. When the pane does not know it (an older server), Stop works as before.

### Deviations

1. After a Stop that named another answer than the one that runs, the pane reads the history, learns the new id and says "The answer could not be stopped. Try again." A second press then stops that one.
2. A data rule that matches the words of the stored text would change them. Then that change reads "failed", and the next question carries no note.
3. An instruction is not a lock: the assistant can still propose the change again without reading. With "Apply changes without asking" no card stands in between then.
4. The documentation says in one sentence that an edit made at the moment of the stop can be in the document.

### Checks

Node 22.24.0 (pinned: 22.23.4). All of them ran after `origin/main` was merged.

| Check | Files run | Result |
|---|---|---|
| `packages/office-addin-core`, tests and type check | 34 of 34 | 600 passed |
| `apps/outlook-addin` | 30 of 30 | 316 passed |
| `apps/excel-addin` | 20 of 20 | 148 passed |
| `apps/word-addin` | 13 of 13 | 77 passed |
| `apps/powerpoint-addin` | 13 of 13 | 62 passed |
| `routes/clientAi` and `services/clientAi*`, with `streamingSessionManager*`, `rate-limit`, `corsPolicy` | 74 of 74 | 1093 passed |
| `apps/api/src/__tests__/*.test.ts` (the contract tests) | 65 of 66 | 1206 passed. The last one, `tzPinCanary`, has a configuration of its own; it passed there with `TZ=America/Denver`, as CI sets it (1 test) |
| Integration tests of this area on a real Postgres | 5 of 5 | 66 passed |
| RLS coverage, strict | 1 of 1 | 117 passed |
| `pnpm pre-pr`, with the type check of `apps/api` | 69 checks | 69 passed, 0 failed, 0 skipped |

Not run: the rest of the integration tests, `multiApi`, the full suite of `apps/api`, the walk through the panes in Chromium (no layout changed), and real Office.

### Seen red

18 tests, each for its own reason.

- Point 1: 3. The next question went out without a word about the change (2, one of them with a question in between that never reached the assistant); the change read "failed".
- Point 2: 1. The thread held "The whole answer" and then "answer".
- Point 3: 7. The stream was asked about 30 times in 40 ms in place of once (3); the pane stayed busy (3); a question got another sentence.
- Point 4: 7. The Stop for an earlier answer stopped the running one; a wrong id was not refused; the pane sent no id (2); the pane said nothing after a Stop for another answer; and two existing tests, because the request now carries its signal and id in one object.

Green from the start, as guards: no note for a read, for a change that failed by itself, for a new chat, or a second time; 409, 429 and 503 are asked again; a reconnect between two answers costs no second reading. The integration test for point 1 was written after the code.

### To try on a real computer, in addition

1. **Word, "Apply changes without asking" on.** Ask for a large change and press Stop while it is being written. Then send "go on". The assistant reads the place first, and the text is in the document once.
2. **Any program.** Open a chat from the History that has ended. The pane says so and Send is not blocked.

### Release note, as it is to be used

**Office add-ins: stop an answer, see what you approve, and your text stays when you sign in again**

- **Stop** ends an answer while it is being written. The text so far stays, and a change that was still waiting for you can no longer be applied. A change that was being made at that moment can be in your document; the assistant is told to check before it proposes it again.
- The chat follows the answer and no longer stays blocked after a lost connection. A question that could not be sent stays with "Try again", and each question shows what was sent with it. A chat that has ended says so.
- When your session ends, the add-in signs you in again in the background. If that is not possible, the sign-in screen comes over the pane, and your chat and typed text are there afterwards. The foot of the pane shows who is signed in, with "Sign out".
- Excel: Undo brings formulas back as formulas, and asks first if you changed the cells meanwhile. The card says when a formula is overwritten.
- Word and PowerPoint: the card shows the full new text. Word also shows the text that is replaced, and in how many places.
- Outlook: while you write an email, the assistant's text goes in at the cursor, or at the top if Outlook no longer knows the cursor, and no longer replaces the whole email. Replies keep their paragraphs.
- A change that nobody answered for 5 minutes goes away with an explanation.
- Outlook for technicians: the result of each step stays on the screen, a half-written ticket or time entry waits while you look at another email, and the AI summary no longer replaces the customer's text.

### Pull request text, as it is to be used

fix(office-addins): stop an answer, sign in over the open pane, and show what is approved

## Summary

Five changes to the Office add-ins (Excel, Word, PowerPoint, Outlook) and the server routes behind their chat, as one branch.

**Stop an answer.** "Stop answer" stands in the place of Send while an answer runs. `POST /client-ai/sessions/:id/stop` closes the change that waits for approval and ends the answer; the text so far and its cost are kept. The pane takes its open cards away before it asks the server, ignores what the answer still asks for, and shows a change that was being made already as made. The assistant is told with the next question that such a change may be in the document, so that it reads the place before it proposes it again. A Stop names its answer, so a late one does not end the next. `GET /client-ai/sessions/:id` returns `running`, a `turnId` for the answer that runs, and a `toolStatus` for each action, so that a rejected or unknown outcome is never shown as done.

**Sign in again over the open pane.** A pane that stayed open for more than 12 hours was dead. The session is now renewed in the background. Only a refusal puts the sign-in screen over the pane, which keeps its chat and typed text. Without a network one line says that the connection is being restored. No question is sent by itself after a sign-in, and nothing of one person goes out with the sign-in of another. Every "no access" screen has "Check again" and "Use another account". The Microsoft window, which did not finish since MSAL 5, should finish again; not yet tried in real Office.

**The chat follows the answer and never stays blocked.** After a lost connection or sign-in the history decides whether the answer runs; if nobody knows, the wait has a limit. A question that was not sent stays with "Try again", and each question says what went with it. A card goes when its answer is over or after 5 minutes. A result that did not arrive is sent again; the pane does not make the change again. A chat that has ended says so and is not asked for any more.

**Cards show what is approved.** Excel's Undo puts back formulas, texts and empty cells, and asks when the cells were changed since. Cards show the formulas and the full texts that go. Outlook inserts into a draft in place of replacing it, and a reply keeps its paragraphs. Apply is refused when the target on the card has changed, as far as Office reports it.

**Outlook for technicians.** The result of each step stays on the screen, half-written tickets and time entries are kept per email, the chosen contact becomes the requester, and errors are sentences.

Also: A sign-in exchange over the rate limit now says how long to wait (`Retry-After`). A stop that failed leaves its audit entry too. The documentation page and its search index are updated.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way. No migration, no new setting. Older panes work with the new server, and the new pane works with an older server (it then says that stopping is not available).

**Blast radius:** the Office add-ins and their chat routes

## Type of Change

- [x] Bug fix
- [x] New feature

## Testing

- [x] Existing tests pass: all tests and type checks of `packages/office-addin-core` and the four add-ins, the routes and services of the add-in chat, the contract tests, the integration tests of this area on a real Postgres, and `pnpm pre-pr`
- [x] Added new tests: Stop in all its cases, the points where the five parts meet, and the defects that the reviews found
- [x] Manual testing: the four built panes in Chromium at 320×480 and 400×700 with Office and the server stubbed: a card, Stop by mouse and keyboard, a Stop that fails, History by keyboard, and the sign-in screen over a running answer

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms (not yet in real Office on Windows, Mac and the web)
- [x] No secrets, credentials, or personal data included

## Round 3

Same branch, head `4598d5b593`. No other branch was merged and no pull request is open. The pull request text with its release note at the end of this section replaces the ones above.

| Point | State | In one line |
|---|---|---|
| 1. Stop does not name its answer after an ordinary question | fixed now | `sendMessage` returns `turnId` when it is a text. The new `chatController.client.test.ts` runs the chat on the real client, with only `fetch` replaced |
| 2. A change that is done when Stop arrives | fixed now | A completed write in the last answer is named too, unless words of the assistant follow it |
| 3. The id of the answer with two windows | fixed now | `history.turnId` is taken before the early return |
| 4. The rest behind the whole answer when the second reading fails | fixed now | A rest that the answer in the thread already ends with is dropped |
| 5. "Session not found" | fixed now | A question to a deleted chat says "This chat has ended. Start a new chat to go on." |
| 6. Pull request text | done | Below |

### Deviations

1. **Point 2, which row counts.** Only a row of the assistant with words ends the note. A row without words is a request for another action, and the assistant can have made it at the same time as the change, before it knew the result.
2. **Point 2, the words of the note.** It now begins "Your last answer was stopped or broke off while a change was under way". An answer can also end without Stop right after a change (a time limit, a restart), and a sentence about Stop would be untrue then.
3. **Point 3, one limit.** The id is not taken when Breeze took a new question of this pane while the history was read: that history is older, and Stop would name the former answer again. A test holds this.

### Checks

Node 22.24.0 (pinned: 22.23.4).

| Check | Files run | Result |
|---|---|---|
| `packages/office-addin-core`, tests and type check | 35 of 35 | 607 passed |
| `apps/outlook-addin` | 30 of 30 | 316 passed |
| `apps/excel-addin` | 20 of 20 | 148 passed |
| `apps/word-addin` | 13 of 13 | 77 passed |
| `apps/powerpoint-addin` | 13 of 13 | 62 passed |
| `routes/clientAi` and `services/clientAi*`, with `streamingSessionManager*`, `rate-limit`, `corsPolicy` | 74 of 74 | 1096 passed |
| `apps/api/src/__tests__/*.test.ts` (the contract tests) | 66 of 66 | 1207 passed (`tzPinCanary` with its own configuration and `TZ=America/Denver`, as in CI) |
| Integration tests of this area on a real Postgres | 5 of 5 | 67 passed |
| RLS coverage, strict | 1 of 1 | 117 passed |
| `pnpm pre-pr`, with the type check of `apps/api` | 69 checks | 69 passed, 0 failed, 0 skipped |

Not run: the rest of the integration tests, `multiApi`, the full suite of `apps/api`, the walk in Chromium, and real Office.

### Seen red

5 tests, one for each of points 1 to 5:

- 1: the stop request was `{}` in place of `{"turnId":"turn-1"}`.
- 2: the next question went out without the note.
- 3: Stop named `turn-1` while `turn-2` ran.
- 4: the thread held "The whole answer" and then "answer".
- 5: the sentence was "Session not found".

Green from the start, as guards: no note once the assistant has spoken after the change, and none for a read; an older history does not rename a newer answer; without a name from the server Stop sends none. The integration test for point 2 was written after the code.

### Pull request text, in full

fix(office-addins): stop an answer, sign in over the open pane, and show what is approved

## Summary

Five changes to the Office add-ins (Excel, Word, PowerPoint, Outlook) and the server routes behind their chat, as one branch.

**Stop an answer.** "Stop answer" stands in the place of Send while an answer runs. `POST /client-ai/sessions/:id/stop` closes the change that waits for approval and ends the answer; the text so far and its cost are kept. The pane takes its open cards away before it asks the server, ignores what the answer still asks for, and shows a change that was being made already as made. The assistant is told with the next question that such a change may be in the document, and to read the place before it proposes it again. A Stop names its answer, so a late one does not end the next. `GET /client-ai/sessions/:id` returns `running`, a `turnId` for the answer that runs, and a `toolStatus` for each action, so that a rejected or unknown outcome is never shown as done.

**Sign in again over the open pane.** A pane that stayed open for more than 12 hours was dead. The session is now renewed in the background. Only a refusal puts the sign-in screen over the pane, which keeps its chat and typed text. Without a network one line says that the connection is being restored. No question is sent by itself after a sign-in, and nothing of one person goes out with the sign-in of another. Every "no access" screen has "Check again" and "Use another account". The Microsoft window reports back to the pane again: MSAL 5 waited for a page that the add-ins do not have.

**The chat follows the answer and never stays blocked.** After a lost connection or sign-in the history decides whether the answer runs; if nobody knows, the wait has a limit. A question that was not sent stays with "Try again", and each question says what went with it. A card goes when its answer is over or after 5 minutes. A result that did not arrive is sent again; the pane does not make the change again. A chat that has ended says so and is not asked for any more.

**Cards show what is approved.** Excel's Undo puts back formulas, texts and empty cells, and asks when the cells were changed since. Cards show the formulas and the full texts that go. Outlook inserts into a draft in place of replacing it, and a reply keeps its paragraphs. Apply is refused when Office reports that the target on the card has changed.

**Outlook for technicians.** The result of each step stays on the screen, half-written tickets and time entries are kept per email, a chosen contact with a portal login becomes the requester, and errors are sentences.

`POST /client-ai/auth/exchange` says over its limit how long to wait (`Retry-After`), and refused calls do not count. A stop that failed leaves its audit entry too. The documentation page and its search index are updated.

## Release note

**Office add-ins:** You can stop an answer. The chat recovers after a lost connection, and your text stays when you sign in again. Cards show what will change. Excel's Undo brings formulas back. Outlook inserts text into your draft in place of replacing it. Outlook for technicians keeps half-written tickets and time entries while you look at another email.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way. No migration, no new setting. Older panes work with the new server, and the new pane works with an older server (it then says that stopping is not available).

**Blast radius:** the Office add-ins and their chat routes

## Type of Change

- [x] Bug fix
- [x] New feature

## Testing

- [x] Existing tests pass: all tests and type checks of `packages/office-addin-core` and the four add-ins, the routes and services of the add-in chat, the contract tests, the integration tests of this area on a real Postgres, and `pnpm pre-pr`
- [x] Added new tests: Stop, the points where the five parts meet, and the defects that the reviews found
- [x] Manual testing: the four built panes in Chromium at 320×480 and 400×700 with Office and the server stubbed: a card, Stop by mouse and keyboard, a Stop that fails, History by keyboard, and the sign-in screen over a running answer

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included

## Round 4

Same branch, head `60040e23bf`. `origin/main` (`812625d0a4`) is merged into it. No pull request is open. The pull request text with its release note at the end of this section is the final one and replaces the ones above.

| Point | State | In one line |
|---|---|---|
| 1. A question that was not sent loses "Not sent" and "Try again" | fixed now | The rest of an answer goes to the last question that was sent, and stands directly under it, above the one marked "Not sent" |
| 2. The same in `isShown` | fixed now | Questions marked "Not sent" are skipped there too |
| 3. A chat that has ended | fixed now | The state knows `ended`. "Try again" is then not offered, and "New chat" keeps the typed text |
| 4. Merge of `origin/main` | done | The only conflict was `docsIndex.json`; it was built again with the script. Type check with the new compiler: no errors |
| 5. Sentences of the pull request text | done | Below |

### Deviations

1. **Point 3, the refused question too.** The typed question is no longer in the field once it was sent: it stands in the chat, marked "Not sent". So "New chat" puts what the ended chat refused into the field as well, before newer typed text. In a chat that has not ended, "New chat" keeps only the field.
2. **Point 3, another person.** The pane uses the same function when another person signs in. There the field is still emptied. A test holds this.
3. **Found beside point 1:** a question whose answer never came got no "No answer came" when one marked "Not sent" stood below it (`markUnanswered` in `threadHistory.ts`). Fixed with its own test.
4. **Point 5:** one sentence about "New chat" is added to the pull request text, because point 3 changes what it does.

### Checks

After the merge. Node 22.24.0 (pinned: 22.23.4).

| Check | Files run | Result |
|---|---|---|
| `packages/office-addin-core`, tests and type check | 35 of 35 | 614 passed |
| `apps/outlook-addin`, tests and type check | 30 of 30 | 316 passed |
| `apps/excel-addin`, tests and type check | 20 of 20 | 148 passed |
| `apps/word-addin`, tests and type check | 13 of 13 | 77 passed |
| `apps/powerpoint-addin`, tests and type check | 13 of 13 | 62 passed |
| `routes/clientAi` and `services/clientAi*`, with `streamingSessionManager*`, `rate-limit`, `corsPolicy`, `selfManagedDbContextRoutes` | 75 of 75 | 1668 passed |
| `pnpm --filter @breeze/api typecheck` | the whole API with its tests | no errors |
| `apps/api/src/__tests__/*.test.ts` (the contract tests) | 66 of 66 | 1207 passed (`tzPinCanary` with its own configuration and `TZ=America/Denver`, as in CI) |
| Integration tests of this area on a real Postgres | 5 of 5 | 67 passed |
| RLS coverage, strict | 1 of 1 | 117 passed |
| `pnpm pre-pr` | 69 checks | 69 passed, 0 failed, 0 skipped |

Not run: the rest of the integration tests, `multiApi`, the full suite of `apps/api`, the walk in Chromium, and real Office.

### Seen red

7 tests:

- Point 1: question A had lost `delivery: 'failed'`.
- Point 2: the thread held "answer" once more behind "The whole answer" and A.
- Point 3, four tests: no `ended` after a refused question, nor after the event stream or the history said so; "New chat" gave an empty field; "Try again" was shown in an ended chat.
- Deviation 3: B had no mark. Its first form was wrong in the test itself (it sent words of an answer); the corrected test was seen red with the fix taken out.

Not seen red: the guard that the field is empty after another person signed in. It was written together with the fix.

### Pull request text, in full

fix(office-addins): stop an answer, sign in over the open pane, and show what is approved

## Summary

Five changes to the Office add-ins (Excel, Word, PowerPoint, Outlook) and the server routes behind their chat, as one branch.

**Stop an answer.** "Stop answer" stands in the place of Send while an answer runs. `POST /client-ai/sessions/:id/stop` closes the change that waits for approval and ends the answer; the text so far and its cost are kept. The pane takes its open cards away before it asks the server, ignores what the answer still asks for, and shows a change that was being made already as made. The assistant is told with the next question that such a change may be in the document, and to read the place before it proposes it again. A Stop names its answer, so a late one does not end the next. `GET /client-ai/sessions/:id` returns `running`, a `turnId` for the answer that runs, and a `toolStatus` for each action, so that a rejected or unknown outcome is never shown as done.

**Sign in again over the open pane.** A pane that stayed open for more than 12 hours was dead. The session is now renewed in the background. Only a refusal puts the sign-in screen over the pane, which keeps its chat and typed text. Without a network one line says that the connection is being restored. After the sign-in screen no question is sent by itself, and nothing of one person goes out with the sign-in of another. Every "no access" screen has "Check again" and "Use another account". The Microsoft window reports back to the pane again: MSAL 5 waited for a page that the add-ins do not have.

**The chat follows the answer and never stays blocked.** After a lost connection or sign-in the history decides whether the answer runs; if nobody knows, the wait has a limit. A question that was not sent stays with "Try again", and each question says what went with it. A card goes when its answer is over or after 5 minutes. A result that did not arrive is sent again; the pane does not make the change again. A chat that has ended says so, and the pane stops reconnecting to it. "New chat" keeps the typed text and takes along a question that the ended chat refused.

**Cards show what is approved.** Excel's Undo puts back formulas, texts and empty cells, and asks when the cells were changed since. Cards show the formulas and the full texts that go. Outlook inserts into a draft in place of replacing it, and a reply keeps its paragraphs. Apply is refused when Office reports that the target on the card has changed.

**Outlook for technicians.** The result of each step stays on the screen, half-written tickets and time entries are kept per email, a chosen contact with a portal login becomes the requester, and errors are sentences.

`POST /client-ai/auth/exchange` says over its limit how long to wait (`Retry-After`), and refused calls do not count. A stop that failed leaves its audit entry too. Two documentation pages and the search index are updated.

## Release note

**Office add-ins:** You can stop an answer. The chat recovers after a lost connection, and your text stays when you sign in again. Cards show what will change. Excel's Undo brings formulas back. Outlook inserts text into your draft in place of replacing it. Outlook for technicians keeps half-written tickets and time entries while you look at another email.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way. No migration, no new setting. Older panes work with the new server, and the new pane works with an older server (it then says that stopping is not available).

**Blast radius:** the Office add-ins and their chat routes

## Type of Change

- [x] Bug fix
- [x] New feature

## Testing

- [x] Existing tests pass: all tests and type checks of `packages/office-addin-core` and the four add-ins, the routes and services of the add-in chat, the contract tests, the integration tests of this area on a real Postgres, and `pnpm pre-pr`
- [x] Added new tests: Stop, the points where the five parts meet, and the defects that the reviews found
- [x] Manual testing: Before the last fixes, which changed no layout: the four built panes in Chromium at 320×480 and 400×700 with Office and the server stubbed: a card, Stop by mouse and keyboard, a Stop that fails, History by keyboard, and the sign-in screen over a running answer

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
