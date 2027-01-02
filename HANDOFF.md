# Tab strips on a phone and the last wide pages

Branch `fix/tab-strips-and-last-wide-pages`, from `origin/fix/shared-parts-joined-60`. No pull request is open.

| Point | Result |
|---|---|
| 1 Shade where a strip of tabs goes on | **fixed now** in `OverflowTabs` (so also `/backup`) and `AlertsTabStrip`. Three strips in files of others: lines below |
| 2 Number on a tab | **fixed now**: 3.84:1 before in light mode, at least 4.5:1 now in both themes (test) |
| 3 Ticket at 1024 px; priority chip at 360 px | **fixed now**, both out of `knownTooWide.ts` |
| 4 Gmail card | **fixed now** |
| 5 Factors of the reliability score | **fixed now**, 8 languages |
| 6 Day on which a queued action expires | **fixed now** |
| 7 Column "Hardware" | **fixed now** in German, Italian, Spanish and Portuguese. French "Matériel" and Turkish "Donanım" were right |
| 8 Documentation | **fixed now** |
| 9 Links that are drawn as buttons | **fixed now**. `[role="button"]` was in both selectors already. The German run finds no fault in such a link, so nothing was added to the list |
| 10 Quick filters | **fixed now**. The cause was another one than the brief says, see below |

## What is good to know

- **Point 10.** The strip was 0 px wide: in German at 768 and 1024 px, in English at 640 px. `scroll-padding` alone could not help. What follows the strip now takes a line of its own before the strip gets narrower than its chips or 320 px. The bar did not get higher at any width that was measured, because its right part stood in two lines before. Chrome also does not scroll for a focus on a chip that is half in view, so the strip moves itself.
- **Point 1.** The shade is the background of the strip: it lies under the tabs and takes no press. A fade of the words alone was tried first. In German `/backup` at 360 px it touched one letter, because the edge falls between two tabs.
- **Point 3.** A long name of a priority wraps below `sm` instead of being cut: a finger has no tooltip, and only the row with that name gets higher. The status chip uses the same part and does the same.
- **Point 7.** `hardwareHealth.hardware` is used in one place, `deviceColumns.tsx`.

## Deviations

1. The shared part (`useScrollEdges`, `edgeShade`, `showInStrip`) is exported from `OverflowTabs.tsx`, not from a file of its own, to stay inside "Yours". `ChipStrip` uses the same measure and keeps its own look, a fade with a button.
2. Files next to "Yours" that were changed: `e2e-tests/narrow-windows/narrow-windows.spec.ts` (the test of `measureWords.ts`, three links more) and `translationCoverage.test.ts` (four counts, +1 each).
3. Point 10 has two commits and the review one more. All others have one.
4. `BackupTabStrip.tsx` needed no change, it draws `OverflowTabs`.
5. One chip of `/patches` in German at 360 px (265 px in a strip of 310 px) still reaches 1 to 2 px of its own padding under each button. Its words are free.

## Checks

| Check | Result |
|---|---|
| Narrow-window guard, German, 360, 768, 1024 and 1280 px | 275 passed, 5 skipped (they are English only); 4 were red before |
| Narrow-window guard, English | 144 passed |
| Web tests: the changed folders and every test that reads the source from disk | 1470 of 3810 files ran, 1468 passed. The 2 red ones were `FilterBar.test.tsx`, edited while the run went on, and `DeviceReliabilityPanel.links.test.tsx`, which expected the raw key as the name of a factor. Both are corrected and green |
| Web tests again on the final code: everything with the filter bar, the tab strip or tickets | 307 of 307 files passed, 7433 tests |
| `npx astro check` | 0 errors |
| `pnpm pre-pr` | 81 passed, **1 failed**: `golangci-lint`, because this machine has no `pcap.h`. The branch changes no Go file |

**Seen red first:** the shade (3 tests of `OverflowTabs`, 1 of `AlertsTabStrip`), the contrast (3.84), the factors in German, the word for hardware in 4 languages, the quick filters (6 tests), the guard's own test for links, and the four pages of point 10 in the German run.

**Measured before and after, German:**

| | before | after |
|---|---|---|
| `/tickets/:id`, 1024 px | 198 px too wide (known list) | fits |
| Gmail card, 360 / 768 / 1024 / 1280 px | page 799 / 463 / 399 / 143 px too wide | fits |
| queued action, 1024 px | 222 of 422 px shown | all shown, wraps |
| quick filters of `/tickets`, 640 / 768 / 1024 / 1280 px | 0 / 0 / 0 / 166 px wide | 397 / 445 / 509 / 608 px |

The Gmail card and the queued action were measured with a computer name of 49 letters and an organization name of 69. "Before" was made there by putting the old classes back into the page. The guard has names of 50 and 54 letters. With 49 and 69 letters `/devices`, `/alerts`, `/patches` and the overview of a device fit at all four widths; `/tickets` and a ticket have the rest that is listed under "Lines for files of others". Keyboard and scroll buttons were tried on every chip of `/tickets`, `/devices`, `/alerts` and `/patches`, in German and French, at 360, 768, 1024 and 1280 px.

No API file was changed, so no API, contract or integration tests were run.

**Review:** one reviewer, one round. Five findings were fixed: the search took room from the chips on wide screens, names of authors broke inside a word in a narrow column, a second press while the strip moves, a double click on a chip at the edge, the mark that widens a chip. The sixth is the French word below.

## To look at in a browser

1. A real phone (Safari on iOS too), German, `/backup`: the shade at the right edge, at both edges after a swipe, at the left one at the end. Only Chromium was used here.
2. The same in dark mode, and a strip in a drawer or dialog (the AI chat, the editor of a monitor).
3. `/tickets` at 768 px in German: press the scroll button twice quickly, double-click a chip at the edge, go through the chips with Tab and Shift+Tab.
4. A ticket whose author has a name of 54 letters without a space, with the side panel open at 1024 px.
5. Settings, Ticketing, Email with a connected Gmail mailbox with a long address, on a phone.
6. A device with a queued script that expires, at 1024 px.
7. A device with service failures in the last 30 days, in French: the factors, their tooltips and the event log links.

## Decisions for the owner

1. **Should the shared part move into a file of its own** (`components/shared/scrollEdges.ts`)? Recommended, once the branches are joined: a filter bar that imports from `OverflowTabs` reads oddly.
2. **Should "Accidents" go?** It is what the French panel calls crashes under "top issues" (see below). Recommended: yes, "Plantages".

## Lines for files of others

**`components/automations/AutomationsTabStrip.tsx`** (and the same for the `nav` in `AutomationsPage.tsx`, about line 601, with `tab` in place of `path`):

```tsx
import { useEffect, useRef, useState } from 'react';
import { edgeShade, showInStrip, useScrollEdges } from '../shared/OverflowTabs';
// in the component; also take `i18n` from useTranslation
const navRef = useRef<HTMLElement>(null);
const edges = useScrollEdges(navRef, `${i18n.language}:${flowsEnabled}:${notMoved}`);
useEffect(() => {
  const nav = navRef.current, open = nav?.querySelector('[aria-current="page"]');
  if (nav && open) showInStrip(nav, open, [...nav.children]);
}, [path, flowsEnabled, notMoved, i18n.language]);
// the nav
<nav ref={navRef} className={`flex gap-1 overflow-x-auto border-b text-sm ${edgeShade(edges)}`} …>
```

**`components/devices/networkDevice/settings/NetworkAssetSettingsModal.tsx`**, about line 100: the same with `section` and `aria-current="true"`. From `sm` up it is a column that does not scroll, and the shade goes away by itself.

These three were not tried in a browser.

**`apps/web/DESIGN.md`**
- line 449: `warning-strong` tabular text → `warning-ink` tabular text
- line 288: take out "and tab count badges"
- line 261: after "scroll-fade masks at the edges of scrolling rows" add ", the shade at an edge of a tab strip that has more behind it"

**Wider than the window with an organization name of 69 letters without a space**, which the guard (54 letters) does not see. `/tickets/:id` in German:
- 1024 and 1280 px, 96 px too wide: `components/tickets/TicketDeviceLinkTrust.tsx` about line 51, the text "Bestätigt von …" needs `min-w-0 [overflow-wrap:anywhere]` on its `span`.
- 360 px, 163 px too wide: the chip `ticket-workbench-scope-badge` in the head of the ticket, which has to be allowed to shrink (`min-w-0 max-w-full`).
- `/tickets` at 1280 px, 56 px too wide, only when a technician has a name of 69 letters without a space (`TicketOwner`). Left: it is no point of the brief.

**`locales/fr-FR/devices.json` and `fr-CA/devices.json`**: `deviceReliabilityPanel.issueLabels.crashes` "Accidents" → "Plantages".

**`DeviceReliabilityPanel.tsx`**, seen and left: `windowPhrase` ("in 30d") is English in every language.

**`locales/de-DE/devices.json`**, seen and left: `queuedActions.aUser` gives "Angefordert von ein Benutzer". It should be "einem Benutzer".

## Release note

Tab strips that scroll sideways now show a shade where there are more tabs. Quick filters have room beside the search on every list. Long names fit on tickets and on the Gmail card. The factors of the reliability score are shown in the language of the user.

## Pull request text

**Title:** fix(web): tab strips show that they go on, and the last pages fit in German

Refs #14905

**What changes**

- A strip of tabs that scrolls has a shade at each edge with more behind it. It is the strip's own background, so it takes no press and works in both themes. The open tab stands clear of it.
- Quick filters: the strip was 0 px wide in German on `/tickets` at 768 and 1024 px. It now keeps room for its chips, and the keyboard, a press and the scroll buttons bring a chip into view clear of the buttons.
- A ticket fits at 1024 px, a long priority or status wraps on a phone, the Gmail card keeps its state beside or under the address, and the day on which a queued action expires is shown in full.
- The factors of the reliability score have words in 8 languages. An unknown factor keeps the label of the answer, and the text for the AI chat stays English.
- The column "Hardware" of the device list no longer says "devices" in German, Italian and Spanish.
- The number on a tab is readable in light mode.
- The narrow-window guard measures links that are drawn as buttons, and two entries left its list of known faults. `docs/agents/testing.md` says how to run it in German.

**Tests**

The narrow-window guard is green in English (360 and 1280 px) and in German (360, 768, 1024 and 1280 px). Unit tests cover the shade, the strip of quick filters, the factors and the contrast.

No setting, table, route or permission is changed.

## Round 2

Four points about the quick filters, one commit each, on the same branch. Changed: `ChipStrip.tsx`, `FilterBar.tsx` and `FilterBar.test.tsx` in `components/shared/filter/`. `OverflowTabs.tsx` is as it was.

| Point | Result | Commit |
|---|---|---|
| 1 The bar jumps while a person types | **fixed now**. `FilterBar` keeps the most room that the chips asked for since it was mounted. With no chip left, an empty place holds that room, also as a line of its own | `ec257cc25e` |
| 2 Chips jump away under the pointer | **fixed now**. Their width is measured with the edges: ResizeObserver, resize, web font. A hidden page is not measured, and what was known stays | `ba2588dde9` |
| 3 The timer after a press | **fixed now**. It ends with a scroll button, any focus in the strip, pointer down, touch and wheel | `1270322978` |
| 4 The divider alone behind the search | **fixed now**. It belongs to the chips and goes when they stand under the search | `0d84209731` |

**No loop.** Point 2: the width is taken from the first chip to the last one, and chips do not shrink, so a wider strip gives the same number. Point 4: the 9 px of the divider stay part of the room of the chips when it goes, so it cannot bring them back up. Shown in the browser: the bar of `/tickets` and of `/devices` was set to every width from 380 to 760 px, up and down again, in English and German. After three frames nothing in it changed any more, at any width.

**Measured in the built application**, before = the head of round 1. English and German, 640, 768, 1024 and 1280 px:

| | before | after |
|---|---|---|
| Discovery jobs, height of the bar while six letters are typed and deleted (5, 4, 3, 0 chips), English 768 px | 102, **70**, 102 px | 102 px all the time |
| the same, English 640 px, German 640 and 768 px | 102, **70** with no chip, 102 px | 102 px all the time |
| the same, 1024 and 1280 px | 70 px all the time | the same |
| `/tickets/<id>` and back, first press on a chip, English 1280 px | the chip moves **111 px** to the right, a second click hits the search | 8 px to the left, a second click hits the same chip |
| the same, German 1280 px | 46 px | 8 px to the left |
| the same, English 1024 px | 7 px to the right | 8 px to the left |
| the same, 640 and 768 px, German 1024 px | 0 px | 0 px |
| `/tickets` opened directly, first press | 8 px at most, a second click hits the same chip | the same |
| `/devices`, first press and typing | 0 px, the height stays | the same |
| `/tickets`, chips 30 px wider after the page is open, English 1024 and 1280 px | 30 px too little room, a scroll button | all in view, no button |
| `/tickets` and `/devices`, bar of 380 to 578 px in a window of 1280 px | the divider alone at each width | at none |

- The 8 px that are left come from the check mark of the pressed chip: the chips need 16 px more, and the search gives them.
- The zoom was imitated with another font size of the chips and a resize event. A real zoom of the browser was not tried.
- The bar of the discovery jobs still gets 32 px higher with the first letter and lower with the last one deleted. That is the line with "Clear", at every width, and it was so before round 1. Left.
- Below 640 px the chips have a line of their own, and it still goes when no chip is left. Left: there the bar does not wrap.
- Until `/tickets` comes alive, the server's page does not know the width of the chips, and the search has its smallest width. A press in that moment does nothing yet. Left.

**Seen red first:** 1 test for point 1, 1 for point 2, 5 for point 3 (one for each way to go on), 1 for point 4. Each ran against the commit before it. The one for point 4 was also run with only the new check taken out. Three older expectations got 9 px more, because the divider is part of the room now.

| Check | Result |
|---|---|
| Web tests: each folder that uses the filter bar (45), and every test that reads the source from disk | 2189 of 2189 files passed, 42552 tests, 4 skipped, 1 todo |
| `npx astro check` | 0 errors |
| Narrow-window guard, German | 275 passed, 5 skipped (English only) |
| Narrow-window guard, English | 144 passed |
| `pnpm pre-pr` | 81 passed, **1 failed**: `golangci-lint`, as in round 1 (no `pcap.h` on this machine, no Go file changed) |

Only Chromium was used. **To look at in a browser:** a real zoom (Ctrl and plus) on `/tickets`; on a phone, press a chip at the edge and swipe at once.

When `useScrollEdges` moves to `scrollEdges.ts`, `ChipStrip.tsx` line 6 has to follow. It imports only that one.
