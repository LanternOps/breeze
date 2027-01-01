# A look at Breeze Assist and the remote desktop viewer before version 1.0
## State
Finished

Read only; no product code was changed. Base: `9464363f73` (the newest `origin/fix/shared-parts-joined-25` when the work began).
Short paths: `H` = `apps/helper/src`, `DV` and `VT` = `DesktopViewer.tsx` and `ViewerToolbar.tsx` in `packages/remote-desktop-ui/src/components`, `AG` = `agent/internal`.

**In short.** Much is good: an employee always sees a marker while a technician is connected, hears when they leave, and a request draft survives a failed send. The weak places are:
- The question before a remote session never says in Breeze Assist that the technician sees and controls the screen.
- After a short loss of the line, the viewer can come back to another Windows user, without sound and without the chosen limit, and still show the old settings.
- The conversation with the assistant loses track of its own answer.
- An open request goes silent when something is wrong.

**How it was checked**
- "Test" means a small scratch test against the real component or store, with made-up answers. It printed the behaviour described. All scratch files are deleted.
- "Code" means the quoted lines only.
- Nothing was run on Windows or a Mac, or against a real agent, and no window was opened in a browser.
- One reviewer tried to refute every finding from the code. One was refuted and is taken out (see section 4). Seven were too strong in part and are corrected here. The reviewer also found the cause of finding 3, which a test then confirmed.

## 1. What I looked at

### Breeze Assist

| Window | Good | Not good (finding) |
|---|---|---|
| Start and connecting | Waits for the agent and recovers by itself | Blocks the whole window, also what works offline (5) |
| Home, welcome | Shows only what is switched on; names the provider when known | Names differ (25) |
| Assistant | Suggestions; "Talk to a person"; remembers a message while the account reconnects | 3, 4, 11, 17, 24 |
| Past conversations | Opens in place | A failed load looks empty (10) |
| Requests: list and form | Draft kept after a failed send; says what is sent along | Stale list (10); Cancel and a silent disabled button (13) |
| Requests: conversation | Says when a technician is live; new-message cue; marks read only when really shown | Goes silent when offline, gone or switched off (6) |
| Screenshots in a request | Reviewed before sending | None found in what was read |
| This computer | Facts come from the computer itself; copy all | Old facts, wrong "Offline" (19); silent copy failure (25) |
| Files | Opens and finds files | English only (18). Only searched, not reviewed |
| Notifications | Keeps open questions findable | English only (18) |
| Question before a remote session | Name, e-mail and organization; Deny has the focus; a countdown that says what will happen | Does not say what is allowed (1); screen reader (16) |
| Marker during a session, and its end | Always visible; the person can end the session when the policy allows; "ended" card with the duration | Does not say that the screen is seen (1) |
| Messages from a technician, caller check | One shared card; the sender is named | Screen reader (16) |
| Menu in the tray | Short; counts; no way to quit by mistake | None found |
| Dark and light, high contrast | Follows the system | None found in the code |

### Remote desktop viewer

| Part | Good | Not good (finding) |
|---|---|---|
| Install and open from the web | Card with the right download for each system | First use is not explained (14) |
| Connecting, waiting for the user | Says that the user is being asked | No way out (7); expired VNC link (20) |
| Tool bar | Clear groups; reasons on most grey buttons | Narrow window, cut notices (15) |
| Several Windows users | Picker with names; never guesses who is current | 2, 12 |
| Several screens | One button for each screen | Back to screen 1 after a loss (21) |
| Sound | Remembered for each device | Ticked but silent after a loss (8) |
| Quality | Only controls that fit the connection | Numbers that are not true (9) |
| Clipboard, keys, full screen | Stuck keys can be released; paste shows progress | Clipboard only partly read |
| Lost connection | Countdown and Cancel; the time the user needs to answer is not counted | What comes back is not what was there (2, 8, 9, 21) |
| The end | The reason in plain words | None found |
| Screen reader, languages | The password question is done well | 22, 23 |

## 2. Findings, the worst for a person's day first

### 1. The question before a remote session does not say what the technician can do
- **Where:** the consent card, the older consent window and the session marker in Breeze Assist.
- **What happens:** An employee reads "… wants to start a remote session on this computer" and presses Allow or Deny. They may not know that the technician will see everything on the screen and can use the mouse and keyboard. The marker during the session does not say it either. They would expect one plain sentence, so that they can close private things first.
- **Proof:** Code: `packages/shared/src/promptCatalog/catalog/remote.json` (`consent.body*`, `session.body`) and `consent.body` in `H/locales/en.json`. Test: the card's whole text has no such words. Only the plain system dialog of the agent, used when Assist cannot show the question, says "view and control this computer" (`AG/userhelper/consent.go:336`).
- **Example to follow:** that dialog, and quick support on the web: "the person helping you can see your screen" (`apps/web/src/locales/en/quick.json:77`).
- **Change:** `remote.json` and its copy in `AG/promptcatalog/catalog`, `H/locales/*.json`, in all languages.
- **Size:** S. Client and the agent's copy of the texts; no API.

### 2. After a lost line the viewer returns to another Windows user
- **Where:** viewer, a Windows computer with several signed-in users.
- **What happens:** The technician switches to the second user and works there. The line drops for a moment. The viewer reconnects without saying which user it wants, so the agent takes its normal choice, usually the one at the screen itself. The picker still shows the second user. The technician may type into the wrong person's session.
- **Proof:** Test: the three connections asked for user "none, 7, none", and the picker still showed 7. Code: `DV:1597` calls `connectWebRTC(auth)` with no session; `AG/heartbeat/handlers_desktop_helper.go:586-690` then chooses. No harm when the agent's choice is the same user.
- **Example to follow:** `handleSwitchSession` in `DV`, which passes the session.
- **Change:** `DV`: pass the chosen user on reconnect; if that is refused, say so and correct the picker.
- **Size:** S. Client only.

### 3. The assistant seems finished while it is still answering, and the next question is lost
- **Where:** Breeze Assist, Assistant.
- **What happens:** The employee asks something. As soon as the answer starts, the "Thinking" line goes away, a running step is shown as done, and the box opens again. They write a second, longer question and send it. The server refuses it, and the question disappears from the box and from the chat. They see "Another response is still in progress" or a server sentence, and must write it again.
- **Proof:** Test: in the middle of an answer `isStreaming` was already false; a second message answered with 409 was nowhere afterwards. Code: the request returns at the first headers (`H/stores/chatStore.ts:228-262`; the Tauri side streams in the background), and the `finally` at `:1086-1091` ends the busy state; `:1054-1060` removes the message. `H/components/shell/ChatView.tsx` empties the box before it knows the result.
- **Example to follow:** the draft of the requests (`H/requests/requestsStore.ts`), which is kept until the send has succeeded.
- **Change:** `chatStore.ts` (busy until `done`), `ChatView.tsx` (give the text back after a refusal).
- **Size:** M. Client only.

### 4. An old answer appears in another conversation, and it cannot be stopped
- **Where:** Breeze Assist, Assistant: Past conversations, New.
- **What happens:** While an answer is being made, the employee opens an older conversation. New parts of the running answer are then written into that older conversation. There is no Stop button. With New this is rarer, because the server is asked to stop first.
- **Proof:** Test: after opening another conversation, a step and the text "answer of the other chat" appeared in it. With New, a part that arrived after the change appeared in the empty chat. Code: `processSSELines` checks the conversation only for a request proposal. A paragraph that had already begun does not move over; the next one does.
- **Example to follow:** the `request_proposal` branch of the same function (`s.sessionId !== sessionId`).
- **Change:** `chatStore.ts`, `ChatView.tsx` (Stop).
- **Size:** M. The client for the first part; check whether Stop can use the existing way to end a turn on the server.

### 5. Without the agent, the whole window is closed, also the phone number
- **Where:** Breeze Assist, start.
- **What happens:** Something is wrong with the computer and the Breeze agent does not answer. The employee opens Breeze Assist to get help and sees only "Connecting…", then an error that tells them to check that "the Breeze agent is running". The support phone number, Home and This computer were built to work offline, but cannot be reached.
- **Proof:** Code: `H/App.tsx:35-73` draws these states instead of the shell; `chatStore.ts:797-831` gives up after about 10 seconds and then looks again every 5 seconds. The error text is English only (`chatStore.ts:612`). This happens when Assist has never received its access and finds none on disk, or when the agent's settings file is missing or damaged. It does not happen when only the internet is down.
- **Example to follow:** the "Reconnecting" view of the Assistant, with "You can still call {phone}", and `useSupportContact`, which keeps the last known contact.
- **Change:** `H/App.tsx`, `chatStore.ts`, a small line in the shell.
- **Size:** M. Client only.

### 6. An open request goes silent when something is wrong
- **Where:** Breeze Assist, Requests, an open conversation.
- **What happens:** a) The computer goes offline while a technician is writing. The line "… is here now. Replies are live." stays. The employee waits for an answer that cannot arrive. b) The request is removed, or requests are switched off. The conversation stays as it was, with its reply box, and is no longer refreshed. Nothing is said until the employee tries to send.
- **Proof:** Test a): after a minute of failed refreshes the words were unchanged. Test b): after the answer "gone" the text was the same, there was no message, and no more refreshes came. Code: `pollThread` in `requestsStore.ts`; `RequestThread.tsx:162` shows only `moved` once a conversation is loaded.
- **Example to follow:** the same file's view for a request that is gone before it loads, with "back to the list".
- **Change:** `RequestThread.tsx`, `threadPoll.ts`, `LiveLine.tsx`, `requestsStore.ts`.
- **Size:** S to M. Client only.

### 7. No way out while the viewer connects or waits for the user
- **Where:** viewer, connecting; tool bar.
- **What happens:** The technician waits for an employee who is at lunch. The screen says that it waits for the user, with no time and no Cancel. In the program there is also no "End session" in the tool bar; only closing the window ends it. A technician may think the session stays open, or be unsure.
- **Proof:** Test: the waiting view has no button. Code: `DV:4033-4044`; `VT` has no such control.
- **Example to follow:** the Reconnecting card of the same file (time and Cancel), and the browser version with Cancel and End session (`apps/web/src/components/remote/desktop/BrowserDesktopPage.tsx:273,294`).
- **Change:** `DV`, `VT`, `strings/en.ts`.
- **Size:** S. Client only.

### 8. Sound is ticked but silent after a lost line or a switch of user
- **Where:** viewer, More options, Remote audio.
- **What happens:** The technician has sound on, the line drops and returns. The tick is still there, but nothing is heard. They look for a fault on the customer's computer. Off and on again brings the sound back.
- **Proof:** Test: after the reconnect the item was ticked, the new sound element was muted, and nothing about sound was sent. Code: `transports/webrtc.ts:108`, `DV:3581-3586`; the agent starts silent (`AG/remote/desktop/session_stream.go:87`).
- **Example to follow:** the effect at `DV:3581`, which already restores the remembered choice at the first connection.
- **Change:** `DV`.
- **Size:** S. Client only.

### 9. The quality numbers are not what is really used
- **Where:** viewer, Quality.
- **What happens:** On a slow line the technician reads "Max bitrate 2.5 Mbps" and trusts it. That number was never sent; the agent may use 8, 30 or 50 Mbps, depending on the screen. If they set 1 Mbps, it is forgotten after a reconnect while the slider still says 1. In the fallback connection the frame limit says 60 although it starts at 15, and choosing 60 is ignored.
- **Proof:** Test: nothing about the bitrate was sent on connecting while "2.5 Mbps" was shown, and a chosen 1 Mbps was not sent again. Code: `DV:486-487`, `AG/remote/desktop/bitrate_ceiling.go`, `apps/api/src/routes/desktopWs.ts:1218`, `AG/heartbeat/handlers_desktop.go:1020`. The agent can also reset the limit during a session (`session_encoder_restore.go:360`).
- **Example to follow:** "Block remote input", which shows what the agent answers and not what was asked.
- **Change:** `DV` and `VT`: show "Automatic" until something is chosen, and send the choice again after each connection. For the reset during a session: `session_encoder_restore.go` and `session_capture.go`.
- **Size:** S for the client, M with the agent. No API.

### 10. A list that could not be loaded looks empty or up to date
- **Where:** Breeze Assist, Past conversations and the list of requests.
- **What happens:** The employee is offline and opens Past conversations: "No conversations yet". They think their conversations are deleted. The list of requests keeps its old lines after a failed refresh and says nothing.
- **Proof:** Test: after a failed load there was no list and no error in the store; the request list had the same words and no message. Code: `loadSessions` in `chatStore.ts`, `H/assistant/SessionHistory.tsx`, `H/requests/RequestList.tsx` (the failure shows only while `requests === null`).
- **Example to follow:** the first failed load in `RequestList.tsx`, with "Try again".
- **Change:** the three files.
- **Size:** S. Client only.

### 11. Errors of the assistant are English and offer nothing to do
- **Where:** Breeze Assist, Assistant.
- **What happens:** A French employee sends a question while offline and reads an English sentence about "the Breeze server". Their question stays in the chat, but there is no "Try again"; they must copy or retype it.
- **Proof:** Test: the error and the stranded message were there after a failed send. Code: `apps/helper/src-tauri/src/lib.rs:704`; `chatStore.ts` holds "Failed to create session", "Failed to send message", "Another response is still in progress", "An error occurred"; `AssistantTab.tsx` prints `error` as it is. Sentences from the server itself are known and not counted here.
- **Example to follow:** `H/requests/RequestError.tsx`: kinds of error with translated words.
- **Change:** `chatStore.ts`, `AssistantTab.tsx`, `ChatView.tsx`, `H/locales/*.json`.
- **Size:** M. Client only.

### 12. A failed switch to another user is never explained
- **Where:** viewer, user picker.
- **What happens:** The technician picks another user. It fails and the viewer returns to the earlier one. The sentence "Failed to switch to …. Restored previous session" exists but is never on the screen. It looks as if the click was ignored.
- **Proof:** Test: the sentence was absent both before and after the connection returned. Code: `DV:3366` stores it as the error message, which is drawn only on the cards for an error or an end, and is cleared at `DV:1171`.
- **Example to follow:** `switchNotice`, which does this for a switch between WebRTC and VNC.
- **Change:** `DV`.
- **Size:** S. Client only.

### 13. The request form: Cancel deletes at once, and Send does not say what is missing
- **Where:** Breeze Assist, Send a request.
- **What happens:** An employee has described the problem and added a screenshot. Cancel stands next to Send. One wrong click and all is gone, with no question and no undo. Before that, Send may be grey with no reason, because "Is this stopping you from working?" has no answer yet.
- **Proof:** Test: after Cancel the draft was empty and no dialog appeared. With text but no answer, Send was disabled and had no description. Code: the Cancel button in `SendRequestForm.tsx`; `requestsStore.ts:332`.
- **Example to follow:** "All requests" in the same tab, which leaves and keeps the draft.
- **Change:** `SendRequestForm.tsx`: keep the draft, or ask when there is text; a line that says "Choose Yes or No".
- **Size:** S. Client only.

### 14. The first use of the viewer from the web is not explained
- **Where:** web, Connect Desktop; the viewer's start window.
- **What happens:** A new technician presses Connect Desktop and has no viewer. After about 8 seconds a card offers the download. On most pages it closes by itself after 20 seconds. Pressing Download closes it at once and ends the session. On Windows and Mac nothing says: install it, then press Connect Desktop again.
- **Proof:** Code: `apps/web/src/components/remote/ConnectDesktopButton.tsx:239-246, 616, 673-675, 769-777`; `fallback.*` in `apps/web/src/locales/en/remote.json`. Only Linux has such a sentence. When links could not be registered, the viewer shows the raw error and no next step (`apps/viewer/src/App.tsx:118-130`).
- **Example to follow:** the Linux text of the same card.
- **Change:** `ConnectDesktopButton.tsx`, `remote.json` in all languages, `App.tsx`.
- **Size:** S. Client only.

### 15. A narrow viewer window, and notices that are cut off
- **Where:** viewer, tool bar.
- **What happens:** The technician places two viewer windows side by side. The tool bar is one row that cannot wrap, and the window has no smallest size, so controls can leave the window. A notice, such as why a click was not sent, is cut to one line and is gone after 4 seconds (8 for paste). The rest is only in a mouse tooltip.
- **Proof:** Code: `VT:446` (no wrap, no scroll), `VT:759-771` (`truncate`), `DV:100,154`, `apps/viewer/src-tauri/src/lib.rs:1282-1285`. The exact width at which controls leave the window was not measured.
- **Example to follow:** "More options" in the same bar; Breeze Assist's main window, which has a smallest size.
- **Change:** `VT`, `DV`, `lib.rs`.
- **Size:** M. Client only.

### 16. The questions are not tied to their text for a screen reader
- **Where:** Breeze Assist: remote session, restart, rights, messages, caller check.
- **What happens:** The consent card opens and moves the focus to "Deny". Only the title is its name. The sentence that says who asks, and why, is not linked. Message cards and the caller check do not move the focus at all.
- **Proof:** Test: the consent card has a name but no description, and the focus is on Deny. Code: `H/prompt/Card.tsx` has no way to give one; `MessageCard.tsx`; `H/windows/CallerVerifyWindow.tsx`. What a given screen reader says was not tried; some read the content by themselves.
- **Example to follow:** `aria-describedby` in the older `H/windows/ConsentDialog.tsx`; it must also include the name.
- **Change:** `Card.tsx`, `PromptCard.tsx`, `MessageCard.tsx`, `CallerVerifyWindow.tsx`.
- **Size:** S. Client only.

### 17. The assistant chat is hard to use without seeing it
- **Where:** Breeze Assist, Assistant.
- **What happens:** An answer arrives and nothing is announced. The box has only a grey hint and no label. It is switched off while sending, so the keyboard focus is lost and not given back. An error is not announced, and its close button is just "×".
- **Proof:** Code: `ChatView.tsx` (messages without a role, `textarea` with `placeholder` and `disabled`), `AssistantTab.tsx` (error banner and "×").
- **Example to follow:** `H/requests/RequestThread.tsx`: a log role, a real label, an alert for errors.
- **Change:** `ChatView.tsx`, `AssistantTab.tsx`.
- **Size:** S. Client only.

### 18. English text inside an app with eight languages
- **Where:** Breeze Assist: Notifications, parts of the cards, the whole Files panel.
- **What happens:** An employee with a German system reads German tabs and then "Needs your answer", "That choice is no longer available." or "Your recent files".
- **Proof:** Code: `H/prompt/NotificationsTab.tsx:41-42,146-154,223`, `H/prompt/PromptCard.tsx:38-42`, `H/prompt/PromptCardWindow.tsx:35`, `H/components/workspace/WorkspacePanel.tsx:505,594,629,651`, `ProjectRail.tsx:37`, `FileTable.tsx:75`.
- **Example to follow:** `H/requests/RequestsTab.tsx`, which takes every text from `useT`.
- **Change:** these files and `H/locales/*.json`.
- **Size:** M. Client only.

### 19. This computer shows old facts and a false "Offline"
- **Where:** Breeze Assist, This computer.
- **What happens:** On opening the tab, a red "Offline" stands at the bottom until the server answers. Later the laptop sleeps and wakes in another network. The employee reads the address to the help desk, and it is the old one: the computer's own facts are read once for the life of the window, and the window is only hidden when closed.
- **Proof:** Code: `H/computer/useThisComputer.ts:111-128` (kept in `localCached`), `online` starts as false; the footer in `ComputerTab.tsx` knows only connected and offline.
- **Example to follow:** `onWindowShown` in `H/requests/windowShowing.ts`.
- **Change:** `useThisComputer.ts`, `ComputerTab.tsx`.
- **Size:** S. Client only.

### 20. An expired VNC link does not say that it is expired
- **Where:** viewer, a VNC link.
- **What happens:** The technician opens a link that is too old or was already used. They see "Connection Error" and "Start the session again from the Breeze dashboard", but not the reason, and may look for a network fault.
- **Proof:** Test: "Invalid or expired VNC connect code" was handed to the program but was not on the screen. Code: `DV:1769-1772`; `App.tsx` draws that text only when there is no connection.
- **Example to follow:** the desktop link, which shows its reason (`DV:1825-1828`).
- **Change:** `DV`.
- **Size:** S. Client only.

### 21. After a lost line the viewer changes the screen and the input lock without a word
- **Where:** viewer, several screens; Block remote input.
- **What happens:** The technician works on screen 2 and has blocked the employee's mouse and keyboard. After a reconnect the picture is screen 1 and the block is off. Only a small highlight and a tick in a closed menu show it.
- **Proof:** Code: `DV:1257-1259` and `DV:2268`. Releasing the block is right; saying nothing is not.
- **Example to follow:** the status notice of the tool bar.
- **Change:** `DV`: ask for the earlier screen again if it still exists; say that the block is off.
- **Size:** S. Client only.

### 22. The viewer's state is not announced
- **Where:** viewer: connecting, reconnecting, error, end; screen buttons.
- **What happens:** A technician with a screen reader hears nothing when the line is lost, when the user is being asked, or when the session ends. The chosen screen is marked only by colour.
- **Proof:** Test: the waiting view has no role. Code: `DV:4033-4118` has no live region and moves no focus; the screen buttons in `VT` have no `aria-pressed`.
- **Example to follow:** `CredentialsPromptModal.tsx`; the user picker with its label.
- **Change:** `DV`, `VT`.
- **Size:** S. Client only.

### 23. The viewer speaks only English, and partly to network engineers
- **Where:** viewer, all texts.
- **What happens:** A technician uses the console in Italian, presses Connect and gets an English program with "WebRTC" and "VNC relay".
- **Proof:** Code: only `strings/en.ts` exists. `packages/remote-desktop-ui/src/host.ts:107` can take other texts, but neither `apps/viewer/src/host/tauriHost.ts` nor the web page gives any. The texts in `App.tsx` are fixed.
- **Example to follow:** `H/i18n`.
- **Change:** new text files in the package, `tauriHost.ts`, `App.tsx`, and the web host.
- **Size:** L. Client only.

### 24. "Flagged" on the wrong conversation, and words nobody knows
- **Where:** Breeze Assist, Assistant.
- **What happens:** The employee flags one conversation and opens another. That one also says "Flagged", and its button is dead. The opposite is wrong too: a conversation flagged earlier looks unflagged. Steps are named after the program's own functions ("Using get device details..."), and history counts "3 turns".
- **Proof:** Test: after opening another conversation the mark was still set. Code: `chatStore.ts:915`; `ToolCallIndicator` in `ChatView.tsx`; `history.turns` in `en.json`.
- **Example to follow:** the general words that already exist: "Checking your system...".
- **Change:** `chatStore.ts`, `ChatView.tsx`, `H/locales/*.json`.
- **Size:** S. Showing an old flag may also need the API; clearing the mark does not.

### 25. Several names for the same people, and small differences between tabs
- **Where:** Breeze Assist.
- **What happens:** When the provider's name is not known, the same people are "Your IT team", "Your IT support team", "Your support team" and "your IT provider". Enter sends in the assistant but starts a new line in a request, where Ctrl+Enter sends and nothing says so. If copying fails, nothing happens on the screen.
- **Proof:** Code: `H/locales/en.json`, the catalog files `common.json` and `elevation.json`; `handleKeyDown` in `ChatView.tsx` against `onKeyDown` in `RequestThread.tsx`; `H/computer/useCopy.ts`.
- **Example to follow:** rule 4 of `docs/agents/ui-coherence.md`: one name per thing.
- **Change:** the text files, `RequestThread.tsx`, `useCopy.ts`.
- **Size:** S. Client only.

## 3. Packages

Almost every Assist package needs new words in the same language files. So package 1 comes first and adds the words for all of them. After it, packages 2 to 8 touch no file in common.

| Package | Findings | Files |
|---|---|---|
| 1. Assist words (first) | 1, 25 (names), and the new words for 5, 6, 10, 11, 13, 17, 18, 19, 24 | `H/locales/*.json`, `packages/shared/src/promptCatalog/catalog/*.json` and the agent's copy |
| 2. Assistant and start | 3, 4, 5, 10 (conversations), 11, 17, 24 | `chatStore.ts`, `ChatView.tsx`, `AssistantTab.tsx`, `SessionHistory.tsx`, `H/App.tsx`, Assist's `lib.rs` |
| 3. Requests | 6, 10 (requests), 13, 25 (Enter) | `H/requests/*` |
| 4. Cards and notifications | 16, 18 (cards) | `H/prompt/*`, `MessageCard.tsx`, `CallerVerifyWindow.tsx` |
| 5. This computer | 19, 25 (copy) | `H/computer/*` |
| 6. Files panel | 18 (Files) | `H/components/workspace/*` |
| 7. Viewer session | 2, 7, 8, 9, 12, 15, 20, 21, 22 | `DV`, `VT`, `strings/en.ts`, the viewer's `lib.rs`; for 9 also the two agent files |
| 8. Viewer start and languages | 14, 23 | `ConnectDesktopButton.tsx`, web `remote.json`, the viewer's `App.tsx` and `tauriHost.ts`, the web host, new text files |

Inside package 7, do 2, 8, 9 and 21 as one step: "what a reconnect must bring back". Do the translation in package 8 after package 7, so that its new words are included.

## 4. Not proven

- **Refuted and taken out:** "After a reconnect in the fallback connection, clicks land in the wrong place at a scale of 50%." The viewer really keeps 50% and does not send it again (test), but the server normally ends such a session when the line drops, so this is not reached.
- From the same code: a short loss of the line in the fallback connection seems to end the session for good, while the viewer shows its 30-second countdown. Not tried against a real server.
- At what width the viewer's tool bar loses controls.
- What screen readers really say on Windows and Mac.
- Whether the longer sentence of finding 1 fits the fixed windows (380 x 300 for the older one) in every language and with large text.
- Whether a black picture is shown without words between "connected" and the first image.

## 5. Decisions for the owner

1. **The words of the consent question.** Recommended: "… wants to see and control this computer's screen, mouse and keyboard", and on the marker "… can see your screen". If a session type is view only, it needs its own sentence.
2. **Return to the same Windows user after a lost line?** Recommended: yes. If that user is gone, say so and do not take another one in silence.
3. **Cancel in the request form.** Recommended: keep the draft, as "All requests" does, and add a separate "Delete draft". A question is the smaller change.
4. **What opens without the agent.** Recommended: always the shell with Home, This computer and the contact; only the Assistant and Requests say that they are not available.
5. **Enter in Assist.** Recommended: Enter sends in the assistant; in a request it makes a new line, with a short hint beside Send.
6. **Viewer languages before 1.0?** Recommended: not a blocker. Explain the technical words now and translate right after.
7. **End session in the viewer's tool bar.** Recommended: yes, as in the browser version.

## 6. Not looked at

- Anything running: Windows, Mac, Linux windows, a real agent, a real session.
- Viewer: the code of the VNC connection, the clipboard exchange and the keyboard modes in detail; most of the Rust side (first-use question, known servers, Linux parts, the update download, the Windows installer).
- Web: the browser version of the remote desktop beyond the lines named, the VNC button, the card for browsers that are not supported.
- Breeze Assist: the Files panel beyond its texts; how screenshots are captured and made smaller; how a request is drafted from a chat; most of the Rust side, including start at sign-in, a second start, and the change between two people signed in on one computer.
- The quality of the seven translations.
- Request states in the portal compared with "Waiting on you" in Assist.
