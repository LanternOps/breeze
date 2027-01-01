# Breeze Assist: the assistant keeps track of its answer, and the window opens without the agent

Branch: `fix/assist-chat-keeps-its-answer` (from `origin/main`, two commits). No pull request is open.

| Point | Result | In short |
|---|---|---|
| 3 | fixed now | The assistant is busy from sending until the server's `done`, or until the connection is gone. After a refusal the text is back in the box, without overwriting what was typed meanwhile. |
| 4 | fixed now, without the Stop button | Each part of an answer goes to its own conversation. One left in mid-answer goes on in the background and is complete on return. **Stop left:** the server has no way to end a turn that Assist may use (see "Lines for files of others", 1). |
| 5 | fixed now | The whole window always opens. Only Assistant and Requests say that they are not available, why, and the phone number. How Assist gets its access is unchanged. |
| 10 | fixed now | Past conversations only: a failed load is said, with "Try again"; the last list stays and is marked as possibly out of date. |
| 11 | fixed now | Six kinds of errors with words in 8 languages. A question that was not sent says "Not sent" and has "Try again". |
| 17 | fixed now | Log role, a real label, alert for errors, focus kept, close button named. |
| 24 | fixed now, one part left | Flag per conversation; general words for steps; "3 questions" in place of "3 turns". **Left:** a flag set before this window was started is not shown, because the list from the server does not carry it (see 2 below). |

No point was found to be fixed already.

## Deviations

1. Two new files in the folders of the brief: `components/shell/NotConnected.tsx` (used by both tabs) and `stores/chatErrors.ts` with its test.
2. No change in `lib.rs`. The store recognises its existing sentences; `chatErrors.test.ts` reads them from `lib.rs`, so a changed sentence there fails a test.
3. Sentences that the server itself writes ("Session has expired…") are still shown as they come, in English. Only codes and missing reasons become the general words.
4. `agentConfig` is now published only once Assist is connected, so nothing asks the server before there is access. Capabilities and the requests sync therefore start after the connection, no longer at the start of the window.
5. "New" shows the empty conversation at once and closes the old one on the server afterwards. As before, closing ends its answer.
6. A connection with nothing at all on it counts as gone after 11 minutes, or 65 minutes while a step waits for approval. The server's own limits are 10 and 60 minutes. Opening a conversation counts as failed after 60 seconds.
7. Texts no longer used were removed (`chat.tool.*`, four of `connection.*`).
8. A question that the server refused goes back to the box. One that never reached an answer from the server stays in the conversation with "Try again".
9. Older tests changed on purpose: the connection error is a kind now; raw English error texts became kinds; step labels are general; the tests of the full-window "not connected" screens in `App.test.tsx` became tests of the window without the agent. One credential test took its answer from the test before it and now has its own.

## Checks

On the final commit:
- All tests of `apps/helper`: 87 of 87 files, 1296 of 1296 tests. Before the change: 85 of 85 files, 1218 tests.
- Type check of `apps/helper`: clean.
- `pnpm pre-pr`: 60 passed, 0 failed, 0 skipped.
- No shared package was changed, so no other program's tests were due.

**Seen red first**
- 37 of 38 new store tests against the old code: text of another conversation drawn, "ready" in mid-answer, typed text lost, raw English errors.
- 28 component tests against the old code: full-window screens in place of the window, no label, no alert, no log.
- 6 tests for the reviewer's points before their fix: a card stuck on "Sending…", only the last of two questions coming back, endless opening of a conversation, a flag on the wrong conversation, focus lost on the way into and out of the past conversations.

**Review:** one round, seven findings. Five fixed, two are decisions for the owner (below).

**Seen in a browser** (Chromium, 380×600, a stand-in server, without the real program): offline Home with the phone number, both tabs offline, an answer left and found complete, a refusal with the text back, "Not sent / Try again", the list that could not be refreshed. After the second commit, seen again: the offline text of the Assistant, the focus on the heading of the past conversations, and in the box after Back and after picking one. The other changes of the second commit are covered by tests only.

**Not run:** the real program on Windows or Mac; the Rust tests (no Rust file changed); the API tests (no API file changed).

## To look at in a browser

Needed: a running API, a device with Assist on, `VITE_API_URL`, `VITE_AGENT_TOKEN` and `VITE_AGENT_ID` set, `pnpm dev` in `apps/helper`, a window of 380×600.

1. Without the three variables: the window opens with Home and This computer; Assistant and Requests say that they are not available, and why. "Retry" tries again.
2. With them: ask something with a long answer. The box stays usable and Send is off until the answer is complete.
3. During the answer open another past conversation (data: one older conversation). Nothing of the first answer appears there. Go back: the answer is complete or goes on.
4. Ask in the same conversation from a second window while the first one is being answered. The second window says that the assistant is still working, and the text is back in its box.
5. Switch the network off in the developer tools and ask. "Not sent" and "Try again" appear; with the network on, "Try again" sends it once.
6. Network off, open the past conversations: the last list stays with a note, and "Try again" loads it.
7. Flag one conversation, open another: that one is not flagged. Go back: the first one still is.
8. Ask something that uses a tool (data: a device with some values). The step has general words, never the name of a tool.
9. Keyboard only: open the past conversations (focus on the heading), pick one (focus in the box), close an error (focus in the box).
10. The same in German, at 200 % text size.

## To try on a real computer

**Windows**
1. Stop the Breeze agent service. Sign out and in, open Assist from the tray. The window opens with Home, This computer and the contact; Assistant and Requests say that the support program isn't answering.
2. Start the service. Within about 5 seconds after the agent has delivered the access, both tabs work, without a click.
3. On a test computer, make `agent.yaml` unreadable as YAML and start Assist. The tabs say that the settings are missing or damaged. Put the file back, press "Retry".
4. Ask something long, put the computer to sleep for 2 minutes, wake it. The answer either goes on or says that the connection was lost. If neither appears, it must do so 11 minutes later at most.
5. Unplug the network in mid-answer: the words about the lost connection appear, and the box can be used again.
6. Narrator: open the Assistant. The box is read as "Your question", a new answer is read once, an error is read at once.

**Mac**
1. Stop the agent (`launchctl bootout` of its daemon), then steps 1 to 5 as above.
2. VoiceOver in place of Narrator for step 6.
3. Close the window in mid-answer and open it from the menu bar: the answer went on.

## Decisions for the owner

1. **A Stop button.** Recommended: yes, with the route in "Lines for files of others", 1. Without it "New" is the only way to end an answer, and that closes the conversation.
2. **"Not sent" can be wrong when the connection drops after the server took the question.** The Rust side has one sentence for every failure, so Assist cannot tell. "Try again" may then ask the same thing twice. Recommended: a client-made id with each question, which the server uses to recognise a repeat. Smaller alternative: let Rust say with `error.is_connect()` that nothing was sent.
3. **Writing while a step waits for approval.** The server would accept a new question and end the wait; by the decision for point 3 Assist stays busy, for up to an hour. Recommended: allow sending while approval is awaited.
4. **Sentences from the server in English.** Recommended: codes from the API, words in Assist, as requests have it already.

## Lines for files of others

**1. `apps/api/src/routes/helper/index.ts`: end a turn** (after the DELETE route; the button follows once it is there)

```ts
helperRoutes.post('/chat/sessions/:id/interrupt', requireAssistant, async (c) => {
  const device = c.get('helperDevice');
  const sessionId = c.req.param('id');
  const [session] = await db
    .select({ id: aiSessions.id })
    .from(aiSessions)
    .where(and(eq(aiSessions.id, sessionId), eq(aiSessions.deviceId, device.id), ...helperOwnedSessionConditions(c.get('helperPrincipal')?.principalKey)))
    .limit(1);
  if (!session) return c.json({ error: 'Session not found' }, 404);

  // Unblock a parked client-declared tool call, or the turn cannot end.
  failPendingClientDeclaredForSession(sessionId);
  const result = await streamingSessionManager.interrupt(sessionId);
  return c.json({ success: result.interrupted, reason: result.reason }, result.interrupted ? 200 : 409);
});
```

Not tried. The same check of the owner as in the routes beside it, and a test for each of: own, someone else's, no turn running.

**2. `apps/api/src/routes/helper/index.ts`: show an older flag.** In `GET /chat/sessions`, add `flaggedAt: aiSessions.flaggedAt,` to the `select`, and `flagged: s.flaggedAt !== null,` to the answer. Assist then needs one line in `loadSessions` to fill `flagged`.

**3. `apps/helper/src/assistant/proposalActions.ts`: a card's answer reaches a conversation that is not on screen.** Today the answer is dropped, and on return the card says that it may have been sent (sending again is safe, it is the same request). To show the real result, `patch` becomes:

```ts
function patch(id: string, change: Partial<ProposalCardState>): void {
  useChatStore.setState((s) => {
    const card = s.proposals[id];
    if (card) return { proposals: { ...s.proposals, [id]: { ...card, ...change } } };
    const held = Object.entries(s.parked).find(([, c]) => c.proposals[id]);
    if (!held) return {};
    const [key, c] = held;
    return { parked: { ...s.parked, [key]: { ...c, proposals: { ...c.proposals, [id]: { ...c.proposals[id]!, ...change } } } } };
  });
}
```

`sendProposal` must then call `onSent` only if the card is still on screen.

**4. `apps/helper/src-tauri/src/lib.rs`:** the stream decodes each network piece on its own (`from_utf8_lossy`), so a letter such as "é" that is cut in two can arrive as "��". Keep the unfinished bytes for the next piece.

**5. `apps/docs/src/content/docs/agents/helper.mdx`**, after the entry "Assist says it is reconnecting.":

```
**Assist says the assistant and requests aren't available, and that the support program isn't answering.**
Assist has no access from the agent yet. Check that the agent service is running and connected. Assist keeps checking and continues by itself; **Retry** checks at once. Home, **This computer** and the contact card work meanwhile. If it says that the settings are missing or damaged, `agent.yaml` is missing or cannot be read: repair or re-enroll the agent.
```

**6. `apps/docs/src/content/docs/features/breeze-assist-for-end-users.mdx`**, under "When something is not available":

```
- **"The support program that looks after this computer isn't answering."** The assistant and requests need that program. The app keeps checking and carries on by itself. Home, This computer and your IT team's contact details keep working.
- **"Not sent"** under a question means it did not reach the assistant. Choose **Try again**.
```

**7. `.claude/skills/breeze-helper/SKILL.md`**, "Views", item 1:

```
1. **Without the agent** — the shell always opens; Assistant and Requests render `NotConnected` until `connectionState` is `connected`
```

## Release note

Breeze Assist now opens even when the agent on the computer isn't answering: Home, This computer and your IT contact are there, and the Assistant and Requests say why they aren't available. The assistant stays busy until its answer is complete, keeps each answer in its own conversation, and gives your text back when it couldn't take it. When the connection is lost, Assist says that the answer may still be written and can read the conversation again. A question that wasn't sent can be tried again, and when it isn't known whether it was sent, Assist says so. You can go on writing while a step waits for approval. The app's own error messages are in the person's language (sentences from the server stay in English), and the chat works better with a keyboard and a screen reader.

## Pull request text

**Title:** fix(helper): the assistant keeps its answer, and the window opens without the agent

**Body:**

Refs #14905

Breeze Assist lost track of its answers, and showed nothing at all when the agent did not answer.

**What changes for a person**
- The assistant is busy until the server says that the answer is done, or the connection is gone. While a step waits for approval a question can still be sent; the wait then ends, the step is not carried out, and a line says so. A refused question comes back into the box, and so does one that was not sent when the person presses New.
- An answer belongs to its conversation. Opening another one in between shows nothing of it there; on return it is complete or goes on.
- After a lost connection the person is told that the answer may still be written, and a button reads the conversation again.
- The window always opens with Home, This computer and the contact. Only Assistant and Requests say that they are not available, and why.
- What the program itself says about errors has plain words in all 8 languages; sentences that the server writes stay in English. A question is "Not sent", with "Try again", only when the server was never reached. In every other case without an answer it says that it is not known, and offers to read the conversation first. A list of past conversations that could not be refreshed says so.
- The chat is a log with a labelled box, errors are announced, and the focus is kept.
- The flag belongs to one conversation, steps have general words, and the list of past conversations shows title and date without a count.

**How**
- `chatStore.ts` keeps one `Conversation` on screen and the others that are still busy in `parked`. Each stream writes to its conversation by key. A connection that stays silent longer than the server's own limits counts as gone.
- `chatErrors.ts` turns thrown errors into kinds; its test reads the sentences from `lib.rs`.
- `lib.rs` says with `is_connect()` whether the server was never reached; a failure after that has its own sentence.
- `NotConnected.tsx` replaces the full-window screens in `App.tsx`.

No change to the API, to access, to the database or to which conversations a person can see. No new setting.

**Checks**
- `apps/helper`: 87 of 87 test files, 1336 tests; type check clean; 583 Rust tests; `pnpm pre-pr` 61 passed, 0 failed.
- Looked at in Chromium with a stand-in server.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Round 2

One more commit on the same branch: `0c5f5d748d`. Where this section and the text above differ, this section counts. The release note and the pull request text above are already changed.

| Item | Result |
|---|---|
| 1. Count in the list | Fixed. The count and its two texts are gone; title and date stay. |
| 2. Line about an approval | Fixed. It goes at `approval_resolved`, however the wait ended (also when approved by itself), at the end of the answer and when the connection is gone. With two waiting steps it stays until the last one. |
| 3. Lost connection | Fixed with a button, "Read the conversation again". While the answer isn't finished, Assist says so and the button stays. What was already shown stays too. |
| 4. "Not sent" | Fixed. `lib.rs` uses `is_connect()`. Otherwise: "It is not known whether this was sent.", with "Read the conversation again" first and "Send again" second. |
| 5. New and a question not sent | Fixed. It comes back into the box. |
| 6. Writing while an approval is awaited | Possible again. The line says: "You can go on writing. If you send something, the wait ends and this step is not carried out." |
| Documentation | Done in `breeze-assist-for-end-users.mdx` and `helper.mdx`. Lines 5 and 6 under "Lines for files of others" are done. |

**Read on the server for item 6:** the message route ends the wait (`settleBlockedTurnForNewMessage`), and the branch for Assist in `aiAgentSdk.ts` then closes the step as rejected. So the sentence is true. If the old answer does not end within 3 seconds, the server refuses the new question; the text is then back in the box.

**Deviations**
1. Reading the conversation settles an unknown question: it is found there, or it becomes "Not sent" with "Try again". It stays unknown if the server holds a question that matches none of ours. A question still on its way at the moment of reading could be called "Not sent" too early; the window is a few seconds.
2. A conversation with a lost connection or an unknown question that was left is read by itself when the person opens it again.
3. New gives the question back also when its conversation was already open: New closes that conversation, so the text would be lost. A question that may have been sent is not put back.
4. A refused certificate still counts as never sent, with its own words, also where `is_connect()` is false: the server turned the connection away before the question.
5. When `helper_fetch` tries twice, "never reached" needs both attempts to have failed to connect.
6. A first question whose conversation could not be opened is always "Not sent": the question itself had not left yet.
7. In the development version in a browser, a failed request does not say whether the server was reached. There it is "not known", except for the first question of a conversation.
8. Small new file `stores/chatBusy.ts`, used by the store and the chat.

**Checks on the final commit**
- `apps/helper`: 87 of 87 files, 1336 of 1336 tests. Type check clean.
- Rust tests of the helper: built and run here on Linux, 583 passed, 0 failed.
- `pnpm pre-pr`: 61 passed, 0 failed.
- Seen red first: 40 tests against the code of round 1, and one more for the shown text that vanished on reading again. The two new Rust tests were written before the code but not run red.
- Seen in Chromium at 380×600 with a stand-in server: items 1, 2, 3, 4 and 6, one after the other; no page error, nothing wider than the window. New with a question not sent is covered by tests only.
- Not run: the real program on Windows or Mac.

**To look at in a browser** (instead of step 5 above; data: one conversation with an answer)
1. Ask something, and end the API while the answer is being written. The line about the lost connection appears. Start the API, press "Read the conversation again".
2. End the API and ask in the same conversation. "It is not known whether this was sent" appears. Start the API and press "Read the conversation again": it becomes "Not sent" with "Try again".
3. Ask for something that needs approval (data: a PAM rule that asks for it). The line appears. Send another question: the old step ends above the new question, the line goes, the new answer comes.
4. Ask for it again and approve it in Breeze: the line goes and the answer goes on.

**To try on a real computer** (Windows, then Mac)
1. Cable out, ask in an open conversation: "Not sent" with "Try again". Cable in, "Try again" sends it once.
2. Ask something long and pull the cable in mid-answer. After the words about the lost connection, cable in, "Read the conversation again": the answer is there or said to be unfinished.

**Decisions for the owner:** 2 and 3 above are decided and done. 1 (Stop) and 4 (codes from the server) are open.

**Lines for files of others that stay open:** 1 (Stop), 2 (flag in the list), 3 (`proposalActions.ts`), 4 (letters cut in two in the stream), 7 (`SKILL.md`). New: `helper_fetch` itself sends a request a second time after a timeout that was not a failed connect, also a question. Recommended: no second attempt then for `POST …/messages`.
