# The timesheet in small windows

Branch: `fix/small-windows-timesheet`, from `origin/fix/shared-parts-joined-31`. No pull request is open.

| Point | State |
|---|---|
| 6a. Ticket, organization and note one word wide (768, 200 %, German 1024 and 1280) | fixed now |
| 6b. A long technician name widens the page at 360 | fixed now |
| 6c. "Approved" and the refusal notice stay light in dark mode | fixed now |
| 6d. "Awaiting customer approval" stays light, 10 px text | left: it is in `HeldEntryControls.tsx`, which somebody else has. The lines are below |

## What changed

Only `apps/web/src/components/time/TimesheetPage.tsx` and the new `TimesheetPage.narrow.test.tsx`. No new text, no language file, no API.

- Below `lg`, ticket, organization and note have the full width beside the tick. Work type, marks, figures and actions follow.
- From `lg` the row is side by side as before. The work type starts at 5 rem and grows to its old 8 rem. The middle column has at least 12 rem. If the figures do not fit beside that, they go to a line of their own, on the right.
- The select and the region around it have `max-w-full`. The select alone was not enough: the page stayed 623 px wide.
- "Approved" and "From remote session" and its siblings use `CHIP_TONE`. So does the notice that another sheet was refused.
- Edit, Write off and Delete are 36 px high below `lg` (26 before).

## Measured

Built web app in headless Chromium, before and after. Every answer of the API was made up (the list is under "To look at in a browser"). "200 %" is a window of 640 px at two device pixels for each pixel.

Width of the ticket link, of the width its whole text needs:

| Window | Language | Ordinary entry, before | after | Long entry, before | after |
|---|---|---|---|---|---|
| 360 | en | 122 of 371 | 262 | 122 of 852 | 262 |
| 360 | de | 122 of 371 | 262 | 122 of 852 | 262 |
| 1280 at 200 % | en | 50 of 371 | 371 | 402 of 852 | 542 |
| 1280 at 200 % | de | 371 of 371 | 371 | 402 of 852 | 542 |
| 768 | en | 98 of 371 | 371 | 450 of 852 | 590 |
| 768 | de | 8 of 371 | 371 | 450 of 852 | 590 |
| 1024 | en | 162 of 371 | 192 | 514 of 852 | 514 |
| 1024 | de | 72 of 371 | 371 | 514 of 852 | 514 |
| 1280 | en | 371 of 371 | 371 | 239 of 852 | 239 |
| 1280 | de | 328 of 371 | 328 | 35 of 852 | 770 |

| What | Before | After |
|---|---|---|
| Note of the ordinary entry, 768, German | 64 x 160 px | 409 x 20 px |
| Note of the long entry, 1280, German | 76 x 340 px | 2 lines |
| Width of the page content, 360 (long technician name) | 623 px | 360 px |
| Width of the select, 360 | 607 px | 328 px |
| Height of the week, 768, German | 6182 px | 4509 px |
| Height of the week, 768, English | 5024 px | 4431 px |
| Height of the week, 1024, German | 5506 px | 4404 px |
| Height of the week, 1024, English | 4710 px | 4428 px |
| Height of the week, 1280, German | 3984 px | 3680 px |
| Height of the week, 1280, English | 3181 px | 3189 px |
| Height of the week, 200 %, English | 6112 px | 4465 px |
| Height of the week, 200 %, German | 4612 px | 5527 px |
| Height of the week, 360, English | 7948 px | 8439 px |
| Height of the week, 360, German | 8054 px | 8548 px |
| Contrast of "Approved", light / dark | 4.5 / 4.5 (a light chip in both) | 5.31 / 6.36 |
| Contrast of "From remote session", light / dark | 4.25 / 4.76 | 5.71 / 4.76 |
| "Awaiting customer approval" | 10 px, light in dark mode | the same (6d) |

The page is taller in three cases. At 360 that is the 36 px buttons and the second line. At 200 % in German the figures already stood below the ticket, and now work type and figures do not always fit on one line.

Also seen: a word of 50 letters breaks and no longer leaves its row (216 px over at 360 before, 0 after). The open edit form fits at 360, 768, 1024 and 1280. Tab goes tick, ticket, organization, Edit, Write off, Delete, which is also the order on screen. A person who may not approve has no tick, and the row has the same layout (768 English, 1024 German).

## Deviations

1. At 360, and for long entries below `lg`, the second part of an entry takes more than one line. Everything that belongs there does not fit in 328 px.
2. From `lg` the work type can be 5 to 8 rem wide, depending on its row. The ticks of two rows can then be up to 48 px apart. This follows from "the work type gives way first". At 1280 with ordinary names it is 8 rem everywhere.
3. At 1280 an entry with a mark is 2 px taller, because `CHIP_TONE` has a border. Nothing else changed there for ordinary names.
4. The week buttons (34 px), the select (32 px) and the ticks (20 px) keep their height. The point is about entries, and the tick is a shared part.
5. `max-lg:px-3` on the buttons has no effect in the compact density, whose rule for `.px-2` is `!important`. The height of 36 px stays. Cosmetic.
6. The tests hold the grouping and the colours. They do not hold the widths: jsdom has no layout, and a test would only repeat the classes.

## Checks

All on the last commit of the branch:

- Web tests: 226 of 226 files passed (5306 tests, 1 todo). These are all 11 test files of `components/time` and every web test that reads files from disk (`readFileSync`, `readdirSync` or `import.meta.glob`).
- `npx astro check`: 7053 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 72 passed, 0 failed, 0 skipped.

Not run: API, contract and integration tests, because no route or service changed.

**Seen red first:** all 3 tests of `TimesheetPage.narrow.test.tsx`. The grouping test failed because the group did not exist. The colour tests failed on `bg-green-100 text-green-700` and on `border-amber-200 bg-amber-50 text-amber-800`. The chip "From remote session" comes after "Approved" in the same test, so its own failure was not seen; the browser measured 4.25 for it before.

**Review:** one reviewer read the difference and found no defect. Its four remarks are 6d and deviations 2, 5 and 6. After it, one more change came from the measurements: wide figures go to their own line. The reviewer did not read that change. It was measured at every width, and all checks above ran after it.

## To look at in a browser

Data for all steps: one week with (a) a finished, approved entry with an ordinary ticket, organization and note, (b) an entry that waits for the customer, from a remote session, with a minimum time, a long ticket name, organization, work type and note, (c) an entry whose names are one word of 50 letters, (d) an entry without ticket, work type and note, (e) a running entry; and a technician with a name of about 80 letters. These are the made-up answers of the measurements. Steps 1 to 5 were done here with them in Chromium; they are worth a look with real data.

1. 768 px, German, light and dark: each entry of (a) to (e) shows ticket and note on the full width.
2. 360 px: the page does not scroll sideways, and the select ends at the edge.
3. 1024 px, German: the figures stand below the ticket, on the right.
4. 1280 px, English: entry (a) looks as before.
5. 1280 px at 200 %: as step 1.
6. Not done here: a real tablet with a finger, Edit, Save and Delete on (a), then approve (a) and look where the focus is.
7. Not done here: Safari and Firefox at 768 px.
8. Not done here: a screen reader below `lg`. The work type is read before the ticket, and stands after it on screen.

## Decisions for the owner

1. **May the ticks of two rows be up to 48 px apart between 1024 and about 1280 px?** Recommendation: yes. The other way is a fixed narrow work type for all rows, which also changes the page at 1280.

## Lines for files of others

**`apps/web/src/components/time/HeldEntryControls.tsx`** (6d). Add the import:

```ts
import { CHIP_TONE } from '../shared/chipTones';
```

and replace the `className` of `AwaitingApprovalChip`:

```tsx
className={`rounded-full border px-2 py-0.5 text-xs font-medium ${CHIP_TONE.warning} ${className}`}
```

The chip also stands in `tickets/TicketTimeBilling.tsx`, which gets wider by a few pixels. The `className` that the timesheet hands over has only order and alignment, so nothing collides. A test for it: a held entry in `TimesheetPage.narrow.test.tsx`, with `time-entry-awaiting-approval-te-1` added to the list of the colour test.

**`timesheetShared.tsx`**: nothing to change.

**Documentation**: nothing to change. No page describes the layout of an entry.

## Release note

The timesheet is readable on a tablet, on a phone and with a large zoom: the ticket, the organization and the note of an entry have the full width, and the work type, the figures and the buttons stand below. A long technician name no longer makes the page wider than the screen. The mark "Approved" follows the dark mode.

## Pull request text

**Title:** fix(web): keep the ticket and the note readable on the timesheet in a small window

**Body:**

On a tablet, with a large zoom, or in German up to 1280 px, the work type and the figures of a timesheet entry took the width, and the ticket and the note got the rest: 8 px for the ticket at 768 px in German.

- Below `lg`, ticket, organization and note have the full width. Work type, marks, figures and actions follow below. The buttons are 36 px high there.
- From `lg` the row stays side by side. The work type gives way first, and the figures go to their own line before the middle is narrower than 12 rem. At 1280 px with ordinary names the page looks as before.
- The technician select no longer widens the page (623 px at a window of 360 px before, 360 px now).
- "Approved", the source of an entry and the notice about a refused sheet use the theme's ink colours, so they follow the dark mode.

One DOM for all widths: the focus and keyboard behaviour is unchanged. Measured in Chromium at 360, 768, 1024, 1280 and 1280 at 200 %, in light and dark, and in German.

Settings: none added.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXDgxUiS4pQZ3M75VBM
