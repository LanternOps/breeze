# Shared windows and tab strips

Branch `fix/shared-windows-and-tab-strips`, from `origin/fix/shared-parts-joined-43` (`234560034a`).

| Point | Result | Where |
|---|---|---|
| LK1 a dialog taller than the window | fixed now | `shared/Dialog.tsx`, `ea5a57e2b9`, `092c72ed9b` |
| K1 Tab leaves a window without a control | fixed now | `shared/Dialog.tsx`, `7cb8512ea7` |
| SB24 first focus on "Rows per page" | fixed now | `shared/Dialog.tsx`, `163ac1b085` |
| ST10 focus after "Retry" in a window | fixed now | `shared/states/StateRegion.tsx`, `3a20e33989`, `092c72ed9b` |
| LK2 drawers that do not scroll | fixed now, all five files | `693a742a01`, `c3af13384a` |
| RE1 occurrences of a deliverable | fixed now, same repair as LK2 | `693a742a01` |
| RE14 peripheral policy for reading, episodes of a monitor | fixed now | `c3af13384a` |
| Peripheral policy, text at the border (later message) | same as RE14, no further commit: text 1 px from the edge of the drawer before, 21 px after | `c3af13384a` |
| RE3 tool source window without title | fixed now | `toolSources/ToolSourceForm.tsx`, `41883eaa9d` |
| ST18 "Add source" without title | same as RE3, no further commit. "Publish" of the trust page is not in this package | `41883eaa9d` |
| LK6 row of tabs too long in German and Turkish | fixed now | `shared/OverflowTabs.tsx`, `d8742d1026`, `7d88e21aa5` |
| RN6 "Mehr" outside the window | fixed now, same cause as LK6 | `d8742d1026` |
| WB14 "More" cut in German at 1280 | same as RN6, cause measured below, no further commit | `d8742d1026` |
| WA6 "More" runs off now and then | same cause as RN6, no further commit. The German device page: 23 px over in one of 2 German loads before, in none of 4 after. `/tickets` itself did not show the fault here, before or after | `d8742d1026` |

## Cause of the tab strip points (RN6, LK6, WB14, WA6)

The strip remembers the widths of its tabs. Organization record, 1280 px, German, old state: it measured the English words (8 tabs and "More" need 930 of 976 px), then drew the German ones with the same widths (1015 of 976). A change of the window by 1 px only calculates again with the old widths. The label is now in the key, so a change of language, late words, or a number inside the label measures again. What was left over came from rounding: widths are read in whole pixels, and at an exact edge the strip was up to 0.13 px too long. Half a pixel for each width stays free.

## Numbers from the browser

Chromium. "before" is the base. English and German; the tab strips also in Turkish.

**Windows (LK1).** Can the first and the last control be reached?

| Window | Size | Before: top / bottom of the panel | After |
|---|---|---|---|
| Combine reports | 360x740 | -262 / 1002, cut | reached |
| | 768x450 | -285 / 735, cut | reached |
| | 1024x640 | -190 / 830, cut | reached |
| | 1280x720 | -150 / 870, cut | reached |
| Detection rule editor | 360x740, 768x450, 1024x640 | -51, -110, -15 at the top, cut | reached |
| Change currency | 768x450 | -25 / 475, cut | reached |
| Add tool source | 768x450 | -34 / 484, cut | reached |

German: the same four windows, reached at all four sizes after (measured after only). The other windows of the table in LK1 use the same part with the same classes and were not opened one by one.

**Kinds of callers, same position before and after at all four sizes:** small window, `max-h-[90vh]` with its own scroll, `max-h-[90vh]` and `max-h-[85vh]` with a scrolling body and a footer, `calc(100vh-2rem)`, `calc(100dvh-2rem)`, `alignTop` (short, tall, `my-auto`, `max-h-[90vh]`, `calc(100vh-4rem)`). A window over a window: the upper one scrolls, the lower one does not. Only `max-h-full` changed, see the deviations.

**Input, with a visible scroll bar:** the wheel scrolls over and beside the panel; a click on the bar and a drag of it (also let go beside it) do not close; a click beside the window closes once.

**Drawers (LK2, RE1, RE14)**, 1280x720, end of the last entry: occurrences 3014 before, 704 after; policy 4853 before, 704 after; episodes 2524 before, 694 after; event: last text 633 and buttons 704 after (2339 before). Distance of the text from the edge: occurrences, policy, episodes 1 px before, 21 px after; event 17 px, unchanged. After the change the end was reached at 360, 768, 1024 and 1280 in both languages, for occurrences, policy, event, episodes and "apply a set" with 25 entries.

**Tab strips**, pixels beyond the row, before and after:

| Page | English | German | Turkish |
|---|---|---|---|
| ticketing 768 | -22 / -22 | **25** / -129 | -39 / -39 |
| ticketing 1024 | **0.3** / -30 | **60** / -40 | **93** / -103 |
| ticketing 360 | -57 / -57 | -48 / -48 | **8** / -147 |
| organization 1024 | -6 / -6 | **54** / -147 | -140 / -140 |
| organization 1280 | -45 / -45 | **39** / -84 | **41** / -59 |
| backup, row 656 | -57 / -57 | **9** / -150 | **40** / -70 |
| backup, row 976 | -63 / -63 | **3** / -146 | **34** / -115 |

Backup and the strip of `/c2c` were measured as components, not on their pages: with the made-up session both pages fell back to English. `/c2c` after: nothing beyond the row at 328 to 1136 px; I have no valid number from before.

## Deviations

1. **LK1:** the margin above and below a centred window is 16 px, it was 32. With 32, the two callers with `calc(100vh-2rem)` would get a second scroll bar. Seen only in a window taller than the browser window, and in the callers with `max-h-full`, which gain 16 px at the top and at the bottom when they are full.
2. **K1:** Tab is held only while the focus is in this window. Without that, a window without controls would take the focus from a window on top of it.
3. **SB24:** a field to type in keeps the first focus although something loads beside it (pickers with a search field). `LoadingState` draws nothing for its first 300 ms, so the window also takes the focus when content arrives above the first control within one second, unless the person has pressed or clicked anything.
4. **ST10:** narrower than the repair that was tried: only a dialog or drawer around the region counts, not every element around it. A person who goes to a scrolling part around the region keeps the focus there. The review found this.
5. **RE3 / ST18:** the two texts name different heights; `max-h-full` was taken.
6. Two points have a second commit: `7d88e21aa5` (LK6, one tab too many went into "More" in English) and `092c72ed9b` (after the review).

## Checks

- Web suite, all files: 3690 of 3692 files passed, 63593 tests passed, 12 failed. The 12 are in `monitors/NetworkCheckConversionBanner.test.tsx` (10) and `settings/PartnerSendingDomainTab.test.tsx` (2). They fail in the same way with the base's `Dialog.tsx`, `OverflowTabs.tsx` and `StateRegion.tsx`, so they were red before.
- `npx astro check`: 7206 files, 0 errors, 0 warnings.
- Narrow-window browser suite (360 and 1280 px): 135 of 137 passed. The 2 are the overview of an organization at 360 and at 1280 px: "the page fits now". They fail on the base too, see the lines for others.
- `pnpm pre-pr`: 79 passed, 1 failed, 0 skipped. The one is `golangci-lint`: the header `pcap.h` is missing where this ran. No Go file changed.
- No API file changed, so no API, contract or integration tests were run.
- One reviewer read the difference once. Taken: `relative` on the panel, the narrower ST10, a click also ends the watch of SB24. Not taken: see decision 1.

**Seen red first, for the right reason:** Tab in a window without controls; a click on the scroll bar; the classes of the layer; the first focus with a skeleton, a spinner, a busy part, and with a body that comes later (4); Retry in a dialog and in a drawer (2); the focus on a part around the region (2); the heading of the tool source window; tabs whose words change; the room for rounding. The drawers have numbers from the browser instead of a test.

## To look at in a browser

1. `/reports` with several similar reports of different customers: open "Combine reports" at 1280x720 and scroll to the button. Close it by a click beside it; a click on the scroll bar must not close it.
2. A quote with a customer contact: "Send quote" with the browser at 200 %, English and German.
3. A PAM request that waits for an answer, also one for a script: open it at 1024 and 640 px.
4. An organization with a deliverable that has more than 10 occurrences: Service, press it, mark the last one as delivered.
5. `/backup` with more than five alerts: "See all alerts" with the keyboard. The focus is on the window; the first Tab goes to the first control.
6. AI for Office setup, step 6, with a read that fails: press "Retry" with the keyboard. The focus stays in that step.
7. Settings > Tool sources: "Add source" and "Edit" show their title.
8. An organization, `/backup`, `/settings/ticketing` and `/tickets` (with open tickets, 360 px) in German and Turkish at 1024 and 1280: "More" is whole.
9. A monitor with more than 30 episodes on one device: open its episodes and scroll to the last.
10. A screen reader: what is read when a window opens that is still loading.
11. Safari and Firefox: a long window scrolls. Only Chromium was used here.

## Decisions for the owner

1. **A long window whose first control is at the bottom opens scrolled down to it,** for example a long question with only "Cancel" and "Confirm". Before, its title was cut off and could not be reached at all. Recommendation: give the window the first focus when its first control is below the edge, as SB24 does. Left out because the focus was to stay as it is.
2. **The 16 px margin** (deviation 1). Recommendation: keep it.

## Lines for files of others

- `e2e-tests/narrow-windows/knownTooWide.ts`: take out the line ``[`/organizations/${ID.org}#overview`]: 58,`` in the list for 360 and the line ``[`/organizations/${ID.org}#overview`]: 63,`` in the list for 1280. Both pages fit, on the base too, and the suite is red until the lines are gone.
- `apps/web/DESIGN.md`, Dialogs, Drawers & Menus, at the end of **Dialog**: `A dialog taller than the window scrolls with its layer, 16px from the edges. While its body is still loading, the dialog itself has the first focus.`
- `apps/web/DESIGN.md`, same place, at the end of **Drawer**: ``Its content brings its own scroll and margin: `min-h-0 flex-1 overflow-y-auto px-5 py-4`.``
- `trustCenter/TrustPublishDialog.tsx:94`: the heading of "Publish" (second half of ST18) is still to do.

## Release note

Long windows can be scrolled to their buttons on small screens and with enlarged text. The lists of planned deliverables, device episodes and event details scroll to the end. Rows of tabs fit in every language. With the keyboard, the focus stays where you expect it while a window loads and after "Retry".

## Pull request text

fix(web): windows scroll to their buttons, drawers scroll, and tab strips measure the words they show

## Summary

- The shared `Dialog` scrolls when it is taller than the window, so its buttons can always be reached. Tab stays in a window without controls, and a window whose body is still loading has the first focus itself.
- The drawers of planned deliverables, of a deliverable set, of device episodes, of a peripheral policy and of an event scroll to their end. The tool source window has a title and a margin.
- `OverflowTabs` measures again when the words of its tabs change, so "More" stays inside the page in German and Turkish.
- After "Retry" inside a dialog or drawer, the focus stays in the part that is read again.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** every dialog and every tab strip of the web application

## Type of Change

- [x] Bug fix

## Test plan

- Unit tests for the focus, the scroll bar click and the measuring of the tabs, each seen red first.
- Browser measurements at 360, 768, 1024 and 1280 px in English and German, for each kind of dialog caller.
- The whole web suite. 12 tests in two files fail on the base in the same way.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
