# Handoff: pages fit their window in German

Branch: `fix/pages-fit-in-german`, from `origin/fix/shared-parts-joined-58` (0c48aad60e). No pull request is open.

| Point | State | What |
|---|---|---|
| 1. The same guard for German | fixed now | `NARROW_WINDOWS_LANGUAGE=de-DE` opens every page in German at 360, 768, 1024 and 1280 px. English is the default. The page is only measured once it really speaks the language: it comes alive in English first. |
| 2. What it finds | fixed now | `measureWords.ts`, German only: text that is cut without a tooltip, button text that is higher than its room, a control under something else. |
| 3. Repairs, one commit for each page | fixed now, seven pages | Delivery of alerts, integrations, software, security and details of a device, device groups, jobs. Pages in folders of others are only listed (below). |
| 4. Keep it | fixed now | German at 360 and 1280 px runs in `build-web`, in one step with the English run. It took 129 and 131 s here in two runs (4 workers, 4 processors), so less than three minutes. The time on the CI machine is not measured. |

## Before and after (pixels wider than the window)

| Page | Window | English before | German before | After |
|---|---|---|---|---|
| `/alerts/delivery` | 360 | 222 | 214 | 0 |
| `/alerts/delivery` | 768 / 1024 | not measured | 172 / 26 | 0 |
| `/integrations` | 360 | 98 | 98 | 0 |
| `/integrations` | 768 | not measured | 2 | 0 |
| `/software-inventory` | 360 | 146 | 155 | 0 |
| device, security | 360 | 0 | 70 | 0 |
| device, details | 1024 | not measured | 98 | 0 |

"After" is both languages at 360 px and German at 768 and 1024 px; English is not opened at those two.

Words in German, before: "Weiterleitungsregel hinzufügen" (all four widths), "Neue Eskalationsrichtlinie", "Aus dem Dashboard entfernen", "Schattenlauf für alle umwandelbaren … starten" (all 360 px) stood 4 px over their button; the badge "Prüfung nötig" was cut by 17 px at 768, 1024 and 1280 px. All fit now.

## What stays, in folders of others

Listed in `knownTooWide.ts` with these numbers:

- `W/backup/BackupOverviewContent.tsx:506`, `/backup`: 119 px at 360, 194 at 1024, 108 at 1280. The name of a provider. Suggestion: `min-w-0 [overflow-wrap:anywhere]` on that `span`, `gap-2` on its row.
- `W/tickets/TicketConversation.tsx:67` and `TicketFeed.tsx:309`, a ticket: 198 px at 1024. The author wraps only below `sm`. Suggestion: `min-w-0 [overflow-wrap:anywhere]` in place of `max-sm:[overflow-wrap:anywhere]`.
- `W/billing/quotes/QuoteEditor.tsx` (about line 3048, `quote-live-totals`), a quote: 16 px at 360, German only.
- `W/tickets/ticketRowCells.tsx:39`, the chip of the ticket priority, `/tickets` and the tickets tab of an organization at 360 px: a long priority name is cut (119 and 95 px) and has no tooltip. Suggestion: a `title` with the name.

## Deviations

- German also needs the language in the made-up `GET /users/me`: with a saved person without a language the page clears `breeze.locale` from the browser. The cookie is set too, because the web server draws by it.
- English changed in these places, compared by screenshots before and after unless it says otherwise:
  - channel cards: long names wrap instead of lying over the next card;
  - recovery keys at 360 px: the two buttons go below the heading, each in one line (before, two lines each);
  - escalation policies at 360 px: the button goes below the heading when both do not fit in one line (not compared by screenshot after the last change);
  - jobs at 1280 px: the "Needs review" badge wraps inside its chip;
  - details of a device: a long filter host breaks;
  - long channel, provider and version names break at 360 px.
- On the delivery page two faults that the guard does not measure were repaired as well, in the same commit: the "Everything else" row squeezed its text to a few letters at 360 px in German, and a long escalation policy name ran under "Edit".
- The 768 and 1024 px entries of the list are only checked by a run by hand, not in CI. The list says so.
- Four older tests of the guard itself run in English only; they wait for English words.
- No text in a language file was changed.

## Checks

- Guard, final code: German 360 and 1280 px 139 passed, 4 skipped (the English-only ones); German 768 and 1024 px 136 passed; English 143 passed.
- Web unit tests: 1129 of 1129 chosen files passed (20812 tests, 4 skipped, 1 todo), of 3783 files in `apps/web/src`. Chosen: the six changed folders and every test that reads the source from disk.
- `npx astro check`: 0 errors, 0 warnings in 7303 files.
- `pnpm pre-pr`: 81 of 82 checks passed. `golangci-lint` failed because this machine has no `pcap.h`; no Go file was changed. A first run also found a real fault, which is corrected: the workflow named the Playwright config twice, and `queue-selection.test.mjs` expects it once. Both languages therefore share one step.
- No API test ran: no route or service was changed.
- One reviewer read the difference; five of six findings led to a change. Left: German does not run when English is red.

## Seen red

- Each page before its repair, in the German run, with the numbers above; each repair then failed once more with "fits now, take it out of knownTooWide.ts".
- The test "a word that does not fit is found, and one that does is not": red with the first measure for a cut button that holds words for a screen reader ("cut K" missing) and for a clamped text ("two lines L" too much), green after.

## To look at in a browser

Language German, unless it says otherwise.

1. `/alerts/delivery`, 360 and 1280 px, with a channel name of 50 letters, a routing rule, an "Everything else" rule of the organization's own, and an escalation policy: names wrap inside the cards and nothing lies over the state.
2. The same page in English at 360 px: "Add routing rule" stands beside its text.
3. `/integrations`, 360 px, with a failed connection that has a long name.
4. `/software-inventory`, 360 px, with a title whose version is longer than 40 letters: the chip wraps and the number stays beside it.
5. A Windows device with a stored recovery key, tab Security, 360 px, German and English: both buttons stand in one line each.
6. A device that a network filter with a long host name blocks, tab Details, 1024 px.
7. `/devices/groups`, 360 px, with a group shown on the dashboard.
8. `/jobs`, 1280 px, with a job whose move needs a review: the two words stand inside the badge.

## Decisions for the owner

1. **Should German at 768 and 1024 px run in CI as well?** Recommendation: not now. It would add about 130 s more, and the job would pass the limit of three minutes.
2. **The factors of the reliability score ("Service failures") stand in English on a German page**, because the page shows the `label` of the answer (`W/devices/DeviceReliabilityPanel.tsx:885`). Recommendation: translate by `driver.factor` in a change of its own.

## Lines for files of others

`docs/agents/testing.md`, line 12, at the end of the entry "No page wider than a phone":

> `NARROW_WINDOWS_LANGUAGE=de-DE` in front of the command opens the pages in German, also at 768 and 1024 px, and measures words as well: text that is cut without a tooltip, a button whose lines are higher than its room, a control under something else (`measureWords.ts`). CI runs German at 360 and 1280 px. A word in `shows` that comes from a language file needs its German one in `GERMAN` in `pages.ts`.

Building the web application rewrites `apps/web/public/scripts/SHA256SUMS`: the sum of `uninstall.sh` in the repository is not the one of the file. It was so before this branch, and nothing was changed there.

## Release note

Several pages now fit narrow windows, above all in German: alert delivery, integrations, software, device groups, jobs, and the security and details tabs of a device. Long names wrap, and buttons keep their words inside.

## Pull request text

**fix(web): pages fit their window in German**

Refs #14905

The guard that holds every page inside its window ran in English only, and German words are up to 40 % longer. It now takes a language, and CI also runs it in German at 360 and 1280 px (129 s with four workers on four processors). In German it also finds text that is cut without a tooltip, buttons whose text is higher than their room, and controls that lie under something else.

Seven pages it found are repaired with classes alone: alert delivery, integrations, software, the security and details tabs of a device, device groups and jobs. English changes only where long names or buttons did not fit either.

Pages that are still too wide are listed with exact numbers in `e2e-tests/narrow-windows/knownTooWide.ts`.

Settings: none added or moved.

Tests: the guard in German (four widths) and English, 1129 web test files, `astro check`, `pnpm pre-pr`.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXDnDFEp2GtNaRuKbKU
