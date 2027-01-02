| Point | Result |
|---|---|
| 1. Pagers drawn by hand lose the focus | **fixed now** (`8bdac7a3a7`) |
| 2. The export of the change history is not read out | **fixed now** (`da739305f9`) |
| 3. Long mail addresses | **fixed now** (`8aa56c8ae6`) |
| 4. "End maintenance" is red | **fixed now** (`ebd4a18ea8`) |
| 5. The run window goes on with groups that are gone | **fixed now** (`c84492785b`, and `8551cdecf1` after the review) |
| 6. Contrast of "Resolve" | **fixed now** (`1c1ed79d96`), with another class than suggested |
| 7. A refused Save of an occurrence loses the focus | **fixed now** (`acf711c447`) |

No point was fixed already and none was left out.

Branch `fix/pagers-export-and-run-window`, last commit `268e412415`, from `origin/fix/shared-parts-joined-60` (`498b778c33`). No pull request is open.

## What each point does now

1. One small part, `W/shared/pagerButton.ts` (`pagerButton(off, press)` and `PAGER_BUTTON_OFF`), serves all six files.
2. A `role="status"` region is in the page from the start. It says that the export is being made, and then how many rows the file holds. The rows are counted in the file itself, without its head and without the last `INCOMPLETE:` line. **A failure is said by the error toast alone**; the region is then empty, so it is said once. A second press while an export is made does nothing.
3. Both places use `MailAddress`.
4. One entry in `confirmFor`. The question still comes.
5. A press on Execute or Schedule… with groups chosen reads the list, the count and the members again. The button that was pressed waits with the focus on it (`aria-busy`, `aria-disabled`).
   - Then the question opens with the names and the number of now.
   - When the list or the count cannot be read, the question says: "The selected groups could not be read again and may have changed. The server decides which devices the script runs on." The run can still be sent.
   - A group that is gone is taken out of the choice and named, whether the new list lacks it or the server refuses it (`GROUP_NOT_FOUND`, before the question or at the run). No question opens with that press; the next press asks about what is left.
   - Another choice, another organization or closing the window during the read ends the press, and a late answer opens nothing.
6. Resolve is `bg-success-ink text-success-foreground`.
7. After a refusal the focus is in the first field and the form is scrolled into view. When the person has gone to another control meanwhile, the focus stays there. The test that said something untrue is now split in two: "typing leaves the focus where it is", and refused saves from three starting points.

## Deviations

- **Point 1.** `DeviceEventLogViewer` and `PsaAlertTicketingActivity` took the whole pager off the page while another page was read, so the focus was lost on every press, not only the last. Both now keep it while a page of the same list is read. Three pagers went from 40 % to 50 % opacity, as the classes in the brief say.
- **Point 1, what is left.** When reading a page *fails*, `DeviceLogsTab`, `DeviceEventLogViewer` and `PsaAlertTicketingActivity` still replace the pager with the error, as before, and the focus is lost there.
- **Point 3.** `MailAddress` breaks before the `@`, not at the dots. I did not change that shared part (see "Lines for files of others"). Around it stands `wrap-anywhere`, not `break-words`: in these tables `break-words` would make the column as wide as the longest part.
- **Point 4.** The action is no longer sorted with the red ones in the bulk menu; it stands next to Wake.
- **Point 5.** Schedule… has no question of its own: it opens the flow editor. When its read fails, a warning toast with the same sentence says so and the hand-over goes on.
- **Point 5.** The question takes no press in its first half second, so that a second press made out of impatience does not start a run nobody has read about. A read without an answer stops being waited for after 10 seconds.
- **Point 5.** `W/scripts/GroupTargetPicker.tsx` and `L/lib/scriptExecute.ts` changed too: the first is the list of this window, the second words its refusals. The sentence "Reload the list and try again" is now "Check the selected groups and try again"; it is left only for a refusal that names no group.
- **Point 6.** `text-success-foreground` on `bg-success` fixes dark mode only (light stays at 3.85).
- There are nine commits, not seven: the findings of the review on point 5 (`8551cdecf1`) and a correction to point 1 (`268e412415`, see Checks) have their own.

## Checks

- **Web tests:** 1,695 files of 3,811 ran: every test of each changed folder (and of all of `L/lib`), and all 260 that read the source from disk. 1,694 passed and 1 failed (30,971 tests passed, 1 failed, 1 todo). The one failure was mine: point 1 had changed the order of the parameters in the address of a device's activities (`deviceTabFilters.address.test.tsx`). I put the order back and left the test as it is. Then the 17 files that use that list ran: 17 passed, 286 tests. The other files did not run again after that two-line change.
- **`npx astro check`:** 0 errors, 0 warnings. It ran again on the last commit as a part of `pnpm pre-pr`.
- **`pnpm pre-pr`** on the last commit: 81 passed, 1 failed. The failure was `golangci-lint`, which could not build because a C header (`pcap.h`) was not installed. With it installed the same command says 0 issues. This branch changes no Go file.
- **API tests, contract tests, integration tests:** not run. No route, service, table or migration changed.
- **Review:** one reviewer, one round. It found five things, all in point 5, and all five are fixed.

### Seen red first, for the right reason

| Point | Red | Why |
|---|---|---|
| 1 | 11 | no `aria-disabled`, focus lost |
| 2 | 5 | no region; two requests for two presses |
| 3 | 2 | no break before the `@` |
| 4 | 2 | `destructive` |
| 5 | 14, then 5 after the review | question with old names and number, no waiting, group not taken out; then: press taken at once, endless wait, choice overwritten, button switched off |
| 6 | 1 (light mode) | 3.85 with the class that was suggested; with the old white text dark mode is too low too |
| 7 | 3 | focus on the window, not in the field |

Two tests of point 5 ("an answer that arrives after another choice opens no question") were green on the old code, which did not read at all. I saw them red by taking out the line that ends the press.

### Measured in a real browser

Chromium, the real components with made-up answers, at 360, 768, 1024 and 1280 px, with a computer name of 49 letters and an organization name of 69. Before = `498b778c33`. No view was wider than the screen, before or after.

| What | Before | After |
|---|---|---|
| Focus after the last "Next" by keyboard (`TicketFocusStrip`, `WakeStatusPanel`, `DeviceLogsTab`) | on the page body | on the button |
| Look of that button | opacity 0.4 / 0.5 / 0.4 | 0.5, `not-allowed`, same size |
| Focus after a refused Save | the window | the first field, form in view |
| Resolve, light / dark | 3.85 / 2.90 | 6.57 / 6.98 |
| Mail address of 62 letters, portal users at 1024 px | `…example.c` + `om` | breaks before the `@` |
| The same, created contacts at 360 px | 18 short lines | 18 short lines; the table scrolls sideways as before |
| Run window: waiting, question, group gone, failed read | – | focus stays on the button, all texts in view, a double click starts no run |

The other three pagers and the real "End maintenance" question were not opened in a browser.

## To look at in a browser

1. **Event log of a device**, more than one page of entries: go through the pages with Enter on "Next". The focus stays on it on every page and on the last one.
2. **PSA: activity of alert tickets**, a connection with more than one page: the same.
3. **Vendor updates of a device**, more than one page: the same.
4. **Tickets, focus view**, the last ticket of a page: "Next" is dimmed, keeps the focus and still shows its reason as a tooltip.
5. **Change history**, with a screen reader: Export Logs says that the export is being made and then the number of rows. With the API stopped: one error toast, nothing else.
6. **Devices, two devices in maintenance**: tick both, End maintenance. The button in the question has the look of Wake. Also look at its place in the "More" menu.
7. **Run window**, two device groups: tick both, delete one in another tab, press Execute. The window names it and keeps the other one ticked. Press again: the question is about one group.
8. **Run window, Schedule…** with Flows on and the same two groups: the same, and the next press opens the editor with one group.
9. **Run window**, question open: delete the group in another tab, then Confirm Execute. The server refuses it; the window names it and it leaves the list.
10. **An occurrence of a deliverable that needs evidence**: Deliver and Save without any. The focus is in the note, and the error is in view on a phone too.

## Decisions for the owner

1. **Make `--success` darker in light mode?** White text on it has 3.85. Resolve is fixed on its own; one other place uses `bg-success` with `text-success-foreground`. *Recommendation:* yes, in a change of its own, as it touches every green surface.
2. **Let `MailAddress` break at dots too?** *Recommendation:* yes, in that shared part, so that every caller gains.
3. **Keep the pager when a page cannot be read** (the three files under point 1)? *Recommendation:* yes, as a small follow-up.

## Lines for files of others

- `W/shared/MailAddress.tsx`: to break at dots, put a `<wbr>` before each `.` as well as before the `@`.
- `D/features/scripts.mdx`, "Running on device groups", after "The confirmation names the groups you chose, each with its organization.":
  > Breeze reads the groups again when you click **Execute** or **Schedule…**, so the confirmation counts the devices that are in them at that moment. A group that was deleted meanwhile is taken out of your selection, and the dialog names it; click again to go on with the others. If the groups can't be read again, the confirmation says so, and the server decides which devices the script runs on.

## Release note

- Next and Previous keep the keyboard focus on the last and first page of device logs, event logs, vendor updates, wake status, PSA alert activity and the ticket focus view.
- Exporting the change history tells screen readers that the export is being made and how many rows it holds.
- Running or scheduling a script on device groups reads the groups again before it goes on. Groups that were deleted meanwhile are named and taken out of the selection.
- **End maintenance** is no longer shown as a red, removing action.
- **Resolve** on a ticket is easier to read, and long email addresses break at the @ first.
- When saving an occurrence of a deliverable is refused, the form stays in view with the focus in its first field.

## Pull request text

**fix(web): pagers keep the focus, the export is read out, the run window reads its groups again**

Refs #14905

- Pagers drawn by hand use `aria-disabled` with a guard (`shared/pagerButton.ts`), so the button keeps the focus on the last page. The event log and the PSA activity keep their pager while another page is read.
- The change history has a status region that says that the export is being made and how many rows it holds. A failure is said by the toast.
- Long mail addresses in the portal users and the created contacts use `MailAddress`.
- "End maintenance" has the look of "Wake"; red stays for what removes.
- The run window reads the chosen device groups again before Execute and Schedule…, and the button waits for it. The question counts and names what is there now, or says that the read failed. A group that is gone is taken out of the choice and named. New words in 8 languages.
- "Resolve" in the ticket composer has a contrast of 6.57 in light and 6.98 in dark mode (before: 3.85 and 2.90).
- A refused Save of an occurrence puts the focus in the first field of the form and the form in view.

**Tests.** 1,695 web test files, among them every test of the changed folders and all that read the source from disk; `astro check` and `pnpm pre-pr`. Measured in Chromium at 360, 768, 1024 and 1280 px before and after.

**Settings.** No setting is added. **Migrations.** None. **API.** Not changed.
