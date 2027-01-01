# Handoff: tickets on a tablet, a low window and a phone

Branch `fix/small-windows-tickets`, from `origin/fix/shared-parts-joined-31` at `1cecd0cd09`. No pull request is open.

| Point | Result | In short |
|---|---|---|
| 1. Conversation of a ticket has no height | **fixed now** | The AI cards are at the end of the conversation. The conversation keeps at least 240 px; a window lower than 720 px scrolls as a whole, as on a phone. |
| 5. The list loses the subject | **fixed now** | Two lines until the list is 896 px wide. The narrowest cut subject is 160 px or more, and no mark lies under the owner. |
| 16. Tick boxes that a finger cannot see | **fixed now** (ticket list only, as decided) | Visible where there is no hover, with a target of 36 px wide and the full height of the row. |
| 21. Contrast of the status field | **fixed now** (border of the status field only, as decided) | 4.68 in light and 5.92 in dark against the page; 3 is needed. |

## What was measured

Production build in headless Chromium. **Every answer of the API was made up:** 36 tickets with long and short subjects, one subject with a word of 50 letters, long owner names; one ticket with a long conversation, a triage suggestion, an AI draft, time and parts; statuses, categories, user, permissions, organizations. No real server was asked.

### Point 1: height of the conversation in px, before → after

| Window | both cards | no card |
|---|---|---|
| 1024 x 768 | 0 → 267 | 267 → 267 |
| 1180 x 820 | 66 → 387 | 387 → 387 |
| 1280 x 800 | 74 → 367 | 367 → 367 |
| 1366 x 768 | 42 → 335 | 335 → 335 |
| 768 x 1024 | 212 → 505 | 505 → 505 |
| 1280 x 720 | 0 → 287 | 287 → 287 |
| 1024 x 700 | 0 → 199 at first sight, 334 after scrolling the page | 199 → the same as with cards |
| 1366 x 650 | 0 → 217 at first sight, 312 after scrolling the page | 217 → the same as with cards |
| 640 x 400 (1280 at 200 %) | 0 → 0 at first sight, 137 after scrolling the page | 0 → the same as with cards |
| 360 x 740 | 0 → 257 at first sight, 460 after scrolling the page | 257, 460 → the same |

- After, the height is the same with and without cards, because the cards are in the part that scrolls.
- At 640 x 400 the head of the ticket and the composer still fill the first screen. Before, the conversation could not be reached at all; now it can.
- The page is never wider than the window (0 px at every size).
- Late cards (draft after 3.5 s, triage after 5 s): the newest message moved by 0 px at 1280 x 800, 1366 x 650 and 360 x 740. The composer kept focus and text.
- Reading the triage again: the draft card first jumped 421 → 483 → 421 px (found by the reviewer, in my first version); now it stays at 421.
- Tab order: last message → triage buttons → draft text, discard, send → composer.
- German, full head: 240 px at 1280 x 720 (the page scrolls 17 px), 323 px at 1180 x 820.

### Point 5: narrowest cut subject in px / rows with marks under the owner, before → after

| Window | `/tickets` | Tickets tab of an organization |
|---|---|---|
| 360 | 169 / 0 → the same | 175 / 0 → the same |
| 768 | 0 / 22 → 164 / 0 | 0 / 19 → 169 / 0 |
| 1024 | 0 / 13 → 167 / 0 | 0 / 10 → 172 / 0 |
| 1024, German | 0 / 20 → 178 / 0 | 0 / 18 → 164 / 0 |
| 1280 | 0 / 1 → 166 / 0 | 0 / 1 → 160 / 0 |
| 1280, German | 0 / 2 → 166 / 0 | 0 / 2 → 190 / 0 |
| 640 x 400 (1280 at 200 %) | 0 / 29 → 192 / 0 | 0 / 26 → 170 / 0 |
| 1440 | 91 / 0 → 168 / 0 | not written down |

At 1280 px the list is 974 px wide and stays on one line. Only rows whose marks do not fit get a second line there (54 to 64 px high before, 54 to 82 px after). The page is never wider than the window.

### Point 16

| | before | after |
|---|---|---|
| Touch, no hover: opacity of the 36 boxes | 0 | 1 |
| Target for the finger | 16 x 16 px | 36 x 84 px |
| Tap left of two rows, one after the other | opens the ticket | two are ticked, none opens |
| Mouse: opacity at rest; click at the left edge of the row | 0; opens the ticket | the same |

### Point 21: lowest contrast of the border over all statuses

| | against the page | against the fill of the field |
|---|---|---|
| Light | 1.22 → 4.68 | 1.11 → 3.75 |
| Dark | 1.33 → 5.92 | 1.07 → 4.64 |

The text in the field is unchanged (4.76 to 8.21).

## Deviations

1. **Opening a ticket does not show the newest message today.** The conversation starts at the top, unless a link names a message. The brief says "as today", so I kept what the page does. See decision 1.
2. **The draft and the proposal wait for the first answer about the triage.** Otherwise the triage card, which stands first, would push them down when it arrives. A slow triage answer therefore delays the draft.
3. A proposal that arrives after the draft can still push the draft down: `useTicketAiAssist.ts` has no sign that the proposal is still loading. It is not my file.
4. "Too low" means lower than 720 px. In such a window of 1024 px or more the details column stays in view and scrolls on its own. A banner over the page can hide its last rows until the page is scrolled to its end.
5. "About 900 px" is the step `@4xl` (896 px) of the container query.
6. At 1024 x 768 with a very tall ticket head the page scrolls 45 px. The last 47 px of a message opened by a link are then behind the composer; its beginning is visible.
7. With "Log time" open in a low window the panel covers most of the conversation until it is closed. Before, the conversation had no height at all there. See decision 3.
8. The minimum width of the subject also holds in the list of archived tickets, which uses the same row. Narrowest cut subject there, before → after: 0 → 179 at 768 px, 9 → 165 at 1024 px, 114 → 224 at 1280 px in German; at 1280 px in English none is cut, before or after.

## Checks

| Check | Result |
|---|---|
| Web tests: folders `components/tickets` and `components/organizations/record`, and every web test that reads the source from disk | 300 of 300 files ran, 7242 tests passed, 1 todo |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings in 7055 files |
| `pnpm pre-pr` | 72 passed, 0 failed, 0 skipped |
| Production build of the web app | passed |
| API, contract and integration tests | not run: no route, service or table changed |
| Reviewer subagent | one round; its defects in my files are fixed, the rest is in "Deviations" and "Lines for files of others" |

No new text, so no language file changed.

## Seen red

- 12 failed, 62 passed before the fix: border of the status field (6), two lines of the list, width of the subject, visible tick box, tap in the gutter, place of the cards, minimum height of the conversation.
- The two tests of the workbench were first red only because a test id was missing. With only the id added they were red again for the right reason (2 failed, 72 passed).
- The two tests for reading the triage again: 2 failed, 18 passed; then 52 of 52 passed.

## To look at in a browser

1. **Ticket with both cards at 1024 x 768 and 1280 x 800.** Data: a ticket with a long conversation, a triage suggestion and an AI draft. The text of the customer is visible at once; the cards are at the end of the conversation; the composer stays at the bottom.
2. **The same ticket at 1366 x 650 and at 1280 x 800 with 200 % zoom.** The whole page scrolls, tabs stay on top, composer at the bottom, and the details column can be read to its last row.
3. **The same ticket on a real phone and a real tablet with the keyboard open.** Headless Chromium has no screen keyboard.
4. **A link to one message** in a long ticket, at 1280 x 800 and 360 px. The message is not behind the composer.
5. **Apply, reject, send and discard** on the cards, each also with a double click and with an answer that fails. Data: as in 1, and a person without the right to change tickets, who must see no cards.
6. **`/tickets` and the Tickets tab of an organization at 768, 1024 and 1280 px.** Data: short and long subjects, "Service request" and other marks, long owner names, also in German.
7. **Archived tickets at 1024 px.** Data: some archived tickets with marks.
8. **Tick boxes on a real touch screen.** Two taps at the left edge of two rows tick both; a tap on the subject opens the ticket.
9. **Status field in light and dark**, for each status, closed and open.

## Decisions for the owner

1. **Should a ticket open at the newest message?** Today it opens at the top. With the cards at the end, a person on a long ticket does not see that an AI draft waits. *Recommendation:* keep the start at the top, and add a small link "AI draft waiting" above the composer that goes to the card.
2. **Should the border of the priority field get the same contrast?** It is still 1.22 in light and 1.33 in dark. *Recommendation:* yes, with the same class, so that both fields look alike.
3. **"Log time" in a low window.** *Recommendation:* leave it; the person opened it and can close it. If it bothers people, give the panel its own scroll.

## Lines for files of others

**`apps/web/src/components/tickets/useStickyScrollPadding.ts`, line 6** (comment only, no longer true):

```diff
- * Below 640px the whole ticket workbench scrolls, with the tab bar pinned to
+ * On a phone and in a low window the whole ticket workbench scrolls, with the tab bar pinned to
```

**`apps/web/src/components/tickets/ticketRowCells.tsx`, line 116** (a long owner name wraps to three lines, because `not-sr-only` resets the white space):

```diff
- !alwaysNamed && 'sr-only @xl:not-sr-only'
+ !alwaysNamed && 'sr-only @xl:not-sr-only @xl:overflow-hidden @xl:whitespace-nowrap'
```

**`apps/web/src/components/tickets/TicketComposer.tsx`, lines 241, 523, 545** (optional: the composer folds at rest in a low window too, as it does on a phone; this gives the most room at 200 % zoom; not tried):

```diff
- const restHidden = atRest && 'max-sm:hidden';
+ const restHidden = atRest && 'max-sm:hidden [@media(max-height:719px)]:hidden';
- atRest && 'max-sm:py-2'
+ atRest && 'max-sm:py-2 [@media(max-height:719px)]:py-2'
- atRest ? 'max-sm:h-10 max-sm:resize-none' : 'max-sm:h-16'
+ atRest ? 'max-sm:h-10 max-sm:resize-none [@media(max-height:719px)]:h-10 [@media(max-height:719px)]:resize-none' : 'max-sm:h-16 [@media(max-height:719px)]:h-16'
```

**`apps/docs/src/content/docs/features/ai-agents.mdx`, line 317:**

```diff
- The draft appears in the ticket with two buttons
+ The draft appears at the end of the ticket's conversation with two buttons
```

## Release note

On tablets, in low windows and at high zoom, a ticket now shows what the customer wrote first; "Suggested triage" and "AI-drafted reply" follow at the end of the conversation. The ticket list keeps its subjects readable on a tablet, its tick boxes are visible on touch screens, and the status field of a ticket has a clear border.

## Pull request text

**Title:** fix(web): tickets stay readable on a tablet, in a low window and on a phone

**Body:**

A ticket with "Suggested triage" and "AI-drafted reply" left no room for the conversation in windows such as 1024 x 768, and the ticket list lost its subjects on a tablet.

- **Conversation first.** The AI cards move from the fixed zone above the composer to the end of the conversation, in the same order and with the same buttons (`TicketAiCards.tsx`). The conversation keeps at least 240 px. In a window lower than 720 px the whole page scrolls, as it does on a phone. Height at 1024 x 768 with both cards: 0 px before, 267 px after.
- **No jumps.** A card that arrives late moves no message. The draft waits for the first triage answer, so the triage card does not push it down.
- **Ticket list.** A row stays on two lines until the list is 896 px wide, and the subject has a minimum width. Narrowest cut subject at 768 px: 0 px before, 164 px after. The Tickets tab of an organization uses the same row.
- **Tick boxes.** They are visible where there is no hover, with a target of 36 px for the finger. With a mouse nothing changes.
- **Status field.** Its border now has a contrast of at least 3:1 in light and dark.

**Tests:** 300 web test files (the ticket folder, the organization record, and every test that reads the source from disk), `astro check`, `pnpm pre-pr`. Measured in headless Chromium with made-up API answers at 360 to 1440 px, at 200 % zoom, in light and dark, and in German.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)
