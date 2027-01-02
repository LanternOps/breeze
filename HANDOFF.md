# Handoff: Back keeps your place, and the tour fits a phone

Branch `fix/back-keeps-your-place`, from `origin/fix/shared-parts-joined-46`. No pull request is open. Nothing under `apps/api`, no migration, no new word in a language file.

| Point | Result | What and where |
|---|---|---|
| WA2, Back opens every list at its top | **fixed now** | new `src/lib/mainPlace.ts`, started by `SkipLink.tsx`. Tried in Chromium, Firefox and WebKit |
| WA1, the tour on a phone | **was fixed already** | `OnboardingTour.tsx`, `cardLeft()` and `drawnTarget()` (commits `2c326ac295`, `cd804e54c7`, `02c1cb5219`). Measured again at 320, 360 and 390 px: nothing to change |
| WA16, draft quote and draft invoice | **fixed now** | `RecordPage.tsx`, the pinned block |
| WA16, `/ai/chat` with an open tool | **fixed now** | `WorkspacePage.tsx`: `<main>` makes room, no longer only the chat |
| WA13, manual asset by keyboard | **fixed now** | new `useFocusBackToRow.ts`, used by `ManualAssetModal.tsx` |
| WA15, the organization's name on a card | **fixed now** | `deviceColumnCells.tsx` |

## How WA2 works

- Back and Forward bring `<main>` back to where it stood. A page opened by a link starts at its top.
- **Which part wins:** `listReturn.ts` only ticks rows again and does not scroll, so the two do not meet. If any other part scrolls `<main>` during the search (a row, a field with an error), **that part wins** and the search ends.
- The search ends at the first wheel, touch, key, press or click, at the next change of page, and 3 seconds after the page is loaded.
- A page that is shorter now stays at its end.
- A change of `#` within a page is as before. Chromium gave the same numbers with and without the change on `/settings/partner`, `/audit`, `/devices` and `/organizations`.
- The focus is where it was put before.
- The places are in memory, at most 50. After a reload the older places are gone and Back starts at the top, as the brief asks ("in memory for this tab only").

## Deviations

1. **The code is in its own file**, `src/lib/mainPlace.ts`, not inside `focusMainAfterPageChange`. Focus and place are two jobs.
2. **The proposal from the browser was not taken as it stood.** It knew an entry only by its number. A page opened after Back gets the number of the old entry and would have been scrolled; every entry made by a plain `#` has number 0. The key is now the number and the address.
3. **The 3 seconds count from "page loaded"**, not from the change of page: on a slow line the scripts alone could use them up.
4. **WA15: the limit starts at `sm:` (640 px), not `md:`.** `ResponsiveTable` changes from cards to the table at 640 px. With `md:` a long name would have had no limit between 640 and 767 px.
5. **WA13 is a little more than one line.** A save draws the list behind the window anew, so the row's button is gone when the window closes, and the row comes only with the new answer. The focus waits on the region "Devices & Assets" and goes to the row when it is drawn. A linked asset is no row of its own any more: then it stays on the region around the list. This also covers Unlink followed by closing the window.
6. **WA2, WA13 and WA15 each have a second commit**, with the repairs from the review.

## What was measured

A local API and database with seeded rows (about 210 devices, 80 organizations, 150 audit entries, 90 tickets, about 120 alerts, one draft quote, one draft invoice, three manual assets), the web app in dev mode.

**WA2**, 1280 px wide, `<main>` put to 900 px, another page opened, Back, Forward, and the page opened anew:

| | `/devices` | `/audit` | `/organizations` | `/alerts` | `/settings/partner` |
|---|---|---|---|---|---|
| Chromium 159 | 900 | 900 | 900 | 900 | 900 |
| Firefox 162 | 900 | 900 | 900 | 900 | 900 |
| WebKitGTK 2.52 | 900 | 900 | 900 | 900 | 900 |

The other page and the page opened anew stood at 0 each time, and the focus was on `<main>` after Back. Firefox and WebKit ran this on the final code. The five pages in Chromium ran before the repairs from the review; on the final code Chromium ran the cases below.

In all three browsers, on `/audit`:

| Case | Place |
|---|---|
| rows answer after 1.5 s | 0, then 900 |
| rows answer after 4.5 s | stays at 0 (3 seconds are over) |
| wheel before the rows come | stays at 0 |
| person moves to 300 after the return | stays at 300 |
| reload in between, then Back | 0; the next Back from there works (800) |

In Chromium also: a device record and Back (900), an organization record and Back (900), the terminal page without the frame and Back (900), two quick Backs (right page, right place), Back and at once Forward (650, kept).

**`/tickets` does not come back.** Its rows scroll in a box of the page's own and not in `<main>` (600 before, 0 after Back, at 1280 and 360 px). See the decision below.

**WA1**, English and German, 700 px high. Left and right room of the window of a step in px: 320 px wide 8/24, 8/24, 24/8; 360 px 8/64, 8/64, 64/8; 390 px 8/94, 8/94, 94/8. Counted "1 of 3" to "3 of 3". Every button was the topmost thing at its own place.

**WA16**, at 360, 768, 1024 and 1280 px, English light and German dark. Distance from the MFA line to the head of the page:

| | 360 | 768 | 1024 | 1280 |
|---|---|---|---|---|
| before, quote and invoice | 0 | -8 | -8 | -8 |
| after, quote and invoice | 0 | 0 | 0 | 0 |

The title did not move: on the quote 73 px below the line at 360 px and 61 px above that, on the invoice 57 and 44, before and after. Scrolled, the head still starts at the upper edge.

`/ai/chat` with Breeze AI open: at 1024 px the tool starts at 624 and the line now ends at 600; at 1280 px 880 and 856. The close button of the line is free. At 360 and 768 px the tool lies over the page with its backdrop, as before. Closed, the line goes to the full width again.

**WA15**, English light and German dark: 90 px before, 186 px after at 360 px. At 768, 1024 and 1280 px unchanged (192, 205, 205). After the change to `sm:`: 639 px no limit, 640 px 160, 700 px 175.

**WA13**, Chromium, by keyboard: after Link the focus was on `body` before; now it is on the region "Devices & Assets". After Save it is on the row's button.

## Checks

All on the final commit, `b8d856ee5f`.

| Check | Result |
|---|---|
| Web tests: the folders changed, and every test that reads the source from disk | 1061 files of 3707 ran, all passed; 18078 tests passed, 1 is a `todo` |
| `npx astro check` in `apps/web` | 7226 files, 0 errors, 0 warnings, 532 hints |
| `pnpm pre-pr` | 80 passed, 1 failed (`golangci-lint`), 0 skipped |
| `golangci-lint` again, alone | 0 issues |

`golangci-lint` failed because a system header (`pcap.h`) was missing on the machine. With the header installed the same command passed. `pnpm pre-pr` as a whole was not run a second time. This branch changes no Go file; the step runs because `pre-pr` compares with `origin/main`.

API tests, contract and integration tests: none run, no route or service was changed.

**Seen red, each for its own reason:**

- WA2: 11 of 21 with the return taken out. Three more cases (a Back that was given up, an address rewritten without an event, a page without the frame) were red on the first version of the repair.
- WA13: 4 of 6 without the repair, the focus was on `body`. The wheel case was red without the wheel.
- WA16: 1 on `RecordPage` (`md:-mt-6`), 3 on the chat page (`<main>` had no room).
- WA15: 1 (`max-w-` without a width).

**Review:** one reviewer, one round, six findings, all six worked in: the width from 640 to 767 px, a navigation that was given up, a page without the frame, the pull back after scrolling on, Back and at once Forward, and an address that a page rewrites without an event.

## To look at in a browser

1. **Safari on a Mac, swipe back with two fingers** on a long `/devices` (100 rows or more), from a device record. What is left of the swipe can reach the page as a wheel event, and the first wheel ends the search, as decided. If the list then opens at its top, see the second decision. WebKitGTK was tried here, Safari was not.
2. **A phone (iOS and Android), Back by gesture** on `/organizations` with 50 rows or more.
3. **A screen reader, WA13:** a manual asset and a device of the same organization; open the asset from the list by keyboard, choose the device, Link. It should say "Devices & Assets" and the message, and Tab should go into the list.
4. **A production build, WA2:** `/devices` with 100 rows, scroll, open a device, Back. All of the above ran in dev mode.
5. **WA16 with the grace line in place of the "not required" line:** a person whose role needs MFA soon; a draft quote at 1280 px.

## Decisions for the owner

1. **Shall `/tickets` come back to its place too?** Its box would have to be marked in `TicketsPage.tsx` and `mainPlace.ts` would have to follow the mark. The page already keeps the place of its box between list and ticket, so the two have to be brought together. **Recommendation: yes, as a small step of its own** by whoever has `TicketsPage.tsx`.
2. **Shall a sideways wheel end the search?** The brief says the first wheel ends it, and so it does. **Recommendation: only if step 1 above fails**, let `mainPlace.ts` ignore a wheel event that moves sideways only.
3. **Shall the places outlive a reload?** Today no, as decided. **Recommendation: leave it.**

## Lines for files of others

- **`apps/web/src/components/wisp/WispCompanionShell.tsx`, about line 71:** it makes room for the dock in the same way the chat page did (`lg:pr-[400px]` on its own root), so the notices above it are covered in the same way. Read in the code, not looked at. The repair is the two `useLayoutEffect` of `WorkspacePage.tsx`; if it is wanted in both places, they belong in one shared hook.
- **Optional:** `ConfigPolicyDetailPage.tsx:130,397`, `FleetTimeSyncReport.tsx:226` and `DeviceDetails.tsx:362` rewrite the address with a plain `history.replaceState`. `replaceUrl` would tell the other parts about it. `mainPlace.ts` copes with both.
- **Documentation:** nothing found to change. A search of `apps/docs` for the scroll position and the tour had no hit; the section on manual assets says nothing about the focus.

## Release note

- **Back keeps your place.** After you open a device, an organization or any other page and go back, the list is where you left it. The ticket list still opens at its top.
- On a phone, a device card shows the whole name of the organization.
- The line about MFA is no longer partly covered on draft quotes, draft invoices and the AI chat.
- After you link or save a manual asset with the keyboard, you go on from the list and not from the top of the page.

## Pull request text

**Title:** fix(web): Back keeps your place in a list, and four small repairs of layout and focus

**Body:**

## Summary

- Back and Forward bring a page back to where it stood. The router keeps the position of the window, but in the frame `<main>` scrolls (`src/lib/mainPlace.ts`).
- The head of a draft quote or invoice, and an open tool on `/ai/chat`, no longer cover the line about MFA.
- After linking or saving a manual asset the keyboard focus goes to its row, or to the list.
- A device card on a phone shows the whole name of the organization.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the scroll position after Back on every page with the frame

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass (the folders changed, and every web test that reads the source from disk)
- [x] Added new tests
- [x] Manual testing: Chromium, Firefox and WebKitGTK on `/devices`, `/audit`, `/organizations`, `/alerts` and a settings page, with slow rows, a wheel in between and a reload; the layout at 360, 768, 1024 and 1280 px in English (light) and German (dark)

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Adds no page, table, overlay, tab strip, search box or formatter (count of hand-written ones: 0), and no new noun

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuskLTEmfKkQiMzS6pa
