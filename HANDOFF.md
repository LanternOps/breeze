# Office add-ins: the chat follows the answer, keeps the question and never stays grey

Branch `fix/addins-chat-follows-and-keeps`, from `origin/main` e9c57f19c6. No pull request is open.

**"## Round 2" at the end is the newest state.** Where it differs from the parts above it, it counts.

| Point | Result |
|---|---|
| 9 A card that Breeze closed | **Fixed now.** The card goes away with "This change was not applied in time." A card older than 5 minutes is refused on Apply, also when no message said so (a laptop that slept). When the change was made and only the message failed: "The change is in your document. Breeze was not told. Sending it again…"; the result goes again by itself for up to 5 minutes. The change runs once. |
| 12 Follow the answer | **Fixed now**, except Stop. Follows the end until the person scrolls up, "Go to the newest", "Working…", goes to a new card, errors above the text field. **Stop is left**: it needs a route; somebody else adds it. |
| 13 Never stays grey | **Fixed now.** After a reconnect the history decides. When it cannot say: at most about a minute, with "Ask again". The pane reads the field `running`. |
| 14 A number for each chat | **Fixed now.** Late sessions, answers, histories, flags, reads and results of an older chat are dropped. `flagged` is reset; an error closes the half sentence. |
| 15 The question stays | **Fixed now.** "Not sent" with "Try again"; a suggestion leaves the typed text alone; one press, one question. |
| 17 What went with it | **Fixed now.** One line under each question. Outlook has "This email" / "(none)". |
| 18 Sentences | **Fixed now** for the chat. `sentence` on an error is read when it is there; raw dates become local times; one list of sentences in `chat/chatErrors.ts`. |
| 23 One panel, keyboard, screen reader | **Fixed now**: `components/Panel.tsx` for both lists, `role="log"`, `role="alert"`, visible "Your question". The time form is untouched. |
| 25 Words | **Fixed now** in the chat: the noun of each app, "Apply changes without asking", plain tool names on rows, one row for each action with its real status. The sign-in screen, the card and the web pages: lines below. |

one private note for the orchestrator: `packages/office-addin-core/src/chat/chatController.ts`

## Deviations

1. A question that failed stays in the thread; it does not go back into the text field. "Try again" sends it with the choice that was made for it, read anew from the document.
2. "Ask again" first reads the history. An answer that is there is shown and nothing is sent. When Breeze still works on the question (409) the wait goes on.
3. `hideContextPicker` is removed from `HostAdapter`; only Outlook used it.
4. Excel: a range over 5,000 rows or 500 columns now sends its address only. The API refuses such a message with 400 today, and with it the whole question. The values are no longer loaded at all when they are too many.
5. In the history a rejected and a failed change both read "not done", because the API does not say which (from an API without `toolStatus`).
6. An answer whose last stored row is text counts as complete. If Breeze stores a text before a long tool call, Send can come back a moment too early; a second question then gets a 409 and the next event corrects it. `running` removes the doubt.
7. The banner for a data rule names the rule, not the code.
8. `chatController.ts` is 944 lines. History, sending, sentences and labels went into files of their own; the state machine itself stays in one place.
9. This file's branch has a few commits, each holding only this file, because a branch is not force-pushed here.

## Checks

| What | Files | Tests | Type check |
|---|---|---|---|
| `packages/office-addin-core` | 27 of 27 | 375 passed | clean |
| `apps/excel-addin` | 19 of 19 | 106 passed | clean |
| `apps/word-addin` | 13 of 13 | 70 passed | clean |
| `apps/powerpoint-addin` | 13 of 13 | 62 passed | clean |
| `apps/outlook-addin` | 23 of 23 | 184 passed | clean |
| `apps/api`, `clientAiTools.contract.test.ts` (reads the core) | 1 of 1 | 4 passed | in `pre-pr` |

`pnpm pre-pr`: 65 checks passed and the command itself **ended with exit 1**. Two contracts (`check-workflow-security`, `hide-lure-comments`) never started: an earlier run of mine, stopped half way, still held the slots, and they gave up after 480 seconds. Run alone afterwards they passed (189 and 36 tests). The whole command was not repeated.

Not run: real Office, the integration suites (nothing under `apps/api` changed), the production builds of the add-ins.

Review: one round by one reviewer, 11 findings. Nine fixed, all with a test seen red first. One is deviation 6. One is handed over.

### Seen red

- 53 of 105 controller tests against the old code, 25 of 86 component tests against the old components.
- 8 app tests: the noun in each app, the Outlook choice, four ranges that are too large.
- 1 test for the focus after "Dismiss" and "Ask again", found in the browser.
- 11 tests for the findings of the review.

### Looked at in Chromium

The real Outlook adapter with a mocked API, 320 × 560 px: follow, scroll up, card, reject, not sent, try again, History with Tab and Escape, lost connection, ask again. No console errors.

## To look at in a browser

Start one add-in with `ADDIN_NO_HTTPS=1`; it needs an API with AI for Office switched on for one test organization and a person `user@example.com` in it.

1. Ask for a long answer. The pane follows. Scroll up a little: it stays, "Go to the newest" appears; press it.
2. Policy "Ask every time". Ask for a change while scrolled up: the pane goes to the card.
3. Leave a card for more than 5 minutes: it goes away with a sentence. Nothing changed in the document.
4. Set the message limit per user to 1 and send two questions. The second says "Not sent". Raise the limit, press "Try again" twice quickly: one question arrives.
5. Stop the API in the middle of an answer, start it again. "Ask again" appears, or the answer does. Send is never off for more than about a minute and a half.
6. Press "New chat" in the middle of an answer. Nothing of the old answer shows up.
7. Open History and Changes with the keyboard only: Tab stays inside, Escape closes, the focus is back on the button.
8. Open an old chat with a rejected and an applied change: one row each, "not done" and "done".

## To try on a real computer

1. **Excel, Windows and Mac**: select a whole column, ask. The line says "… is too large, only the address was sent", and Excel does not stall.
2. **Excel, Windows and Mac**: start typing in a cell, leave it open, ask in the pane. After at most 10 seconds the question goes, with "could not be read" under it.
3. **Any app, Mac**: open and close History with the mouse, then press Tab. The focus goes on from the History button. (The Mac web view does not focus a clicked button.)
4. **Any app, Windows and Mac**: with a card open, close the lid for 6 minutes. Apply changes nothing and says so.
5. **Any app, Windows**: change from Wi-Fi to a phone's hotspot during an answer.
6. **Word, Windows and Mac**: switch the network off, press Apply. The text is in the document once, with "Breeze was not told. Sending it again…". Switch the network on within 5 minutes: the sentence goes away and the text is still there once.
7. **Outlook, Windows and Mac**: choose "(none)" and ask; the line says "Sent with: (none)". The choice stays when another email is opened.
8. **Any app**: NVDA on Windows, VoiceOver on Mac. An answer is read once when it is complete; a card and an error are read at once.

## Decisions for the owner

2. **Should a failed question go back into the text field?** Recommend: no, keep "Try again" under it; the person may already be typing the next one.
3. **"New chat" still empties the text field.** Recommend: leave it.
4. **How long the pane waits when nothing says whether the answer still runs: 60 seconds.** Recommend: keep it; with the field `running` of the API it hardly ever applies.

## Lines for files of others

**`packages/office-addin-core/src/components/WritePreviewCard.tsx`**, line 26:

```tsx
{toolLabel(approval.toolName)} → {preview.target}
```

with `import { toolLabel } from '../chat/toolLabel';`.

**`packages/office-addin-core/src/components/SignInScreen.tsx`**, line 17: `for this {documentNoun}.`, with a prop `documentNoun: string`; in **`App.tsx`**, line 111: `documentNoun={host.documentNoun ?? 'document'}`.

**`apps/outlook-addin/src/chat/captureContext.ts`**, header: the composer offers "This email" / "(none)", not "No email data".

**`apps/web/src/locales/en/ai.json`** (and the other languages), lines 363-373, so that both sides use the same words and name more than Excel:

```json
"workbookAccess": "Document access",
"workbookWrites": "Changes to documents",
"allowAuto": "Let the user choose \"Apply changes without asking\""
"autoApplyHint": "\"Apply changes without asking\" is off by default and only possible when allowed here."
```

**`apps/docs/src/content/docs/features/ai-for-office.mdx`**

- Line 32: "… or the user may switch on **Apply changes without asking** in the pane."
- After the list that ends with Word and Outlook: "A card waits for 5 minutes. After that it goes away and nothing is changed; the user can ask again."
- After step 4 of the end-user steps: "Beside the text field the user chooses what goes with a question: the selection, the whole document, or "(none)". In Outlook it is the open email or "(none)". With "(none)" nothing of it is added to the question; the assistant can still read the open document or email when it needs it. A line under each question says what was sent; a range that is too large is sent as its address only."

## Round 2

| Point | Result |
|---|---|
| 1 Cards outlive their answer | **Fixed now.** All open cards go at `turn_complete`, at an error, when the history says that nothing runs, and when the stream ends for good; also a card whose preview is still being built and an Apply that still checks its target. Each request has its own clock of 5 minutes; after it the history is read and Send comes back by the usual rules. |
| 2 The first question can hang | **Fixed now.** `captureName` has the same limit of 10 seconds. |
| 3 Codes instead of sentences | **Fixed now.** Sign-in: "Your sign-in has ended. Sign in again, then press Try again." Too long (over 20,000 characters): said before anything is sent, with "Put it back to shorten it" in place of "Try again". The words of a check or of an internal error are never shown. |
| 4 Outlook, pinned pane | **Fixed now.** The line says `Sent with: the email "<subject>"`. When another email is open at "Try again": "Another email is open now: "<subject>". It goes with your question.", and the line says that it is not the first one. Two emails with the same subject are told apart. |
| 5 `dispose()` | **Fixed now.** Cards, previews and clocks go; no timer starts later. |
| 6 Read aloud twice | **Fixed now.** After a gap the rest of the answer stays outside the log until the history is read; then the whole enters once. |
| 7 Names of the API | **Fixed now.** `running` only when it is a boolean; `toolStatus` with `timed_out`; `null` reads "result not known". The lines for `/interrupt`, `sentence` and the API are out of this report. |
| 8 Words | **Fixed now.** "Reload the task pane" is gone. The tooltip: "Choose what goes with your question. With "(none)" nothing of this email is added to it. The assistant can still read the open email when it needs it." In Outlook it has `summarize_thread`, `extract_action_items` and `get_message_metadata`, whatever is chosen. |

### Open: "Sign in again" has no button yet

The sentence is the one that was asked for, but an open chat has no way to sign in. `apiFetch` stops with `no_session` as soon as the session has run out, and `App.tsx` shows the sign-in screen only at the start. Until this changes, only reopening the pane helps, and that loses the question. In **`packages/office-addin-core/src/api/client.ts`**, `doFetch`:

```ts
let token = getSessionToken();
if (!token) {
  await reExchange(); // silent sign-in; throws when access is gone
  token = getSessionToken();
}
if (!token) throw new ApiError(401, 'no_session');
```

With it "Try again" signs in silently. When that is not enough, `App.tsx` needs an interactive sign-in that leaves the chat in place. The chat is ready for both: it marks the question, and "Try again" opens the stream again.

### Deviations of round 2

1. After a gap Send stays off at the end of an answer until the history is read, normally a moment, at most 15 seconds.
2. The button under a question is "Try again" in both cases, not sent and no answer, so that it matches the sentence. "Ask again" stays in the message above the text field.
3. A question that is read from the history says "This email" and not the subject: the API does not store which email it was.
4. `chatController.ts` is 1,054 lines. Splitting it would hide how the parts depend on each other; I left it.

### Checks of round 2

| What | Files | Tests | Type check |
|---|---|---|---|
| `packages/office-addin-core` | 27 of 27 | 408 passed | clean |
| `apps/excel-addin` | 19 of 19 | 106 passed | clean |
| `apps/word-addin` | 13 of 13 | 70 passed | clean |
| `apps/powerpoint-addin` | 13 of 13 | 62 passed | clean |
| `apps/outlook-addin` | 23 of 23 | 185 passed | clean |

`pnpm pre-pr` ran once more, whole and in one run, on the last commit: **exit 0, 67 checks passed, none failed**.

In Chromium with a mocked API, 320 × 560 px: a question that is too long and back into the field, another email at "Try again", a card that goes with an error, and the steps of round 1 again. No console errors. Not run: real Office, the production builds.

Seen red first: 34 tests in the core and 1 in Outlook, then 2 more for slips found when reading the change again. No second reviewer.

### To look at in a browser, in addition

1. Policy "Ask every time". Ask for a change and leave the card open; end the answer with an error (stop the process of the API). When the stream is back, the card is gone with a sentence. Ask again: there is one card, and one change after Apply.
2. Paste more than 20,000 characters and press Send. Nothing is sent. "Put it back to shorten it" brings the text back and the cursor is in the field.

### To try on a real computer, in addition

1. **Outlook, Windows and Mac, pinned pane**: switch the network off, ask about email A ("Not sent"). Open email B, switch the network on, press "Try again". The pane says that B goes, and the line under the question names B.
2. **The same with two emails of one conversation**: the subject is the same, and the pane still says that another email is open.
3. **Any app, NVDA and VoiceOver**: break the connection in the middle of an answer. The answer is read once, whole.

## Release note

**Office add-ins:** the chat now follows the answer and no longer stays blocked after a lost connection. A question that could not be sent stays with "Try again", and each question shows what was sent with it, in Outlook with the subject of the email. Outlook has the same choice of what goes with a question as the other programs. A proposed change disappears with an explanation when its answer is over or nobody answered it for 5 minutes, so that the same change cannot be applied twice by mistake.

## Pull request text

**Title:** fix(addins): the chat follows the answer, keeps the question and never stays busy

## Summary

- The chat follows the answer, shows "Working…", goes to a card that appears and shows errors above the text field. After a lost connection the history decides whether the answer is complete; if it cannot say, the wait is limited and has "Ask again".
- A card goes when its answer is over, when Breeze closed it, or after 5 minutes without a message. When a change was made but its result did not arrive, the pane says so and sends the result again; the change is made once.
- A question that was not sent stays with "Try again", or goes back into the text field when it is too long. Each question says what went with it, in Outlook which email. Outlook gets the same choice as the other programs. What arrives late for an older chat is dropped.
- History and Changes are real dialogs. An answer is read aloud once, also after a lost connection.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the chat pane of the Office add-ins

## Type of Change

- [x] Bug fix
- [ ] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other:

## Testing

- [x] Existing tests pass: all tests and type checks of `packages/office-addin-core` and the four add-ins. `pnpm pre-pr` passed in one run (67 checks).
- [x] Added new tests
- [x] Manual testing: the Outlook adapter with a mocked API in Chromium at 320 px

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms (not yet in real Office on Windows and Mac)
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MjbQZFKsAUUCSSxtCC
