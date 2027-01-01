# HANDOFF: the header on a phone while a timer runs, and cut names

Branch `fix/small-windows-header`, from `origin/fix/shared-parts-joined-31`. No pull request is open.

## State
Done: three of three points built, measured and pushed. All checks below are green on the last commit of the branch.

| Point | Result | Measured before | Measured after |
|---|---|---|---|
| 2. A running timer breaks the header on a phone | fixed now | 360 px: middle of menu, organization and search under "Breeze AI" / "Help", theme covered, account 375 to 423 px of 360. 390 px: the same three covered, account outside. 430 px: the same three covered. 640 px with a carried reply and a 12 hour timer: search covered by the organization switcher. Stop button 18 x 18 px | 360, 390, 430, 639, 640, 700 px: every button inside the window and hit in its middle, also with a carried reply and a 12 hour timer. Timer button 36 px high, 82 to 90 px wide |
| 19. Names that are cut and can be read nowhere | fixed now | `/scripts`: 56 to 73 % of a long name shown, no `title`. Last breadcrumb: 200 of 469 px, no `title` | the same widths; the full name as `title` while it is cut, none on a name that fits |
| 20. The list of organizations is cut on a phone | fixed now | 360 px: 52 to 372 px, 12 px outside | 360 px: 8 to 328 px |

At 768, 1024 and 1280 px the place and size of every header button is identical before and after.

## What was built
- `time/TimerWidget.tsx`: in a narrow window one button with the clock. It opens the "Stop timer" window that is there, which then also shows the time and the ticket. The name changes with the minute ("Timer running, 1 hour 12 minutes"); one new key, `longTail.time.TimerWidget.running`, in all 8 languages.
- `layout/PhoneMenuItems.tsx` (new): Breeze AI and Help in the account menu below `sm`. The focus goes into the tool and comes back to the account button.
- `layout/Header.tsx`: shows or hides those buttons, smaller gaps below `sm`.
- `layout/OrgSwitcher.tsx`: below `sm` the list is placed from the edge of the window, at most as wide as the window.
- `shared/titleWhileCut.ts` (new, small): used by `EntityLink` and the last breadcrumb. The `title` is on the text inside the link, so the link gets no description and the name is not read twice. A `title` that the page or the place around it gives stays.

## Deviations
1. **The timer is one button below `md` (768 px), not only below `sm`.** At 640 px (1280 px with 200 % zoom) the wide timer left the switcher 29 px, less than its two icons need, and with a carried reply the search was covered.
2. **Breeze AI moved into the account menu, too.** At 360 px with a timer it does not fit.
3. **Theme, only on a phone and only while a ticket reply is carried, is in the account menu.** With reply, timer, bell and account there is no room for it at 360 px. The header is the only place with this choice, so it had to stay reachable.
4. **The account menu scrolls when the window is too low for it.** It got up to three more entries on a phone, and at 640 x 400 (200 % zoom) "Sign out" was below the window before, too (498 to 534 of 400 px; now 351 to 387).
5. The ticket link in the window closes it only when nothing was typed or changed. With unsaved text the window stays open over the ticket.
6. Breadcrumbs: only the last part got the `title`, as decided. The parts before it are links and can be cut on a phone as well.
7. `title` appears under a pointer only. A browser shows none on keyboard focus or on a finger tap.

## Checks
- Web tests: 445 of 445 files, 8,651 tests passed, 1 todo. These are all files in `components/time`, `components/layout`, `components/shared`, `src/locales` and `src/lib/i18n`, every test that names `EntityLink` or `Breadcrumbs`, and all 218 web tests that read the source from disk. `translationCoverage` needed no new count.
- `npx astro check` in `apps/web`: 7,055 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 72 passed, 0 failed, 0 skipped.
- Not run: API, contract and integration tests, because no route or service changed.
- One process slip: the first `astro check` and a first `pnpm pre-pr` overlapped for about two minutes. That `pre-pr` was stopped; the results above come from a later run, one command after the other.
- One reviewer read the difference once: 4 findings. Two fixed (focus request when the chat did not open; the tour lost its AI step on a phone). One is in a file of others, one is a decision for the owner, both below. Deviation 3 in its present form was built after that review and was not reviewed.

**Measured** with the built app in headless Chromium at 360, 390, 430, 639, 640 (also 640 x 400 at double density, for 1280 px with 200 % zoom), 700, 768, 1024 and 1280 px; light; dark together with German at 360 and 1280 px. All answers of the API were made up: a partner user with every permission, 30 organizations, 60 scripts (one name is one word of 51 letters), timers of 1:12 and 12:34 hours, a carried reply. Everything else answered 404. The page was `/scripts`, and `/scripts/<id>` for the breadcrumb.
Contrast: clock 14.8 (light) and 14.2 (dark), unchanged; the ticket in the window 6.6 and 6.4 (the link in the wide header: 5.9 and 4.4, not touched).

**Seen red first**
- 8 tests before the change: 5 of the timer (one button, its name, a new timer and a full hour, the ticket link, a timer that is gone), 1 of the phone header (no such entry in the menu), 1 each for `EntityLink` and the breadcrumb (no `title`).
- After the review: 2 (focus asked for although the chat did not open; no target for the tour).
- 1 for the theme: the button stayed beside a carried reply.
- The places and widths (point 20, no overlap) have no unit test, since jsdom has no layout. They were measured.

## To look at in a browser
1. A real phone, a running timer on a ticket: menu, organization, search, clock, bell, theme, account can each be tapped.
2. The same: tap the clock, type, "Stop & save". Time and ticket are in the window, and the on-screen keyboard does not cover the buttons.
3. The same with a carried ticket reply: the theme is in the account menu and opens from there.
4. A phone, account menu: Breeze AI and Help open; closing them gives the focus back to the account button. A user without `ai_sessions:use` sees Help only.
5. VoiceOver or TalkBack on the clock: "Timer running, 1 hour 12 minutes", not repeated each second.
6. `/scripts` with long names, a mouse on a cut name: the full name appears. A short name: nothing appears.
7. A phone with a partner that has billing and support: the longer account menu reaches "Sign out".
8. A new user's tour on a phone: the last step points to the account button.

## Decisions for the owner
1. **A second press on the clock drops typed text.** The press closes the window and opens it again with the saved description. It did the same before with the small stop button (tried in both builds), but on a phone the target is larger now. The brief freezes the rules of this window, so nothing was changed. **Recommended: yes, fix it**, in `TimerWidget.tsx`, in `onDown`:
   ```ts
   if (buttonRef.current?.contains(e.target as Node)) return;
   ```
2. **Breeze AI needs two taps on a phone, also without a timer.** Recommended: keep it, so that the header does not change when a timer starts.

## Lines for files of others
1. `apps/web/src/components/layout/DockShell.tsx` (found by reading, not tried): when the button that opened a tool is gone, the focus goes to the first `header [aria-pressed]`. A phone usually has none now, for example after Cmd/Ctrl+Shift+H with nothing focused. In the layout effect:
   ```ts
   const back = opener.current?.isConnected ? opener.current
     : document.querySelector<HTMLElement>(TOGGLE) ?? document.querySelector<HTMLElement>('header [data-testid="account-menu-button"]');
   ```
2. `apps/web/src/components/layout/Sidebar.tsx`, `onMouseEnter` of a menu entry: has its own copy of "title only while cut". It can use `titleWhileCut` on the `[data-nav-label]` element.
3. `apps/web/DESIGN.md`, the "Header" line, at its end: "Below `md` a running timer is one button with the clock. Below `sm` Breeze AI and Help are entries of the account menu, and so is the theme while a ticket reply is carried."
4. `apps/docs/src/content/docs/features/ticketing.mdx`, after "Correcting a running timer's entry starts with stopping the timer.": "On a phone, tap the clock in the header to see the ticket and stop the timer."

## Release note
On a phone, a running timer no longer covers the menu, the organization switcher and the search. The timer is now one button with the clock; tap it to see the ticket and stop the timer. Breeze AI and Help are in the account menu on a phone. The list of organizations fits the window, and script names and other linked names that are cut show in full under the mouse pointer.

## Pull request text
**Title:** fix(web): keep the phone header usable while a timer runs, and show cut names

**Body:**

With a running timer, the header of a phone put Breeze AI and Help over the menu button, the organization switcher and the search, and pushed the account menu out of the window.

- Below `md` the timer is one 36 px button with the clock. It opens the existing "Stop timer" window, which there also shows the time and the ticket. Its accessible name changes with the minute, not each second.
- Below `sm` Breeze AI and Help are in the account menu, and the theme too while a ticket reply is carried. Shortcuts and permissions are unchanged.
- The account menu scrolls in a window that is too low for it.
- The organization list is placed from the edge of the window on a phone (it ended 12 px outside at 360 px).
- `EntityLink` and the last breadcrumb show their own text as `title` while it is cut, without a second reading by a screen reader.

Measured in Chromium from 360 to 1280 px with made-up data: every header button is inside the window and can be hit in its middle. From 768 px up the header buttons keep their place and size.

Settings: no setting is added or moved. New tables, migrations: none.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MjhZ99RYEvEDrsjo1z
