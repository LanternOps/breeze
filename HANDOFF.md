# Handoff: the keyboard in the search, the assistant and the timer

Branch `fix/keys-search-chat-timer`, from `origin/fix/shared-parts-joined-23`. No pull request is open.

| Point | Result |
|---|---|
| T1. Ctrl+K opens another page than the one with the focus | fixed now |
| T19. Help and the AI chat open without the keyboard | fixed now; Ticket reply focuses the panel, not its text field (lines below) |
| T22. The window "Stop timer" goes while the person types | fixed now |

No point was fixed already and none was wrong.

## What it does now

- **T1.** The palette is the shared `Dialog`: name, Tab trap, focus back on Escape. Arrow keys, Tab and mouse share one mark. The search field names the marked row in `aria-activedescendant`. With Tab the row itself has the focus and the mark; an arrow key or the mouse brings the focus back to the field. An answer that arrives late does not move the mark off a row that Tab is on. Order, words and sources of the results are unchanged.
- **T19.** The dock is a `complementary` region with the name of the tool it shows. Help takes the focus whenever it opens. The chat takes it (its text field) when opened by the button in the header, by Ctrl+Shift+A or by "Ask Breeze AI" in the search. It does not when it opens by itself or with a question from a page. However the dock is closed, a focus that was in it goes back to where it came from, or to the button in the header when that place is gone. While the chat loads, the dock holds the focus and gives it to the field afterwards, unless the person went on. The list of models is an `ActionMenu`. The error is `role="alert"`, without its buttons. The back button has a name. History, Dismiss, Try again, "Start new" and picking a conversation do not drop the focus.
- **T22.** A failed read (no connection, an error status, an unreadable answer) changes nothing. Only the answer "no timer" removes the timer. If it was stopped somewhere else, or another one runs, the window stays with the text, says so, and its save button does nothing. It asks which timer runs before it stops one, because the request names no timer. If the answer to the stop was lost, it says that the text may already be saved.

## Deviations

1. **The search field stays `type="search"`** and is not a `combobox` as in `TimezoneSelect`. That role is not meant for this input type, a change of type would take the clear button away, and tests of others find the field as `searchbox`. `aria-activedescendant` is valid on a search field.
2. **New file `layout/dockFocus.ts`** (one small function). Importing `DockShell` into the search box would load the whole chat with the header.
3. **The header is not changed.** The dock recognises its buttons by `header [aria-pressed]`.
4. **`TimerWidget` reads the timer itself.** `fetchRunningTimer` in `lib/timerActions.ts` answers "no timer" for an error status, too. Lines below.
5. **The lock icon and the "Suggested" chip** in the list of models are now words, since `ActionMenu` takes text only. The reason why a model is locked was there already.
6. **The error banner arrives together with its `role="alert"`**: its callers mount it only with an error, and one of them belongs to others.
7. `AiChatSidebar.test.tsx`: the mock of the store got a `getState`. One older timer test answers by address now, because the window reads once more before it stops.

## Checks

All on the pushed commit:

- Web tests: 410 of 410 files, 8118 tests passed, 1 `todo`. That is every test in `components/ai`, `layout`, `time`, `wisp`, `workspace`, `locales`, `lib/i18n` and `lib/keyboard`, `Drawer.keyboard.test.tsx`, and the 216 web test files that read files from disk. The other web tests did not run.
- `npx astro check`: 6991 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 70 passed, 0 failed, 0 skipped.
- No browser and no screen reader was used.

No API route or service was changed, so no API, contract or integration suite ran.

## Seen red

- First round, before any change: 27 of 59 tests in 5 files. T1: no name, no option, Tab left the window, the focus lost after Escape. T19: no role, the focus on the opener, the focus left in the closed panel, no choice of a model with keys, Escape left the list open, no alert. T22: the text field gone after a failed read and after "no timer".
- T1 again, against the old file and without the new roles: the focus was on the third recent device and Enter opened the first; with a late answer Enter opened the device that had moved under the mark.
- After the review: 7 more tests (Safari, Help in place of the chat, a field disabled while loading, the open list of models, another timer, a lost answer twice).
- One reviewer, one round: 8 findings. 7 fixed, 1 (Ticket reply) needs a file of others.

## To look at in a browser

1. **Search.** Any page, a user with some recent devices. Ctrl+K, Tab to the third row, Enter: the third opens. Ctrl+K, arrow keys, with a screen reader (NVDA and VoiceOver): each marked row is read. Escape: the focus is where it was.
2. **Search, looks.** It now has the shared dialog's veil, motion and shadow. Look at it on a wide screen and at 390 px, light and dark, also with more results than fit.
3. **Search over an open drawer**, for example a device drawer: Escape closes the search only.
4. **Chat.** A user with the right to use Breeze AI. Open from the header with Enter: the cursor is in the text field. X: the focus is on the button in the header. The same with Ctrl+Shift+A from a field on the page.
5. **Chat with an earlier conversation.** Have one, reload the page, open the chat with the keyboard and type at once: the field takes the focus when the conversation is there. The page must not scroll sideways while the dock slides in.
6. **Chat, first message.** Send one in a new chat: the cursor is back in the field.
7. **Models.** A partner with two or more models and the choice allowed, one of them locked for the role. Enter, arrow keys, Enter. Look at where the list opens, at 390 px, too.
8. **Error in the chat.** Stop the API while an answer runs: the error is read once.
9. **Help** from the header and with Ctrl+Shift+H: the focus is on the panel, Tab goes to its buttons, Close gives it back.
10. **Safari:** 4 and 9 with the mouse.
11. **Timer.** A running timer. Open "Stop timer", type, go offline for more than a minute: window and text stay. Online again, stop the timer in a second browser, wait a minute: the window says so.
12. **Timer, saved.** Stop with the keyboard: the focus is on the heading of the page.

## Decisions for the owner

1. **Let the stop request name its timer.** Between the last look and the stop, another timer could still start. Recommendation: yes, as an optional id that the API checks, as a task of its own.
2. **Ticket reply: text field or panel?** Recommendation: the text field, with the lines below, by the owner of that file.

## Lines for files of others

`lib/timerActions.ts`: nothing uses `fetchRunningTimer` now. Replace it with this, and import it in `TimerWidget.tsx` in place of `readRunningTimer`:

```ts
/** Null only when the server says that no timer runs; every other failure throws. */
export async function fetchRunningTimer(): Promise<RunningTimer | null> {
  const res = await fetchWithAuth('/time-entries/running');
  if (!res.ok) throw new Error(`The running timer answered ${res.status}`);
  const body = (await res.json()) as { data?: RunningTimer | null } | null;
  if (body?.data === undefined) throw new Error('The running timer answered without data');
  return body.data;
}
```

`components/tickets/TicketReplyTool.tsx`, around `<TicketComposer … />` (the dock then focuses its text field when the ticket is already loaded, otherwise the panel as now):

```tsx
<div data-dock-field className="contents">
  <TicketComposer … />
</div>
```

`apps/docs/src/content/docs/reference/filters-and-search.mdx`, after the first paragraph of "Command Palette and Keyboard Shortcuts":

```
Move through the results with the arrow keys or with **Tab**. **Enter** opens the marked result, and **Esc** closes the palette and returns you to where you were.
```

`apps/docs/src/content/docs/features/breeze-ai.mdx`, at the end of the paragraph that starts with "The header button, Cmd/Ctrl+Shift+A and the command palette":

```
Opened in one of these ways, the panel puts the cursor in its message box. Closing it returns you to where you were.
```

## Release note

Keyboard and screen reader: in the search (Ctrl+K), Enter opens the result you are on, also after Tab, and each marked result is read out. Breeze AI and Help take the focus when you open them and give it back when you close them, and you can choose the AI model without the mouse. The "Stop timer" window keeps your text when the connection drops or the timer was stopped somewhere else.

## Pull request text

fix(web): search, assistant and timer work from the keyboard

Refs #14905

**Search (Ctrl+K).** Enter always opened the row marked with the arrow keys, also when Tab was on another one. Arrow keys, Tab and mouse now share one mark, and the search field names the marked row for screen readers. The palette uses the shared `Dialog`, so it has a name, keeps Tab inside and returns the focus on Escape. Order, words and sources of the results are unchanged.

**Breeze AI and Help.** The dock is a named `complementary` region. It takes the focus when the person asked for it (header, shortcut, search) and returns it on closing. A chat that opens by itself, or with a question from a page, leaves the focus where it is. The list of models is an `ActionMenu`, errors are read out, and the back button has a name.

**Stop timer.** A failed read no longer removes the timer, the window and the typed text. When the timer was stopped elsewhere, or another one runs, the window stays, says so and cannot send the text to the wrong timer. When the answer to a stop was lost, it says that the text may already be saved.

New texts are in all 8 languages. No API change and no migration.

**Tests:** new keyboard tests with real key presses for the palette, the dock, the list of models and the timer window.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbutUQnHhSxjebd9Gusg
