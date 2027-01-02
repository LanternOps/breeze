# Handoff: tickets and contracts on a phone, after the walk

Branch `fix/tickets-after-the-first-walk`, from `origin/fix/shared-parts-joined-54`. No pull request is open.

| Point | Result |
|---|---|
| 1. The bar for several tickets hides the list on a phone | **Fixed now.** Below 640 px it stands at the lower edge of the window, as the bar of the shared lists does, in two lines: the number and a menu (Select all, Clear selection, Delete), then the change and Apply. It covers no row. At 390 x 844 three rows are in view, **the third only partly** (two whole rows and the top 30 px of the third): the list itself is 218 px high there. Three whole rows need one class in `TicketsPage.tsx`, see "Lines for files of others". |
| 2. The focus is gone after a press on an AI card | **Fixed now.** It goes to the card itself if it stays, else to the card in its place, else to the one before it, and with no card left to the heading of the ticket (the cards have no heading of their own). A press that fails leaves it on the button. |
| 3. "Dismiss" outside the card in the review queue | **Fixed now.** `sm:whitespace-nowrap` as tried. With a long word in the subject that alone was not enough, so a long word breaks too, and the form "Convert to ticket" wraps. |
| 4. Ticket categories with one long name | **The named lines were fixed already** in `a610eab3b1` (name field 272 px wide at 360 px, page not too wide, "Add" in view). **Fixed now:** the long name still moved the buttons of every row out of the table's view, in German even at 1280 px. At 360 and 390 px the table still scrolls sideways in its own box. |
| 5. The row of a deliverable does not wrap | **Was fixed already** in `e86fd41047`, with a test. Measured again: 0 px too wide. Nothing changed. |
| 6. French "contravention" | **Fixed now**, two texts in `fr-FR/tickets.json`; none in `fr-CA`. The word is in `wrongWords.test.ts` for both. |
| 7. A long word at 360 px | The reply, the internal note and the title **held already**, in both themes. **Fixed now:** the AI cards (recipient, disclosure line, proposal), up to 832 px too wide. **Left:** the line "Waiting on", in `TicketWorkbench.tsx`, see below. |

## Deviations

- Point 1: "Clear" is called "Clear selection" in the menu. Both texts existed; no new text was needed in any language.
- Point 1: room is added at the end of the page while the bar covers it, so that the pager can be scrolled out from under the bar.
- Point 1: the bar has `z-20`, not `z-30` like `BulkBar`: an open filter editor docks to the same edge, and its Apply would lie under the bar.
- Point 2: while a request runs the buttons are `aria-disabled`, not `disabled`; a browser takes the focus from a button that is `disabled`. A second press starts nothing.
- Point 2: "Not right" and "Post as private note" follow the same rule, except that a *failed* "Post as private note" still loses the focus (the button is in a file of others, see below).
- Point 3: the list of organizations in the form has a fixed width (160 px on a phone, 224 px above), no longer that of its longest name.
- Not touched: from 640 px up, a name of an author of 130 letters without a space pushes the conversation sideways (584 px at 1280). `TicketConversation.tsx` and `TicketFeed.tsx` break it only below 640 px.

## Checks

- Web tests: 624 files ran (every test of `tickets`, `settings` and `locales`, and every web test that reads the source from disk): 623 passed, 1 failed; 13251 tests passed, 1 failed, 1 todo. The one that fails is `src/components/backup/backupTexts.test.tsx`, "keeps every tab in the strip and brings the one a link opens into view". **It fails on the starting branch too**, in files that this branch does not touch.
- `npx astro check`: 7286 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: Summary: 80 passed, 0 failed, 0 skipped. The first run had one failure, the Go lint, because the machine had no `pcap.h`; with that installed everything passes.
- API tests, contract tests and integration tests: not run, no file of the API is changed.
- `e2e-tests` "no page wider than a phone": not run. Its made-up answers were used for the measurements below.
- One reviewer read the difference, one round: three findings. Two are fixed (the bar over an open filter editor, the room under the bar after a change of the page's height); the third is the line for `TicketProposalCard.tsx`.

Seen red for the right reason before the change: the phone bar (9 of 10 tests), the focus (13 of 15), the review queue (1), the category name (1), the French words (1, it named both texts), the long word on an AI card (1). Written after the change, so not seen red: that the room under the bar grows with the page, and the step "switched off while it posts" of the note.

Measured in Chromium with made-up answers, at 360, 390, 768, 1024 and 1280 px in English and German:

| | Before | Now |
|---|---|---|
| Height of the ticket bar at 390 px, German / English | 121 / 91 px, over the list | 97 px, below the list |
| Whole rows in view at 390 px, three ticked | 0 | 2, and part of a third |
| Review queue, past the card at 360 px, German / English (long subject) | 378 / 338 px | inside |
| Categories, width of the table at 360 px, German / English | 822 / 704 px | 556 / 439 px |
| Deliverables of a contract | inside | not changed |

Point 7 was measured at 360 px in both themes. The focus was tried with the keyboard in Chromium at 390 and 1280 px: Apply, Not right, Send as me and Discard with success; Apply, Send as me, Discard and Send as AI assistant with a failure.

## To look at in a browser

1. Phone, 390 x 844, German, `/tickets` with at least 12 tickets: tick three. The bar has two lines at the lower edge; scroll to the end, and the pager is free.
2. Same, with a person who may manage tickets: open the menu of the bar by touch. Delete asks its question; Clear selection closes the bar.
3. Same, as a person without the right to delete: the menu has no Delete.
4. Same, tick one ticket, then open a ticket from the list: no empty strip at the end of the ticket.
5. Phone, a filter chip set and one ticket ticked: tap the chip. Apply of the editor is in view and can be pressed.
6. A ticket with a triage suggestion and an AI draft, keyboard only: Apply, then Discard. The focus ring is on the next card, then on the heading of the ticket.
7. Same with VoiceOver or NVDA: the card that gets the focus is read by its name.
8. Partner administrator, one held email, phone: `/tickets#queue=review`. "Dismiss" is in the card; "Convert to ticket" opens a form that fits.
9. iPhone with a home bar: the two lines of the ticket bar are not under it (not measured; `BulkBar` stands the same way).

## Decisions for the owner

1. Three whole rows at 390 x 844 need a list that is 56 px higher on a phone. **Recommend: take the line for `TicketsPage.tsx` below.** The page then scrolls a little more.
2. `fr-FR` also has "billet" for a ticket in five places, all in `ai.json`, while the other texts say "ticket". In `fr-CA` "billet" is right. **Recommend: one pass over `fr-FR`**, not in this branch.

## Lines for files of others

- `apps/web/src/components/tickets/TicketsPage.tsx`, the box of the live queue (the comment "On a phone the filter bar takes most of the height" is above it): `max-sm:min-h-80` becomes `max-sm:min-h-[27rem]`. Tried in the browser: the list is then 274 px high at 390 px, enough for three rows of 82 to 106 px; the lowest 11 px lie under the bar until the page is scrolled.
- `apps/web/src/components/tickets/TicketWorkbench.tsx`, about 954: `<div className="space-y-0.5 rounded-md bg-muted/40 px-3 py-1.5 text-xs">` becomes `<div className="space-y-0.5 rounded-md bg-muted/40 px-3 py-1.5 text-xs [overflow-wrap:anywhere]">`. A long word in "Waiting on" pushes the ticket 649 px sideways at 360 px; "Resolution" stands in the same box. The line itself is not tried.
- `apps/web/src/components/aiAgents/TicketProposalCard.tsx`, the button `ai-agent-run-triage-post-note`: `disabled={posting}` becomes `aria-disabled={posting}`, `onClick={() => { void onPostNote(proposal.summary); }}` becomes `onClick={() => { if (!posting) void onPostNote(proposal.summary); }}`, and `disabled:opacity-50` becomes `aria-disabled:cursor-not-allowed aria-disabled:opacity-50`. `TicketWorkbench.test.tsx` about 1401 and 1428 then ask for `aria-disabled`. Not tried.
- `apps/web/src/components/shared/filter/FilterBar.tsx` about 216: `flex shrink-0 items-center gap-2` keeps the order and "Show merged" of the tickets from wrapping: in German the page is 74 px too wide at 768 px and 10 px at 1024. `flex min-w-0 items-center gap-2` should let them wrap; not tried.
- `apps/web/src/components/shared/list/BulkBar.tsx`, `DOCKED_BAR`: its `z-30` can lie over an open filter editor on a phone in the same way. `z-20` is enough. Not tried there.
- The badge of the organization (`ticket-workbench-scope-badge`): a name of 130 letters without a space pushes the ticket sideways at 360 px. Names of about 50 letters fit.
- Documentation, `apps/docs/src/content/docs/features/ticketing.mdx`, "Bulk Actions", after the first sentence: "On a phone the bar stands at the lower edge of the screen, and **Select all**, **Clear selection** and **Delete** are in its **More bulk actions** menu."

## Release note

On a phone, the bar for several selected tickets no longer hides the list, and the email review queue and the ticket categories fit the screen. After you apply, send or discard an AI suggestion on a ticket, the keyboard focus stays beside it. A wrong French word for "ticket" is corrected.

## Pull request text

**Title:** fix(web): tickets on a phone, after the first walk

**Body:**

Refs #14905

- **Several tickets on a phone:** the bar stands at the lower edge of the window in two lines, with Select all, Clear selection and Delete in a menu. It covers no row, and the pager can be scrolled out from under it.
- **AI cards of a ticket:** after Apply, Not right, Send or Discard the focus goes to the card in that place, the one before it, or the heading of the ticket. A press that fails leaves it on the button. A long word on a card breaks.
- **Review queue:** the actions of a row, a long subject and the form for a ticket stay in the card on a phone.
- **Ticket categories:** a long name breaks, so the buttons of the rows move much less far to the right.
- **French:** two texts called a ticket a fine for parking. The list of wrong words now holds the word.

No setting, permission, route or migration is changed. Every text existed in all 8 languages.

Tests: `TicketBulkBar.test.tsx` and `TicketAiCards.focus.test.tsx` are new; the review queue, the categories and `wrongWords.test.ts` have new cases. The layout was measured in Chromium at 360, 768, 1024 and 1280 px in English and German.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXGDhit6NdPp61DVVze
