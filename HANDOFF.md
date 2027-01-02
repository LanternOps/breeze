# Loose ends: the running timer, the tour on a phone, and the draft that waits in a ticket

Branch `fix/loose-ends-header-and-ticket`, from `origin/fix/shared-parts-joined-35`. No pull request is open.

| Point | Result |
|---|---|
| 1. Typed text in the "Stop timer" window | **Fixed now.** A press beside the window, on the clock or on the ticket link closes it only while nothing was typed or changed. Escape and the window's own button close it as before. |
| 2. Last step of the tour on a phone | **Fixed now.** The card stays at least 8 px inside the window on both sides, at every width and step. |
| 3. Focus after closing a tool on a phone | **Fixed now.** Opener, else the first `header [aria-pressed]`, else the account menu button. `<main>` is never remembered as the opener. |
| 4. Nobody sees that a draft waits | **Fixed now.** A link "AI draft waiting" stands above the composer until the card is in view. |
| 5. Border of the priority field | **Fixed now** for "Normal" and "Low", with the class of the status field. |
| 6. Small lines | **Fixed now**: `useStickyScrollPadding.ts`, `ticketRowCells.tsx`, `DESIGN.md`, `ticketing.mdx`, `breeze-ai.mdx`. |

## Deviations

- **1.** "Changed" is measured against what the window showed when it opened. While a stop is being saved, a press beside the window leaves it open; before, it closed. An untouched window whose timer was stopped elsewhere now also closes when its ticket link is followed.
- **3.** There is no "Skip to content" link on this base, and `<main>` has no id. The rule is in, and the comment names no such link. While a reply is carried, a phone does have a `header [aria-pressed]` button (Ticket reply), and by the decided order the focus goes there.
- **4.** The link is drawn by `TicketAiCards.tsx`, not by `TicketConversation.tsx`, which does not know the drafts and would have needed a change in `TicketWorkbench.tsx`. The cards are part of the conversation's scroll area. A reply that is approved or sent no longer counts as waiting. With two drafts there is one link, to the first. The link takes no height, so no card moves. It reads the composer as the element that follows the thread in `TicketWorkbench.tsx`.
- **5.** `W/tickets/TicketFieldsPanel.tsx` does not exist; both fields are in `W/tickets/TicketFocusHeader.tsx`, so that file was changed. The constant `STATUS_EDGE` is now `FIELD_EDGE`.
- **6.** The comment in `ticketRowCells.tsx` did not speak of the width of the subject. It now says from which width the name folds, and why.

## Checks

All on the last commit of the branch:

- **Web tests:** 376 of 376 files passed (8077 tests, 1 todo). These are all files of `time`, `onboarding`, `layout` and `tickets`, the language tests, and every web test found that reads the source from disk (217 files; the groups overlap).
- **`npx astro check`** in `apps/web`: 7100 files, 0 errors, 0 warnings.
- **`pnpm pre-pr`:** 72 of 73 steps passed, so it ended red. The type check of the API was killed by the machine (SIGKILL, most likely memory), without a type error. Run again alone, `pnpm exec tsc --build apps/api/tsconfig.tests.json` passed. `pnpm pre-pr` as a whole was not run again.

**In Chromium**, with the real `TicketAiCards` and `OnboardingTour` and the real styles, inside a hand-made frame with the classes of the ticket page (not the app itself):

- The link stood 8 px above the composer at 1280×900, 1280×768, 1280×600 and 360×740, each with a low and with a 360 px high composer. A press brought the whole card into view with the focus on it, and the link was gone.
- The tour card was at least 8 px from both sides in all four steps at 280, 320, 360, 767 and 1280 px.

**Not run:** the whole app in a browser, and API, contract and integration tests (no route or service was changed).

## Seen red

Each for its own reason, before the change:

- Timer: the window was gone after a press beside it (typed text, changed "Billable"); a second press on the button opened it again. The test "closes it also when its timer is gone" was green before: it only guards against a step back.
- Tour: the left edge was a bare `358px`, with no limit.
- Dock: the account button did not have the focus (2 tests).
- Link: no "AI draft waiting" (4 tests). The tests that it is *not* shown were green before, by nature. The two tests of the composer that covers the thread were written together with their fix and were not seen red.
- Priority: contrast 1.21 against the page for "Normal" and "Low"; 3 is needed.

## Review

One reviewer, one round, five findings, all fixed: the link could lie under the composer in a window in which thread and ticket both scroll; it was not measured again when only the height of the window changed; two comments in `DockShell.tsx` were not exact; the test of the link did not check the scrolling.

## To look at in a browser

1. **Timer, wide and at 360 px.** Data: a running timer on a ticket. Open "Stop timer", type a word, press on the page, then on the clock: the window stays with the word. Escape closes it. Open it again and press the clock without typing: it closes.
2. **Tour at 360 px.** Data: a user with Breeze AI, and `breeze-onboarding-complete` removed from the local storage. Go to step 4: "Got it" is inside the window. Look at step 1 as well (see the decision below).
3. **Closing a tool at 360 px, with the keyboard.** Data: none. Open Help from the account menu and close it: the focus is on the account button.
4. **Draft in a long ticket**, wide, in a window under 720 px high, and at 360 px. Data: a ticket with about 20 comments and an AI draft of a reply. Open it: the link stands above the composer. Scroll down: it goes when the card comes. Press it from the top: the card is in view with the focus on it. Discard the draft: no link.
5. **The same ticket, wide, with "Log time" open** in a window about 770 px high: the link stays above the composer.
6. **Priority field, light and dark.** Data: tickets with Low, Normal, High and Urgent. The border of Low and Normal looks like that of the status field.

## Decisions for the owner

- **Step 1 of the tour on a phone points at the side menu, which is not drawn there.** The upper part of its card, with the title and the close button, is above the window ("Next" can be seen). It was so before. **Recommendation:** skip a step whose target is not drawn. In `OnboardingTour.tsx`, use a target only when `target.getClientRects().length > 0`, in both places that look for it; the step is then skipped like one that is missing. The count "1 of 4" would start at 2.

## Lines for files of others

None. `TicketWorkbench.tsx` and `TicketComposer.tsx` need no change. Whoever puts an element between the thread and `TicketComposerZone` in `TicketWorkbench.tsx` must change `coveredByComposer` in `TicketAiCards.tsx`.

## Release note

- Text typed in the "Stop timer" window is no longer lost by a press beside it.
- A ticket shows "AI draft waiting" above the reply box while a draft of the AI is further down.
- On a phone, every step of the welcome tour fits the width of the window, and closing Breeze AI or Help returns the keyboard focus to the account menu.
- The priority field of a ticket has a clearer border.

## Pull request text

**fix(web): typed timer text is kept, a waiting AI draft is announced, and the header's tools work on a phone**

Small faults in the header and in the ticket:

- **Stop timer:** a press beside the window or on the clock closes it only while nothing was typed or changed.
- **Tour:** the card stays at least 8 px inside the window on both sides, at every width.
- **Dock:** when the button that opened a tool is gone, the focus goes to the account menu on a phone. `<main>` is never taken for the opener.
- **Ticket:** while a draft of the AI is out of view, a link "AI draft waiting" stands above the composer and leads to the card. It takes no height, so nothing in the conversation moves.
- **Priority field:** "Normal" and "Low" have the border of the status field (at least 3:1 in both themes).
- **Documentation:** the header in a narrow window, in `DESIGN.md`, the ticketing page and the Breeze AI page.

No setting, route, table or migration is added.

Refs #14905
