# Handoff: Wisp home, Wisp conversation and AI chat

This table is both the ordered list and the one-line result for every finding.

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/ai/chat` | F2: tab of a closed conversation says nothing after a reload | fixed | The message existed already (`WorkspaceChatPanel`, `workspace-lost-session`), but it was gone after a second reload. The tab now remembers it. |
| 2 | `/ai/chat` | F3: past conversations end at 20 without saying so | was fixed already | `AiConversationList` shows `ai-conversation-truncated`; `useAiConversationSource` asks for 21 rows and reads `truncated` from the search. Both have tests. |
| 3 | `/ai/chat` | F4: "Device" without a name | was fixed already | `AiConversationList.tsx` shows `deviceName`, which the API sends. The word "Device" is left only for a row without a name. |
| 4 | `/ai/chat` | F5: ticket message has no link | was fixed already | `saveTicketFromChat` in `workspaceStore.ts`: the message has "Open ticket" to `/tickets/<id>`, for users who can read tickets. Test in `workspaceStore.test.ts`. |
| 5 | `/ai/wisp/thread/[threadId]` | F1: ended delegation shows no history | needs the API | See below. |
| 6 | `/ai/wisp/thread/[threadId]` | F2: posts and history hidden when the conversation cannot be opened | fixed | They stay, read-only, with the reason and a button. Also while it opens again, and when the side panel moved on. |
| 7 | `/wisp` | F1: "No specialists running" after 50 activities | fixed | Reads up to 3 pages of 100 until it finds one. If older activity is left unread, it says how many it searched. |
| 8 | `/wisp` | F2: concern without its organization | fixed | Name with a link; "Several organizations" if the concern has none. |
| 9 | `/wisp` | F3: device or ticket of a concern is not a link | fixed | Ticket, device, alert, site, quote, invoice and contract. The link says "Open device", because the answer holds no record name. Runs and tasks are not linked. |
| 10 | `/ai/wisp/thread/[threadId]` | F3: Wisp looks idle when the live activity cannot be read | fixed | "Couldn't read what Wisp is checking now", in the identity card and the narrow strip. |

## Needs the API

- **#5:** the timeline and activity reads of a thread answer 409 (`grant_inactive`) when the delegation has ended. The page can show the history only if they answer for an ended one, read-only. The page and the docs say today that the history is not shown.
- **#7:** a filter by kind in the activity read. Without it the panel can miss an older specialist that waits for an answer when a newer page already holds one, and it repeats up to 3 reads on each poll while it finds none.
- **#9:** the name of the record in the concern answer, so that the link can show it.

## Pull request

- #15556, https://github.com/LanternOps/breeze/pull/15556, branch `fix/wisp-and-chat-pages-say-more`, to `main`, `Refs #15008, #14905`. Not merged.
- About 400 changed lines without locale files. One commit for each page, plus one commit with the fixes after the review.

## Review

Review run: in-session reviewer subagent, one round. Fixed: history gone during "Try again"; a link on a concern whose record is gone; "Another organization" shown before the list was read; the wrong reason when the side panel had moved on; a comment; a missing check in a test. Not changed: the two limits of #7 above, and a possible miss of a reply that is still being written when the side panel moves on (inferred, not reproduced).

## Checks

| check | result |
|---|---|
| Web tests, on the final code: `src/stores/workspaceStore`, `src/components/{wisp,workspace,ai,shared}`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 363 files, 6277 passed, 1 todo, 0 failed |
| `pnpm pre-pr`, on the final code | 61 passed, 0 failed, 0 skipped |
| eslint, `astro check` | run inside `pre-pr`: eslint on the changed web files, `astro check` for the web app and the docs |
| Docs search for changed texts | `features/wisp.mdx` changed; no other page needed it |
| API contract tests | not run: nothing they read has changed |

**Seen red first**
- New tests before the fixes: 23 failed, 270 passed. Reasons: missing links and organization names, "No specialists running.", missing history, missing note about the live activity, forgotten closed tab, 50 instead of 100 rows.
- Tests for the review fixes, before those fixes: 4 failed, 238 passed.

**Refused calls:** none.

## Not verified

- No browser check, so the layout at 390, 1024 and 1280 px was not seen.
- Playwright was not run. The Wisp specs use only controls that did not change, so none was adapted.
- The rest of the web suite, the API and the integration suites were left to CI. The CI result was not awaited.
- The translations were not checked by native speakers.

## Look at in a browser

| page | state that shows the change |
|---|---|
| `/wisp` | An open concern about a device or ticket: organization name and "Open device" / "Open ticket". Also at 390 px. |
| `/wisp` | A concern without an organization: "Several organizations". |
| `/wisp` | More than 300 activities and no specialist among the newest 300: Workers says how many it searched. |
| `/ai/wisp/thread/[threadId]` | Opening the session fails: posts and history stay, with "Try again" below. |
| `/ai/wisp/thread/[threadId]` | Open another conversation in the side panel: "The side panel has moved on from this conversation." with "Continue it here". |
| `/ai/wisp/thread/[threadId]` | The read of the current activity fails with an active delegation: the note in the identity card and in the strip on a narrow screen. |
| `/ai/chat` | Close a conversation elsewhere and reload twice: the tab still says that it was closed. |

## Decisions for the owner

1. Workers reads at most 3 pages of 100 activities. That is a compromise until the API can filter by kind.
2. The link text of a concern is "Open device" and so on, without the record name, until the API sends one.
3. Should the history of an ended delegation be readable? The API refuses it on purpose today, so this needs a product decision before the API change.

## Release note

The Wisp pages keep the history on screen when a conversation cannot be opened, name and link the organization and record behind each concern, and say when the current activity could not be read. A chat tab whose conversation was closed keeps saying so after a reload.

## Round 2

PR #15556, same branch. It supersedes what round 1 says about these points.

| point | result | seen red first |
|---|---|---|
| 1. "Continue it here" and "Try again" start a new conversation | fixed. Both resume the session shown here last, then the thread's last session as the page read it; a new one starts only when neither is active. `enterWispMode` takes a second session to try. | yes: 5 tests on the real chat store (`WispHomeThread.resume.test.tsx`) found a new session where the active one was expected |
| 2. "The side panel has moved on" can be false | fixed. A refused session says "Could not open the conversation." with the store's error on its own line, kept after the error is dismissed in the panel. The reverse was wrong too: another chat picked while the conversation opens is now "moved on", not a failure. | yes: 4 tests |
| 3. A reply still being written when the panel moves on | fixed. While the read-only history does not end with Wisp's words, it is read again after 5 s, then after twice as long each time, at most 5 times. | yes: 2 tests |
| 4. Three changes without a test | added: the unread note in `WispRail`, the history during "Try again" after "no model provider", the end of the Workers reads when the panel is gone. | the code was already right, so each was seen red with that code taken out |

**One difference from the text of point 2.** When the person leaves Wisp for the panel's own empty tab, the store holds no other conversation and no error. The page still says "moved on" there, because nothing failed to open.

No new strings and none unused. `features/wisp.mdx` now says what the button does.

### Checks

| check | result |
|---|---|
| Web tests: `src/stores`, `src/components/{wisp,workspace,ai,shared}`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 417 files: 7290 passed, 1 todo, 1 failed. The failure was real (`extractionQuality`: an error text glued to a translated string) and is fixed. |
| Web tests on the final code, after that fix: `src/components/wisp`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 142 files, 2449 passed, 1 todo, 0 failed. The other folders were not run again: the fix changed only `WispHomeThread.tsx`. |
| `pnpm pre-pr` on the final code (eslint, `astro check` for web and docs included) | 61 passed, 0 failed, 0 skipped |
| Newest `main` | had not moved at the last push, so there was nothing to merge |

One commit on the branch (`3f928e0fad`) was pushed with 2 of its own tests red. The next commit (`909ffc4702`) fixes them.

### Not verified

- No browser check of this round. Worth a look: "Continue it here" after picking another chat (no `POST /ai/sessions`), and a refused session.
- No second reviewer subagent; the diff was read once more by its author.
- Playwright was not run; the Wisp specs use no control that changed.
- The rest of the web suite, the API and the integration suites were left to CI, whose result was not awaited.
- Known limit: a reply that takes longer than about two and a half minutes after the last row can still be missing until the page is opened again or refreshed by a new post. So can the rest of a reply when the last row at that moment is text that Wisp wrote before going on working.

### Refused calls

None.
