# A look before version 1.0: the add-ins for Outlook, Word, Excel and PowerPoint
## State
Finished

Base: `9464363f738` (`fix/shared-parts-joined-25`). No product file was changed and the scratch tests are deleted. Nothing ran inside real Office: the add-ins were read in full, tested against the Office mocks of the repository, and the panes of Outlook were opened in Chromium at 320 by 640 with made-up answers from the server.

**In short.** The four chats are built from one shared package and are alike; what sets them apart is the adapter of each app. Three things can cost a person their own work today: Undo in Excel (1), Apply in an email being written (2), and a click on another email in the technician pane (16). The session that runs out after 12 hours (4) will meet everybody. The technician pane does its work, but hardly ever says so (7).

## What I looked at

### Chat of the office worker (Word, Excel, PowerPoint, Outlook)

| Screen | Good | Not good |
|---|---|---|
| Starting ("Connecting to Breeze…") | Signs in by itself when Office allows it; an error cannot leave a blank pane | No way out when it takes long |
| Sign in | One button, one sentence | 21, 25 |
| Not set up, switched off, no access, inactive, revoked | Each has its own title and sentence and says whom to ask | 21 |
| Empty chat: suggestions, templates | Suggestions fit each app; a template goes into the field and is not sent | 15 (a suggestion is sent at once and empties the field). Templates that cannot be read are silently left out |
| Running chat | Answers appear word by word; redactions are marked; a data rule has its own colour | 12, 13, 14, 15, 18, 23 |
| What is sent (chip) | The chip follows the selection; "(none)" in three apps | 17 |
| Approval card | Names its target; refused when the selection, slide, sheet or email changed; Excel shows old and new cells; a switch to "ask" by the IT provider works at once | 1, 2, 6, 9, 25 |
| Result in the document | Excel goes to the sheet the card names, PowerPoint to its slide | 2, 3 |
| Changes and Undo | Only offers Undo where it kept the old values; says why an Undo was refused | 1. In Word, PowerPoint and Outlook every change is "Not revertible", with no word on what to do instead (decision 5) |
| History | Per app, with the file's name; loading, empty and failed are told apart | "Try again" without a button; 12 (opens at the oldest line), 23 |
| Flag for review | Two states, clear words | 14 |
| End of the session | The server ends it after 12 hours | 4 |
| Dark Office, other language, 320 points | Nothing overflows in the chat at 320 | 24 |

### Technician pane (Outlook)

| Screen | Good | Not good |
|---|---|---|
| Technician sign-in | Labels, clear sentences for most errors | 21 |
| Writing an email, no email, shared mailbox | Each says why there is nothing | A technician cannot use the assistant at all there |
| Organization and contact | Never guesses; says when replies will not attach | 10, 11 |
| Tickets | The ticket of this thread is on top | 11, 20 |
| Link the email | Public or internal; explains a closed ticket and a second link | 5, 7, 20 |
| New ticket | Filled at once, the AI draft never overwrites typed text, an email makes only one ticket | 7, 8, 10, 16 |
| Time | Warns before it stops another timer; offers "non-billable" when approval is missing | 7, 16, 19, 23, 24 |
| Could not be read, offline | The email before never stays on screen; a late answer is dropped | 19 |

### Web and documentation

| Page | Good | Not good |
|---|---|---|
| /ai-for-office, Organizations | Shared list, search, five states, clear status | 22 (window "Set up") |
| /ai-for-office, Policy | Says what is wrong beside the field; asks before edits are lost | 25 (words) |
| /ai-for-office, Sessions | Shared list; a conversation has its own link; questions before flagging | A conversation that fails to load has no "Try again" (`SessionsTab.tsx`, `ai-office-session-detail-error`); no column says which app it was |
| /ai-for-office, Usage | Says that months are in UTC; "Retry"; export | Nothing new |
| /ai-for-office, Templates | Shared list, asks before typed text is lost | Nothing new |
| /settings/office-addin-bindings | Shared states, links to people, clear question | Nothing beyond the earlier reports |
| Documentation "AI for Office" | Honest about limits, good part on approval | 22; promises that are not kept in 4 and 20 |
| Documentation, sign-in page (add-in part) | | 4 |

## The two walks, step by step

**A technician turns an email into a ticket.**
1. Opens the pane: "Sign in with Microsoft", below it in small grey letters "Technician sign-in" (21). Presses it, signs in with Microsoft, then with Breeze email, password and code.
2. Opens an email. "Loading…", then organization, tickets, buttons, time. Without a connection: one red line, no button (19).
3. The address belongs to two contacts: presses a name, nothing moves (10). Unknown sender: looks the organization up by name and reads "No tickets yet" (11).
4. "Create ticket from this email": the form holds the first 2,000 characters; a moment later the AI summary stands there instead (8). Looks at an older email: the form is gone (16).
5. "Create ticket": the form disappears, a button offers to link the email (7). Without the permission: "(forbidden)" (18).
6. Writes 30 minutes and presses "Log time": the fields go empty (7).
7. Next morning: "Failed to load context." (4).

**An office worker uses the assistant in a document.**
1. Opens the pane; it signs in by itself, or shows one button "for this workbook" (25). Switched off or no access: a sentence, no button (21).
2. Selects a page in Word, asks for a shorter version and presses Send. Nothing moves until the first words come (12).
3. The answer runs on below the edge, and so does the card that waits for them (12). There is no Stop.
4. The card shows 60 characters of the new text and nothing of the old (6). They press Apply.
5. "Changes" says "Not revertible". In Excel there is an Undo, but it does not bring formulas back (1).
6. The network drops for a moment: the answer arrives, Send stays grey (13). "New chat" is the only way.
7. Next morning the question disappears: "Not signed in. Reload the task pane." (4).

**Are the four the same?** The same: sign-in, chat, history, changes, the words of the buttons, the moment when they ask. Different without need: only Outlook shows the whole text before Apply, only Excel shows old and new, only Excel has Undo, only Outlook has no "(none)", and "workbook" stands in all of them.

## Findings

A second reader tried to refute each finding from the code. None fell; details in ten were corrected, and what did not hold was taken out.

Short names in the paths: `core/` = `packages/office-addin-core/src/`, `outlook/`, `word/`, `powerpoint/`, `excel/` = `apps/<name>-addin/src/`, `tech/` = `apps/outlook-addin/src/tech/`, `web/` = `apps/web/src/`, `api/` = `apps/api/src/`. "Test" means a scratch test that I ran and then deleted. "Browser" means the pane in Chromium, 320 by 640, with made-up answers from the server.

### 1. Excel: "Undo" puts back numbers where formulas were
- **Where:** Excel, panel "Changes", button Undo; approval card for writing cells.
- **What happens:** The assistant overwrites cells that held formulas, the person presses Undo and the pane says "Reverted". The cells now hold the old results as fixed numbers; the formulas are gone, and nothing says so. The card before had not said that a formula would be overwritten either. The person expects the sheet as it was.
- **Proof:** Test with the Excel mock: D1 holds `=SUM(A1:C1)` with result 42; write 1, Undo: D1 is the number 42, no formula; the card's data does not contain the formula. Code: only values are read (`excel/approval/buildPreview.ts:81`), and Undo writes them back (`core/approval/approvalStore.ts:359-380`, `excel/tools/writeRange.ts:33`).
- **Fix:** read `formulas` instead of `values` for the "before" grid: a constant reads the same there, and a formula text written to a cell becomes a formula again. Example: `excel/tools/readCellDetails.ts:27` already reads them. The Excel mock must learn that a text beginning with `=` is a formula and that a constant keeps its type. (Undo exists only for writes of up to 200 cells.)
- **Files:** `excel/approval/buildPreview.ts`, `excel/__tests__/officeMock.ts`, tests. **Size** S. Client only.

### 2. Outlook: "Apply" replaces the whole email that the person is writing
- **Where:** Outlook, assistant, while a new email or reply is being written.
- **What happens:** The person has typed half an email and asks for help with the ending. The card says "Reply to the draft being written" and shows the new text. After Apply everything they had written is replaced, not added to. The card does not say "replaces", does not show the old text, and "Changes" says "Not revertible".
- **Proof:** Test: compose mode, draft "my own two paragraphs"; the card has no "before"; after Apply the body is only the new text. Code: `outlook/tools/draftReply.ts:38-49` (`body.setAsync`), `outlook/approval/buildPreview.ts:24`, `:51-67`.
- **Fix:** The shared card can already show "Before" and "After" (`core/components/WritePreviewCard.tsx`, kind `text`): fill `before` with the draft and say "Replaces your draft", or insert at the cursor. See decision 1.
- **Files:** `outlook/approval/buildPreview.ts`, `outlook/tools/draftReply.ts`, `outlook/tools/mailbox.ts` (inserting at the cursor), tests. **Size** S. Client only.

### 3. Outlook: the reply loses its paragraphs
- **Where:** Outlook, assistant, "Draft a reply", Apply.
- **What happens:** The card shows a reply with a greeting, paragraphs and a signature. In the reply window that opens, all of it stands in one run-on block. The person expects what they approved, and has to put the line breaks in again.
- **Proof:** Test: a text with five line breaks reaches `displayReplyForm` unchanged as `htmlBody`; read as HTML it has no paragraph and no line break. Code: `outlook/tools/draftReply.ts:41`, `:54`, `:58`. The assistant is never told to write HTML (`api/services/clientAiTools.ts:442-455` says "The reply body text"; the Outlook prompt in `api/services/clientAiSessions.ts:106` does not mention it). If it writes HTML anyway, the card shows the tags.
- **Fix:** treat the text as text: escape it and turn line breaks into paragraphs before it goes to Outlook. `core/lib/markdown.ts` already makes safe HTML from text.
- **Files:** `outlook/tools/draftReply.ts`, its test. **Size** S. Client only.

### 4. After 12 hours the pane is dead and eats the question
- **Where:** all four add-ins, a pane that stayed open since the day before.
- **What happens:** In the chat the person types a question and presses Send. The text disappears and the pane says "Not signed in. Reload the task pane." There is no button for it, and Office has no clear "reload" for a pane. For a technician the pane shows only "Failed to load context." with nothing below. The documentation says sessions "re-authenticate silently. People using the add-in don't need to do anything."
- **Proof:** Browser with an expired session: no request leaves the pane at all, that message appears, the text field is empty, there is no sign-in button; the technician pane holds only the banner. Code: an expired session counts as none (`core/auth/session.ts:151-165`), so `core/api/client.ts:40-42` fails before the request, and the silent new sign-in in `:49-52` waits for a 401 from the server that never comes. 12 hours: `api/services/clientAiExchange.ts:616`. Promise: `apps/docs/.../portal-microsoft-sign-in.mdx:96`.
- **Fix:** sign in silently also when the stored session has run out; when that fails, show the existing `SignInScreen` over the pane and keep the typed text and the chat. People who signed in through the popup always need that screen. A technician must stay a technician: `reExchange` (`core/auth/session.ts:353-361`) forgets this after one failed try.
- **Files:** `core/api/client.ts`, `core/auth/session.ts`, `core/components/App.tsx`, tests. **Size** M. Client only.

### 5. Outlook technician: a follow-up for the wrong ticket
- **Where:** technician pane, "Link email to ticket".
- **What happens:** The technician tries to link to ticket 1 and reads "This ticket is closed — link it as a new follow-up instead." They pick ticket 2 in the list. The message and its button stay, now under "Link email to ticket T-2". Pressing "Create linked follow-up" creates a follow-up of ticket 1.
- **Proof:** Test: does exactly this; the request carries the first ticket in `followUpOf`. Code: the conflict is kept in the form (`tech/LinkEmailAction.tsx:103`) and the form is not renewed for another ticket (`tech/TechPane.tsx:344`, no `key`; the create form below has one).
- **Fix:** `key={selectedTicket.id}`, as `CreateTicketForm` has in the same file.
- **Files:** `tech/TechPane.tsx`, test. **Size** S. Client only.

### 6. The person approves changes that they cannot see
- **Where:** approval cards in Word and PowerPoint; in Excel those for formatting, clearing, sorting, and writing more than 200 cells.
- **What happens:** In Word the assistant wants to replace a selected page. The card shows the first 60 characters of the new text and not a word of what goes away. "Replace all" does not say how many places. Formatting cards say which properties change ("fontColor, fontSize") but not to what; sorting says "by 2 columns" without which. The person can only press Apply and look afterwards.
- **Proof:** Code: `word/approval/buildPreview.ts:22-28` (60 characters, no "before"), `:32-44`, `:46-54`; `powerpoint/approval/buildPreview.ts:94`, `:111-131`; `excel/approval/buildPreview.ts:179-195` (format), `:250-263` (clear: no content), `:265-277` (sort). The server asks the assistant to rely on this card ("shown to the user as a preview card", `api/services/clientAiSessions.ts:71`).
- **Fix:** the kind `text` of `WritePreviewCard` (before and after, full text, scrolls), which only Outlook uses. Count the hits of "replace all"; write values, not names of fields; write the letters of the sort columns.
- **Files:** `word/approval/buildPreview.ts`, `powerpoint/approval/buildPreview.ts`, `excel/approval/buildPreview.ts`, tests. **Size** M. Client only.

### 7. Outlook technician: nothing says that it worked
- **Where:** technician pane: create a ticket, link an email, create a follow-up, log time.
- **What happens:** The technician presses "Create ticket". The form disappears and the pane offers "Link email to ticket T-9", as if the email were not linked yet; the new ticket is not in the list. After linking, the form just vanishes and the ticket is no longer selected, so no timer can be started for it. After "Log time" the fields go empty and nothing else happens, unless the entry waits for an approval. People press again, or go and look in Breeze. "Billable" is also shown as off while, when it was not touched, the server decides, so a billable entry can be stored without a word.
- **Proof:** Tests: after creating there is no "Ticket created", the link offer for the same email is there, and the list lacks the ticket; after linking there is no "Email linked" and "Start on this ticket" is disabled; after logging time the text of the pane is exactly the text from before, and the request carries no billable value although the box was off. Code: the success texts exist (`tech/CreateTicketForm.tsx:174-177`, `tech/LinkEmailAction.tsx:122`, `:163`), but the pane removes the form in the same step (`tech/TechPane.tsx:349-353`, `:367-374`); `tech/TimeWidget.tsx:273-283`; `api/services/timeEntryService.ts:447`.
- **Fix:** keep the result in the pane, not in the form: "Ticket T-9 created", with a link to it in Breeze (rule 9). Mark the ticket as linked to this email, keep it selected, read the list again. Say what was logged, with "billable" or not from the server's answer. The page for this behaviour: any web form with `runAction`.
- **Files:** `tech/TechPane.tsx`, `tech/CreateTicketForm.tsx`, `tech/LinkEmailAction.tsx`, `tech/TimeWidget.tsx`, tests. **Size** M. Only the client; the link to Breeze needs the web address in the pane's configuration (see 20).

### 8. Outlook technician: the customer's words do not reach the ticket
- **Where:** "Create ticket from this email".
- **What happens:** Of a long email only the first 2,000 characters come into the description, without a note. Where AI is on, a moment later the AI draft replaces the text by a summary of a few sentences. The technician who presses "Create ticket" stores only that; colleagues in Breeze never see what the customer wrote, such as the serial number at the end.
- **Proof:** Test: an email of 3,000 characters gives a description of 2,000 and no note; when the draft arrives the field holds only the draft. Code: `tech/CreateTicketForm.tsx:51-53`, `:117-122`; the server stores the description and nothing else of the body (`api/routes/officeAddin/tickets.ts:692`, `:707-713`) and would take 100,000 characters (`schemas.ts:56`).
- **Fix:** put the summary on top and the full email below it, or offer the summary with a button "Use AI summary". See decision 2.
- **Files:** `tech/CreateTicketForm.tsx`, test; for a follow-up also `tech/LinkEmailAction.tsx:87-89`. **Size** S. Client only.

### 9. "Apply" still changes the document after the chat says "timed out"
- **Where:** all four, approval card; also every failed report back to Breeze.
- **What happens:** The person comes back from lunch. The chat says the change "timed out" and the assistant has gone on without it, but the card is still there. Apply changes the document; the assistant does not know. The opposite also happens: the change was made, only the message to Breeze failed, and the pane says "Couldn't send your change to Breeze. Check your connection and try again." There is nothing to try again, and who asks once more gets the text twice.
- **Proof:** Tests: after `tool_completed` with "timeout" the card is still waiting, Apply runs the change, and the server's refusal is not shown; with a lost connection the change ran once, the card is gone, the banner says "try again", and Send stays off until the server gives up after five minutes. Code: `core/chat/chatController.ts:445-462` does not remove the card; `:501-522`. Waiting time 5 minutes: `api/services/clientAiToolBridge.ts:29`.
- **Fix:** take the card away when the server closes its request ("This change was not applied in time"). Word the second message by what is true: "The change is in your document. Breeze was not told." and send the result again by itself.
- **Files:** `core/chat/chatController.ts`, `core/approval/approvalStore.ts`, tests. **Size** M. Client only.

### 10. Outlook technician: "Which contact is this?" does nothing
- **Where:** technician pane, an address that several contacts share; "Requester" in the new ticket.
- **What happens:** The pane asks "Which contact is this?" The technician presses a name. Nothing changes, not even a mark. In the new ticket the requester is "No portal record (address)" although the pane just listed this person, and a contact without a login is not offered at all. Unless the technician notices, the ticket carries the address but is not tied to the person.
- **Proof:** Test: after the press the page is the same except for a hidden element; the ticket is sent with the requester "raw"; the second contact is not among the choices. Code: `tech/TechPane.tsx:289`, `:392-396`; `tech/CreateTicketForm.tsx:67` (portal users only), `:84`.
- **Fix:** mark the choice and hand it to the form as the chosen requester; when exactly one contact matches, choose it and say so. Offer known contacts too: today the nearest way for them is "Create a new contact".
- **Files:** `tech/TechPane.tsx`, `tech/ContextCard.tsx`, `tech/CreateTicketForm.tsx`, tests. **Size** M. Client; for contacts without a login the API must also take a contact as requester (`api/routes/officeAddin/schemas.ts:59-63` has no such choice; the ticket service behind it has).

### 11. Outlook technician: an organization chosen by hand shows "No tickets yet"
- **Where:** technician pane, an email from an unknown sender, or from an address that fits several organizations.
- **What happens:** The technician finds the organization by name. Below it the pane says "No tickets yet for this contact", which was never looked up: the organization may have ten open tickets. So the email cannot be linked to one, and a second ticket is made. A wrong pick cannot be changed, and neither can a wrong automatic match. A search without a hit says nothing.
- **Proof:** Test: after the choice that sentence is shown, no further request was made, and the search field is gone. Code: `tech/TechPane.tsx:267`, `:291-299`, `:288`; `tech/ContextCard.tsx:127-142`, `:78`; `tech/TicketList.tsx:55`. 
- **Fix:** read the tickets and the summary of the chosen organization; a button "Change" beside the name; "No organization found". Shared behaviour: the five states (rule 15).
- **Files:** `tech/TechPane.tsx`, `tech/ContextCard.tsx`, `tech/TicketList.tsx`, `tech/api.ts`; `api/routes/officeAddin/` (context for a given organization). **Size** M. Also the API.

### 12. A long answer: not followed, no sign of life, no way to stop
- **Where:** chat in all four.
- **What happens:** After Send the pane is still: no "thinking", only a grey Send button, until the first words come. A long answer then runs on below the edge, and so do the approval card and every error. The person thinks that nothing happens while the assistant waits for their Apply. There is no Stop: the person can only leave the chat, and the answer runs on in Breeze.
- **Proof:** Browser: with an answer of 400 short sentences the view stays at the top (0 of 3,594 points) and the card starts at 3,380 in a pane that ends at 512; a resumed chat opens at its oldest line (0 of 4,528); after Send the page shows only the question. Code: no scrolling anywhere in `core/`; `core/components/ChatThread.tsx:53-106` draws nothing for `busy`; no stop in `Composer.tsx`, and no route for it in `api/routes/clientAi/sessions.ts`.
- **Fix:** follow the end unless the person scrolled up, with a button "Go to the newest"; "Working…" until the first words; move to the card when one appears; errors above the text field; a Stop button. The chat of the web console is the example: following in `AiChatMessages.tsx:276-320`, stopping in `aiStore.ts:1862-1875` with the route in `api/routes/ai.ts:1404-1439`.
- **Files:** `core/components/ChatThread.tsx`, `core/components/Composer.tsx`, `core/components/ChatPane.tsx`, `core/chat/chatController.ts`, `core/api/client.ts` (one call); `api/routes/clientAi/sessions.ts`. **Size** M. Stop also needs the API, the rest only the client.

### 13. After a short loss of connection Send stays off for good
- **Where:** chat in all four, when the answer ends while the connection is gone.
- **What happens:** The laptop changes the network while an answer is being written. The pane comes back and shows the finished answer, but Send stays grey. Nothing says why. The only ways out are "New chat", or opening the same chat again from "History", which nobody would guess.
- **Proof:** Test: reconnect with a finished answer in the history: the answer is in the thread, `busy` is still on, a second question is not sent. Code: `core/chat/chatController.ts:529-557` renews the thread and not `busy`; the server does not repeat missed events (`api/services/sessionEventBus.ts:86-118`), so the "finished" event never comes.
- **Fix:** let the history answer say whether a turn is running and take `busy` from it.
- **Files:** `core/chat/chatController.ts`, `core/api/types.ts`; `api/routes/clientAi/sessions.ts` (one field). **Size** S. Also the API.

### 14. "New chat" keeps parts of the old one
- **Where:** chat in all four.
- **What happens:** The person presses "New chat" while the first question is still being sent. The answer to the old question then appears in the empty chat, and the next question goes into the old conversation. A chat that was flagged leaves "Flagged for review" on the new one, which then cannot be flagged. When the server reports "Stream failed" in the middle of an answer, the half sentence stays and the next answer is glued to it (after other errors the server also sends "finished", and then it is right).
- **Proof:** Three tests: the second question goes to the old session and the old answer stands in the new chat; `flagged` is still on after "New chat"; the next answer reads "Half an ansSecond answer". The third case: `api/routes/clientAi/sessions.ts:987-991`. Code: `core/chat/chatController.ts:302-322`, `:360-374`, `:382-392`, `:464-466`.
- **Fix:** number each chat and drop answers of an older number, as the technician pane does (`tech/itemGeneration.ts`); reset `flagged`; close the half sentence on an error.
- **Files:** `core/chat/chatController.ts`, test. **Size** S. Client only.

### 15. The typed question is lost, or sent twice
- **Where:** chat in all four.
- **What happens:** Without a connection, or with the budget used up, Send empties the field and shows an error. The question stands in the thread as if it had been sent and must be typed again. A suggestion such as "Draft a reply" also empties the field of what was typed. Pressing Enter twice quickly sends the question twice: in a new chat this starts two conversations, later the second one ends in an error.
- **Proof:** Tests: after a refused send the field is empty; two sends at once give two messages. Code: `core/chat/chatController.ts:394-421`: the field is emptied before the send (`:408`), and the "busy" mark is set only after the document was read (`:399`, `:409`); `core/components/ChatPane.tsx:137` sends the suggestion through the same way.
- **Fix:** set `busy` first; on a failure put the text back, or mark the question "Not sent" with "Try again"; a suggestion leaves the typed text alone.
- **Files:** `core/chat/chatController.ts`, `core/components/ChatThread.tsx`, test. **Size** S. Client only.

### 16. Outlook technician: a click on another email throws away the typed ticket
- **Where:** technician pane that stays open (pinned).
- **What happens:** The technician has written a description for ten minutes and looks at an older email for a detail. Back on the first email the form is closed and everything typed is gone; a half-written time entry too. Nothing warned them.
- **Proof:** Test: type, go to another email, go back: the form is no longer there. Code: `tech/TechPane.tsx:86-97`; the time form goes with the pane's content (`:384`).
- **Fix:** keep the unfinished text per email while the pane is open and bring it back with "Draft restored". The web asks before it drops typed text (`web/components/settings/useDiscardGuard`), but a pane cannot hold back Outlook.
- **Files:** `tech/TechPane.tsx`, `tech/CreateTicketForm.tsx`, `tech/TimeWidget.tsx`, tests. **Size** M. Client only.

### 17. The chip says what is sent, but it is not always sent
- **Where:** chat in all four, the blue chip above the text field.
- **What happens:** The chip says "Selection A1:Z900" and the person asks for a summary. Above 10,000 cells only the address goes, not one cell, and the pane does not say it. When reading the document fails, the question goes without it and the chip still names it. After sending, the thread does not show what went along. In Outlook the whole email goes with every question and there is no way to ask without it, while the other three offer "(none)".
- **Proof:** Code: `excel/chat/captureContext.ts:11`, `:48`, `:61`. Test: when the document cannot be read, only the question is sent and no message appears (`core/chat/chatController.ts:398-402`). `core/components/ChatThread.tsx:55-58` leaves out the kept context; `outlook/host/outlook.ts` (`hideContextPicker: true`). Browser: the question stands alone in the thread.
- **Fix:** a small line under each question: "Sent with: Sheet1 A1:C20", "too large, only the address was sent", "could not be read". Give Outlook the same choice as the others ("This email", "(none)").
- **Files:** `core/chat/chatController.ts`, `core/components/ChatThread.tsx`, `core/api/types.ts`, `excel/chat/captureContext.ts`, `outlook/host/outlook.ts`, tests. **Size** M. Client only.

### 18. Codes instead of a sentence
- **Where:** chat in all four; technician pane.
- **What happens:** With the budget used up the chat says "Request failed (Daily AI budget for your organization has been reached ($5.00). Try again tomorrow or contact your IT provider.)." A data rule can give "Request failed (dlp_blocked)." A technician who may not write tickets still sees "Create ticket" and "Link email" and, after filling in the form, reads "Failed to create ticket (forbidden)."
- **Proof:** Test for the first. Code: `core/chat/chatController.ts:123-133` knows only three codes, and two of them (`budget_exceeded`, `rate_limited`) are never what the server sends here (budget: `api/services/clientAiUsage.ts:121-139`; too many questions: `api/services/clientAiSessions.ts:198`, `:208`). For a data rule the sentence comes twice, in the event and in `message` of the answer; `core/api/client.ts:69-79` reads only the code, so which of the two stays on the screen is chance. Technician: `tech/CreateTicketForm.tsx` and `tech/LinkEmailAction.tsx:140` put the code in brackets; `api/middleware/officeAddinTechAuth.ts:79`, `:259`. An email subject above 255 characters is refused only after pressing, with a technical sentence in brackets (`api/routes/officeAddin/schemas.ts:55`; the field has no limit).
- **Fix:** show the server's sentence without the wrapping (the one for too many questions holds a raw date, which should become a local time), and have one list of sentences for known codes. Tell the technician's permissions with the session, and leave out what they may not do, with one line saying why (rule 9).
- **Files:** `core/chat/chatController.ts`, `core/api/client.ts`, `core/auth/session.ts` (drops unknown fields); `tech/api.ts` and the four technician forms; for the permissions `api/routes/officeAddin/auth.ts`. **Size** M. Sentences: client only; permissions: also the API.

### 19. Outlook technician: a failed read leaves an empty pane, and old errors stay
- **Where:** technician pane, without a connection or with a slow server.
- **What happens:** "Failed to load context (http_500)." and nothing else: no "Try again". The way out is to click another email and back. Then the next email loads well, and the old error still stands above it. When the timer cannot be read, its error comes back every 30 seconds after it was closed.
- **Proof:** Tests: the only button is "Dismiss"; the error is still there over the second, loaded email; the closed timer error is back after 31 seconds. Code: `tech/TechPane.tsx:86-97` (the banner is not cleared), `:176-181`, `:264-265`; `tech/TimeWidget.tsx:153-178`.
- **Fix:** an error state in the pane with "Try again" (`ErrorState` in `web/components/shared/states/` is the pattern, rule 15); clear the banner for each email; the timer says its error once, in its own box.
- **Files:** `tech/TechPane.tsx`, `tech/TimeWidget.tsx`, tests. **Size** S. Client only.

### 20. Outlook technician: the ticket list leads nowhere
- **Where:** technician pane, ticket rows and "Open ticket T-77".
- **What happens:** When an email is already linked elsewhere, the pane offers "Open ticket T-77"; the press does nothing. No ticket and no organization can be opened in Breeze from the pane. The row that is chosen has no mark, open and recent tickets stand in one list without a heading, and the status is a raw word such as "on_hold". The documentation says that tickets of this sender are marked; they are not.
- **Proof:** Test: the page is the same before and after the press. Code: `tech/TechPane.tsx:345-355` passes no `onShowTicket` (the create form gets one, `:377`); `tech/TicketList.tsx:20-45` draws no mark, no link and `{ticket.status}`; the server sends `matchesSubmitter` (`packages/shared/src/types/officeAddin.ts:47`), and nothing under `outlook/` reads it. Promise: `apps/docs/.../ai-for-office.mdx:92`.
- **Fix:** pass `onShowTicket` and read the whole ticket for it; together with 5, or the old message stays; an "Open in Breeze" link on tickets and the organization (rule 2); headings "Open" and "Recent", a mark for the chosen row, "From this sender", and the status words of the web.
- **Files:** `tech/TechPane.tsx`, `tech/TicketList.tsx`, `tech/ContextCard.tsx`, `tech/LinkEmailAction.tsx`, tests. **Size** M. Client; the web address of Breeze must come from the pane's configuration.

### 21. Signing in ends in dead ends
- **Where:** sign-in and "blocked" screens of all four; "Technician sign-in" in Outlook.
- **What happens:** "Disabled", "No access" and "Account inactive" have no button: after the IT provider has fixed it the person does not know how to go on, and there is no "use another account". No screen says who is signed in, and nobody can sign out. A blocked popup is told as "Sign-in didn't complete. Try again." In Outlook the technician form says "allow popups, then try again" without a button for it; on a blocked screen there is also no way back. Where a customer's assistant is switched off, or opens for the technician's own company, "Technician sign-in" is not offered at all.
- **Proof:** Code: `core/components/App.tsx:113-122` (button only for "retryable", technician only for two kinds), `:125-136`; `core/components/BlockedScreen.tsx`; `core/components/SignInScreen.tsx:20-24`; `tech/BindFlow.tsx:33-38` against `:119-125`; `tech/OutlookAuthExtras.tsx:68-72`. No "sign out" under `core/` or the four apps. A factor that is not allowed (`mfa_method_not_allowed`, `api/routes/officeAddin/auth.ts:446`) is missing in `tech/BindFlow.tsx:46-56`, as are `service_unavailable` and `not_enabled`; all become "Something went wrong".
- **Fix:** "Check again" and "Use another account" on every blocked screen; "Signed in as …" with "Sign out" at the foot of the pane; "Try again" and "Back" in the technician form, with the sentences that `BindFlow` already has for the popup also on the normal screen; the technician link on every Outlook screen before the chat, and at the foot of it. "Use another account" must let the person choose: today `core/auth/entraToken.ts` takes the first account it knows.
- **Files:** `core/components/App.tsx`, `core/components/BlockedScreen.tsx`, `core/components/SignInScreen.tsx`, `core/components/BrandingFooter.tsx`, `core/auth/session.ts`, `core/auth/entraToken.ts`, `tech/BindFlow.tsx`, `tech/OutlookAuthExtras.tsx`, tests; for signing out `api/routes/clientAi/auth.ts` and `api/routes/officeAddin/auth.ts`. **Size** M. Client; signing out also the API.

### 22. The last setup step cannot be done from what it says
- **Where:** web, /ai-for-office, "Set up", step 4 "Deploy"; the documentation page.
- **What happens:** The administrator has mapped the tenant, got the consent and switched the assistant on. Step 4 says: "provide the Breeze AI for Office manifest URL from your Breeze instance." No address is shown, there is no download, and the documentation does not name one either. The step speaks only of Excel; that Word, PowerPoint and Outlook each need their own file is said nowhere.
- **Proof:** Code: `web/locales/en/ai.json:327-333`, drawn by `web/components/clientAi/OrgsTab.tsx:626-653` without an address. In the documentation the only other word is "Register the add-in … and deploy it" (`ai-for-office.mdx:100`). The files are made by hand from the source (`apps/outlook-addin/README.md`, "Scripts"); each app has its own `manifest.template.xml`.
- **Fix:** four rows (Excel, Word, PowerPoint, Outlook) with address, Copy and Download, like the consent link in step 2 of the same window. Where the instance has no address set, say so and link to the documentation, which needs a section on this. See decision 3.
- **Files:** `web/components/clientAi/OrgsTab.tsx`, `web/locales/*/ai.json`, `apps/docs/src/content/docs/features/ai-for-office.mdx`, `apps/docs/src/content/docs/deploy/environment.mdx`; `api/routes/clientAi/` (the addresses). **Size** M. Also the API.

### 23. Keyboard and screen reader: the chat is silent and the panels are not windows
- **Where:** chat in all four, "History" and "Changes"; technician forms.
- **What happens:** Someone who cannot see hears nothing when the answer comes, when a change waits for approval, or when something fails. "History" covers the pane, but the keyboard stays behind it: five presses of Tab go through hidden controls before "close". Escape does nothing. The text field of the chat has only its grey example text as a name; start, end and description of a time entry have no name.
- **Proof:** Browser: 0 live regions in a running chat; after opening History the focus stays on its button, Tab visits the suggestions and the text field behind it first, and Escape leaves it open; no role "dialog"; `time-log-start`, `time-log-end` and `time-log-description` have no label. Code: `core/components/HistoryPanel.tsx:61`, `core/components/ChangesPanel.tsx:45`, `core/components/ChatThread.tsx`, `tech/TimeWidget.tsx:433-474`.
- **Fix:** one shared panel for both (role dialog, focus in and back, Escape, the rest inert), by the model of `web/components/shared/Dialog.tsx` (rule 14); `role="log"` for the thread, `role="alert"` for errors and for a waiting card; visible labels.
- **Files:** `core/components/HistoryPanel.tsx`, `core/components/ChangesPanel.tsx`, `core/components/ChatPane.tsx`, `core/components/ChatThread.tsx`, `core/components/Composer.tsx`, a new `core/components/Panel.tsx`; `tech/TimeWidget.tsx`. **Size** M. Client only.

### 24. The pane does not follow Office: theme, language, width
- **Where:** all four.
- **What happens:** In dark Office the pane is a white block. In a German Office everything in it is English, and so is its name card in the ribbon, while the web pages exist in eight. In a pane of 320 points the end time of a time entry lies outside: the pane scrolls sideways.
- **Proof:** Browser with dark mode on: no dark colours. Code: no `officeTheme`, `prefers-color-scheme` or `dark:` in the five folders; no translation library or second language, and the four `manifest.template.xml` have only `en-US`. Browser at 320: the end field runs from 225 to 417, the content is 417 wide (`tech/TimeWidget.tsx:449-464`).
- **Fix:** read the theme of Office at the start and give the colours names with a light and a dark value in the four `index.css`, as `apps/web/DESIGN.md` does. The components must then use these names: today they say `bg-white`, `text-white` and `bg-amber-50` directly. Let the two date fields stand below each other. Language: decision 4.
- **Files:** `core/boot.ts`, `excel/index.css`, `word/index.css`, `powerpoint/index.css`, `outlook/index.css`, every component in `core/components/` and `tech/` (each in its own package, see below); `tech/TimeWidget.tsx` for the width. **Size** M without the language, L with it. Client only.

### 25. Words that say the wrong thing
- **Where:** all four panes; web, /ai-for-office.
- **What happens:** Word, PowerPoint and Outlook ask people to sign in "for this workbook", and their empty list of changes speaks of "this workbook". The policy page says "Workbook access" and "No users have signed in from Excel yet" for all four. Where the company allows automatic changes, the switch for them is an empty box labelled "Ask before each write": it looks as if asking were off, and ticking it turns asking off. Cards carry names such as "find_replace → invoice". When a chat is opened again, a change that was rejected reads "ran", and every action stands there twice.
- **Proof:** Code: `core/components/SignInScreen.tsx:17`; `core/components/ChangesPanel.tsx:63`; `web/locales/en/ai.json:312`, `:321`, `:332`, `:363-368`, `:380`; `core/components/ChatToolbar.tsx:41-52`; `core/components/WritePreviewCard.tsx:25-27`. History: every row with a tool name becomes "success" (`core/chat/chatController.ts:535-544`, also by test), and the server stores two such rows for each action, request and result (`api/services/streamingSessionManager.ts:2244`, `api/services/clientAiTools.ts:596`).
- **Fix:** each app gives its noun ("document", "presentation", "email") with its other words (`HostAdapter` has such a place already); one fixed label "Apply changes without asking"; the plain tool name that `ChangesPanel` already makes, also on cards and rows; one row for each action, with its real status from the history.
- **Files:** `core/components/SignInScreen.tsx`, `core/components/ChangesPanel.tsx`, `core/components/ChatToolbar.tsx`, `core/components/ChatThread.tsx`, `core/components/WritePreviewCard.tsx`, `core/chat/chatController.ts`, `core/host/types.ts`, the four `host/*.ts`; `web/locales/*/ai.json`. **Size** M. Client; to tell "rejected" from "failed" the history answer of the API needs a status (`api/routes/clientAi/sessions.ts`).

## Packages

No two packages change the same file. Where a finding has a part elsewhere, it is named.

| Package | Findings | Files | Size |
|---|---|---|---|
| **C. Approval and result** | 1, 2, 3, 6; plain tool names on the card (25) | the four `approval/buildPreview.ts`, `excel/__tests__/officeMock.ts`, `outlook/tools/{draftReply,mailbox}.ts`, `core/components/WritePreviewCard.tsx`, a new `core/lib/toolLabel.ts` | M |
| **A. Signing in and its end** | 4, 21; the sentence on the sign-in screen (25). Also makes, for B, the call for Stop and the reading of the server's sentence (12, 18) | `core/api/client.ts`, `core/auth/{session,entraToken}.ts`, `core/components/{App,BlockedScreen,SignInScreen,BrandingFooter}.tsx`, `tech/BindFlow.tsx`, `tech/OutlookAuthExtras.tsx`; `api/routes/clientAi/auth.ts`, `api/routes/officeAddin/auth.ts` (also sends the technician's permissions, for D) | M |
| **B. The chat** (after A and C) | 9, 12, 13, 14, 15, 17; the chat's part of 18, 23 and 25 | `core/chat/chatController.ts`, `core/approval/approvalStore.ts`, `core/components/{ChatPane,ChatThread,ChatToolbar,Composer,HistoryPanel,ChangesPanel,Panel}.tsx`, `core/api/types.ts`, `core/host/types.ts`, the four `host/<app>.ts`, `excel/chat/captureContext.ts`; `api/routes/clientAi/sessions.ts` | L |
| **D. Technician pane** (after A) | 5, 7, 8, 10, 11, 16, 19, 20; the technician's part of 18, 23 and 24 | `tech/{TechPane,LinkEmailAction,CreateTicketForm,ContextCard,TicketList,TimeWidget,api}`; `api/routes/officeAddin/` without `auth.ts`, `api/services/officeAddin/` | L |
| **E. Theme** (before A to D) | 24: the named colours and reading the theme. Each of A to D then uses the names in its own files | `core/boot.ts`, the four `index.css` | S |
| **F. Setting up** | 22; the web's part of 25 | `web/components/clientAi/OrgsTab.tsx`, `web/locales/*/ai.json`, the two documentation pages; `api/routes/clientAi/` (new route file) | M |

If there is time for only one day before 1.0: 1, 3, 5, and the success messages of 7. All are small and only in the client.

## Not proven

- That Office has no way to reload a pane that people would find (4), and how each Outlook draws the text without paragraphs (3). Both need real Office.
- That Undo in Excel overwrites cells which the person changed by hand after the assistant. The code does not look, but I wrote no test.
- That Ctrl+Z in Word, PowerPoint and Excel takes back a change made by the add-in. If it does, "Not revertible" is wrong as well.
- That a very large document makes the pane stand still while it is read.
- The contrast of the light grey text (`text-gray-400`, used for hints and for "Technician sign-in") was not measured.
- Nothing was heard with a real screen reader.

## Decisions for the owner

1. **Email being written (2): replace, or insert?** Recommended: insert at the cursor. If the person asked for a rewrite, show "Before" and "After" and say "Replaces your draft".
2. **Ticket text (8): summary or the customer's words?** Recommended: both, the summary on top, the whole email below.
3. **Where do the four manifest files live (22)?** Recommended: at the add-in's own address, which the operator sets once; "Set up" shows the four links. Without the setting the step says so.
4. **Languages before 1.0 (24)?** Recommended: no. Say "English only" in the documentation, move the texts of `core/` into one file now, and translate after 1.0.
5. **Undo outside Excel?** Recommended: no Undo of our own. Try Ctrl+Z in real Office; if it works, write "Use Undo in Word" instead of "Not revertible".
6. **Stop (12): what remains?** Recommended: keep the part that was written, and let "New chat" stop a running answer too, so that it costs nothing further.
7. **Linking an email is "Public comment" from the start.** Recommended: keep it, and add "the customer can see it". I did not count it as a finding, because the documentation explains it.

## Private notes

- one private note for the orchestrator: `apps/api/src/routes/officeAddin/tickets.ts`

## What I did not look at

- The add-ins in real Office on any system, real Microsoft sign-in, and real answers of the AI.
- Dark mode, width and keyboard in a browser for Word, Excel and PowerPoint: I opened the chat with the Outlook adapter. The components are the same; the adapters were read.
- The web pages were read, not opened in a browser. Of their server routes only what the findings name.
- The page a customer's administrator sees after giving consent, and the emails around it.
- The publishing of the four add-ins (build, release, hosting), their icons and store texts.
- The mobile versions of Outlook and Office.
- The model settings for AI for Office (`/settings`), and AI for Office in the audit log.
