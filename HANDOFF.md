# Settings, tour and frame after the third walk: handoff

Branch `fix/settings-and-frame-third-walk`, from `origin/fix/shared-parts-joined-53`. No pull request is open.

| # | Point | State |
|---|---|---|
| 1 | Inbound email settings: keyboard focus while saving | Fixed now |
| 2 | Site details on a phone | Fixed now |
| 3 | Mac keys named to everybody | Fixed now |
| 4 | Ticket keys on the shortcut card | Fixed now |
| 5 | Label of a key date cut with dots | Fixed now |
| 6 | "Sweep" in the texts of agent schedules | Fixed now |
| 7 | Cut labels: fleet tile, German menu, German ticket search | Fleet tile was fixed already (`2f859064df`, `StatChip` breaks into two lines; measured, nothing cut). Menu and search fixed now |
| 8 | Ticket queue at 360 x 740 | Fixed now |
| 9 | Titles of `/remote` and Quick Support; line with the organization | Titles fixed now. The line is left: it comes from `lib/routeScope.ts`, not from `PageHeader` (lines below) |

## Deviations and what each point does

1. While a save runs the fields and buttons say `aria-disabled` and ignore input; only a missing permission still sets `disabled`. What is sent, and when, is unchanged. Save of the address is also `aria-disabled` when nothing changed.
3. New `lib/keyboard/shortcutKeys.ts`: `modifierKey()` (the head's search uses it) and `useShortcutKeys()` (says Ctrl on the first render, as the server does). Seven texts take `{{keys}}`. The form is the head's: "Cmd+Shift+A", in every language. So the German tour no longer says "Befehl+Umschalt" and the Spanish one no longer "Mayús". The card of the shortcuts and the organization prompt were right already for each computer but write the sign ⌘; I left them.
4. Readers of tickets now see: next, previous, open, back. Hidden: add to the bulk selection, assign to me, reply, internal note, resolve. Only the card changed. On the board `r`, `n` and `e` still open the chosen ticket for a reader, as before.
7. "Disaster Recovery" in German, in the menu, the title of the tab and the heading of the page, so that all three agree (the page itself already said "Disaster Recovery wird geladen" and "DR-Pläne"). Running text of that page and the names in the audit log keep "Notfallwiederherstellung". The search field of the queue says "Nummer oder Betreff". The English placeholder fits at 1280 px and is still cut at 768 and 1024 px (189 px in a field of 152 px); the point named only German.
8. The filters were in the Filters button already. What took the room: the order and "Show merged" under that button, and a list pane of 320 px that also holds the pager. Now both controls are in the drawer of the Filters button on a phone (`foldEnd`, a small new prop of the shared `FilterBar`; no other list uses it), and the pane is at least 80% of the window's height, so the page scrolls. "Show merged" counts in the number on the Filters button while it is on; an order other than the usual one does not. From the review: the bar for several tickets is docked to the bottom of the window on a phone, as the shared `BulkBar` is, because the taller list would have put it below the window.

## Checks

- Web tests: 928 files (every test of the changed folders, and every one of the 245 web test files that read files from disk), of 3760 in `apps/web`. 927 passed, 18,529 tests. One file failed, in one test: `components/backup/backupTexts.test.tsx`, "keeps every tab in the strip and brings the one a link opens into view". It fails in the same way on the base branch, and this branch does not touch it.
- After the fixes from the review: 115 files again (tickets, shared filter, organization record, keyboard), all passed, 2992 tests.
- `npx astro check` in `apps/web`: 7268 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 82 passed, 0 failed, 0 skipped.
- No API, contract or integration tests: no route and no service changed. The Playwright specs in `e2e-tests` were not run; `e2e-tests/pages/TicketsPage.ts` names the order and "Show merged", which on a phone are now in the drawer.
- One reviewer read the difference. Fixed from it: the bar for several tickets, the count of "Show merged", two comments. Not changed: points 1, 3 and 4 under "Decisions", and the sign ⌘ on the card.

## Seen red first

- 1: six new tests failed on the missing `aria-disabled`.
- 2, 5: the missing `min-w-0`, and `truncate` on the label.
- 3: the tour, Help, the header (each on Mac and Windows), the workspace and the seven texts in each of 8 languages named the wrong keys.
- 4: a reader of tickets saw nine rows, not four.
- 6: "tightenOnly" and the others spoke of sweeps in 8 languages.
- 7: the four German texts.
- 8: the order was in the bar, not in the drawer; the later count on the button (1 in place of 2) and the docked bar. The space under the list for that bar was seen in the browser only: the pager could not be scrolled above the bar, now it can.
- 9: both titles lacked the classes of the shared header.

Measured in Chromium with made-up answers, English and German, at 360, 768, 1024 and 1280 px, light and dark at 360 and 1280:

| | Before | After |
|---|---|---|
| Site details at 360, zone `America/North_Dakota/New_Salem` | page 35 px too wide | 0 |
| Key dates, long label | cut at 360, 1024, 1280 | nowhere cut |
| German menu at 1024 and 1280 | "Notfallwiederherstellung" cut | nothing cut |
| German ticket search | 230 px in 200 px (1280), 152 px (768, 1024) | 142 px |
| Ticket rows at 360 x 740, room between list head and pager | 162 px | 434 px |
| Title of `/remote` and Quick Support | 30 px, bold | 20 px, semibold |
| Titles of Breeze AI and Help on a Mac / on Windows | ⌘⇧A for all | Cmd / Ctrl, no hydration error |

## To look at in a browser

1. Settings > Ticketing > Email, as a person who may change it, by keyboard only: switch inbound email on and off, and save the address. The focus stays where it was. Try also with a slow connection. Needs: a partner with inbound email available.
2. The same page with a screen reader: while it saves, the control is read as unavailable.
3. A site with the zone `America/North_Dakota/New_Salem` on a real phone, Details tab: nothing scrolls sideways.
4. The tour as a new person (delete `breeze-onboarding-complete` from local storage) on a Mac and on Windows: the steps for search and Breeze AI name Cmd, or Ctrl.
5. The `?` card as a person with only `tickets:read`: four rows under the queue. Needs: a role without `tickets:write`.
6. The ticket queue on a real phone with 25 or more tickets: scroll the list and the page, open Filters, change the order, turn on "Show merged", close the drawer with Back or Escape. Then select two tickets: the bar stands at the bottom of the window and covers neither the last ticket nor the pager at the end of the page.
7. `/remote` and `/remote/quick-support`, both as a person with Quick Support and as one without.

## Decisions for the owner

1. **Is the order of the tickets behind the Filters button right on a phone?** Recommended: yes; it is changed seldom and cost one row of the list.
2. **The line with the organization on `/remote`.** The registry says that `/remote` is about one device, so no line is shown. Recommended: show it on `/remote` itself (lines below), not on Quick Support, whose sessions belong to the partner and not to one organization.
3. **German names of keys.** Other German texts say "Strg". The head says "Ctrl". Recommended: leave it, and decide once for the head and all texts together.
4. **"Notfallwiederherstellung" in the search of the head.** The German word probably no longer finds the page. Recommended: add the word (line below).

## Lines for files of others

`apps/web/src/lib/routeScope.ts`, before the line `{ pattern: /^\/remote(\/.*)?$/, kind: 'device' },`:

```ts
  // The start page of remote access names no device yet: the devices behind it are of the selected organization.
  { pattern: /^\/remote$/, kind: 'org-or-all' },
```

`apps/web/src/lib/routeScope.test.ts`, before `expect(getRouteScope('/remote/terminal/dev-1')).toBe('device');`:

```ts
    expect(getRouteScope('/remote')).toBe('org-or-all');
    expect(getRouteScope('/remote/quick-support')).toBe('device');
```

`apps/web/src/lib/paletteIndex.ts`, the entry of `/dr`:

```ts
  '/dr': ['dr', 'failover', 'business continuity', 'notfallwiederherstellung'],
```

`apps/docs/src/content/docs/features/ticketing.mdx`, line 150, in place of the sentence "Turn on **Show merged** above the list to see them":

```
Turn on **Show merged** above the list to see them (on a phone, in **Filters**)
```

Seen on the way, not part of the points: in German the filter bar of the ticket queue makes the page 74 px too wide at 768 px and 10 px at 1024 px, before and after this change. The cause is the long "Zusammengeführte anzeigen" in the part of the bar that does not shrink. Browsers keep Ctrl+Shift+N (Cmd+Shift+N) for themselves, so the key named for a new tab of the workspace may never reach the page; I did not try it in a real browser.

## Release note

- Shortcuts are named with the keys of your computer: Cmd on a Mac, Ctrl elsewhere. The shortcut card shows only the ticket shortcuts you can use.
- On a phone the ticket queue shows more tickets; the order and "Show merged" are in Filters. Site details no longer scroll sideways.
- The inbound email settings keep the keyboard focus while they save.
- Remote Access and Quick Support have the same titles as other pages. Long labels of key dates and two German labels are no longer cut.

## Pull request text

fix(web): settings, tour and frame after the third walk

## Summary

- Inbound email settings keep the keyboard focus while a save runs. What is sent, and when, is the same.
- Site details do not widen the page on a phone; the label of a key date breaks into a second line.
- The tour, the header, Help, Breeze AI and the workspace name their shortcuts with the keys of the computer. One function makes the names. Server and browser agree on the first render.
- The shortcut card lists the ticket keys that change a ticket only for those who may change tickets.
- Three texts on the schedules of an AI agent speak of runs, not of sweeps, in all languages.
- German: "Disaster Recovery" in the menu, the tab title and the page heading; a shorter placeholder in the ticket search.
- Ticket queue on a phone: the order and "Show merged" are in the Filters drawer, the list is taller, and the bar for several tickets is docked to the window.
- Remote Access and Quick Support use the shared page header.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** texts and layout of some web pages. The shared `FilterBar` gets one optional prop, `foldEnd`; lists that do not set it are as before.

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests, seen red first
- [x] Web tests of the changed folders and all that read the source, `astro check`. One test of the backup tab strip fails, as it does on the base branch.
- [x] Manual testing: measured in Chromium at 360, 768, 1024 and 1280 px, English and German, both themes, with made-up answers

## Checklist

- [x] Settings: no setting is added or moved; each is configured in as many places as before.
- [x] Pages and lists: shared parts used are `PageHeader`, `FilterBar` and its drawer. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtburuEDXE6D4nzzKbEYn
