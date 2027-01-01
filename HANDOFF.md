# Handoff: one list for the runs of a script and the runs of a device

Branch `fix/one-run-list`. No pull request was opened, as the brief asks.

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/scripts/[id]/executions`, Scripts tab of a device | F11 (C/M): two different tables for the same runs | fixed | `ExecutionHistory` on `ObjectList`, mounted by both; the device cell is `DeviceCell` |
| 2 | Scripts tab of a device | older stop question, focus on Force stop | fixed | one question in `useStopRuns.tsx`, with `startOnCancel` and `executionHistory.actions.stopRules` |
| 3 | both | two details windows with different parts | fixed | one `ExecutionDetails`; each part only where the answer has it |
| 4 | Scripts tab of a device | several runs could not be stopped at once | fixed | the bulk stop of the script page, on both |

No finding was fixed already on `main`, none was left, none needs the API.

## Release note

The history of a script and the Scripts tab of a device now show runs in the same list, with the same menu, details and question before a stop. On a device you can now tick several runs and stop them together.

## Decisions for the owner

Nothing blocks. These were decided the careful way and can be changed:

1. **Stop is in the row menu**, no longer a button on the row. The shared list allows one button on a row, and that is View details. If Stop should be quicker to reach for a run that is going, it could take that place.
2. **A click on a row opens nothing**; View details does. This is how the other shared lists work.
3. **The device list has no sorting and no search.** The server sends the newest 50 without a total, so either would look complete and not be.
4. **A device whose runs were never read keeps the error until Retry.** Before, it tried again every 10 seconds; with the shared error state that made the error and its Retry blink.

## Pull request text

Script runs: one list, one details window and one stop question for scripts and devices

```markdown
## Summary

- The runs of a script (`/scripts/[id]/executions`) and the runs of a device (Scripts tab of a device) are one list, `ExecutionHistory` on the shared `ObjectList`: the device column on the page of a script, the script column on a device. Same status words, times, row menu and details window.
- One question before a stop, on both. It starts on Cancel and says what happens to a run that has started, to one that waits, and to an offline device. Several runs can now be stopped on a device too: one question with the number, one request each, one message that says how many did not stop.
- One details window with every part of a run, each only where the answer has it: parameter values, run context, who decided, when a waiting run expires, output that was removed after its retention, custom fields written.

**Changed on purpose**

- **View details** is a button on the row, as in the other lists; a click on the row no longer opens the window. **Stop** and **Run again** are in the menu of the row.
- The device window reads the record of its run, so a link to a run that is not among the newest 50 opens too. A run of another device is refused with a notice.
- On a device, a background read that failed now says so above the rows. Runs that were never read keep their error until Retry.
- Older runs in "Latest per script" follow the row of their script instead of standing in a table of their own.
- On the page of a script, search, period and sorting still look at the page on screen only, and the sentence that says so stays. The device list offers no sorting or search: it shows the newest 50 and says so.
- While another page or status is read, the rows before stay, dimmed and not selectable, as in the other lists.

**Page type and shared parts** (`docs/agents/ui-coherence.md`, section 6)

- Page types: a list page (runs of a script) and a tab of a record (device). No new page.
- Shared parts: `ObjectList` (table, cards, selection, bulk bar, row menu, pager, columns, states), `DeviceCell`, `EntityLink`, `SearchBox`, `FilterSelect`, `Dialog`, `ConfirmDialog`, `EmptyState`, `MissingValue`, `ReadFailed`, `StateRegion`, `useRead`.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. Removed: two tables, one details window, one search box and the second set of time and duration formatters.
- New nouns in the copy: none.
- `ObjectList` gets four small optional additions: an order of the page on screen only (`sortsPageOnly`), the page sizes a source allows (`pageSizes`), what to draw when a page leaves out every row (`nothingDrawn`), and the order handed to `arrangeRows`. Lists that do not use them are unchanged.

## Linked Issues

Refs #14970, #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the two lists of script runs; stopping and repeating runs from them

## Type of Change

- [x] Refactor with the behavior changes named above

## Testing

- [x] Added new tests
- [x] Existing tests of the two lists adapted to the new controls

- `npx vitest run` over the changed folders (`components/scripts`, `components/devices`, `components/shared`), `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every web test that reads the source from disk (200 files): 809 of 809 files, 14,543 tests passed, 1 todo
- `npx tsc --noEmit -p .` in `apps/web`: 0 errors. `npx astro check`: 0 errors, 0 warnings
- `npx eslint src` in `apps/web`: clean
- `pnpm pre-pr`: 62 passed, 0 failed, 0 skipped

**Not verified**

- No browser run against a real API or a real device. The layout was measured in a browser with made-up answers at 390, 1024 and 1280 px: nothing pushes the page sideways, and the row actions stay visible.
- The Playwright page object (`e2e-tests/pages/ScriptsPage.ts`) is adapted to Stop in the row menu; the specs were not run.
- The whole web suite and the whole API suite are left to CI. Nothing under `apps/api` or `packages/` changed.

Review run: in-session reviewer subagent

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Page type, shared parts and the count of hand-written parts are stated above

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01Pmtbuu7UyFZVUYkNBMZzNN
```

## Where to look in a browser

- `/scripts/<id>/executions` with a few runs, one of them running: View details, then the row menu (Stop, Run again). Tick two running runs, Stop runs: one question with the number.
- The same page with more than 50 runs: type in the search or sort by Exit Code. The sentence says that this looks at the page on screen only. On page 2 choose a status: the list goes to page 1 of that status.
- Device, Scripts tab, "Latest per script": the arrow beside a script opens its older runs below it. "All runs": tick several running runs, Stop runs.
- Stop one run on a device: the question starts on Cancel and says what happens to a run that waits and to an offline device.
- View details of a run with parameter values on both pages: the same window.
- `/devices/<id>#scripts/<run id>` with a run older than the newest 50: its window opens. With a run of another device: a notice, no window.
- 390, 1024 and 1280 px wide.

## Asked for, and where it stands

- Record of what each list showed and asked for, green on the old code: done, `scripts/runLists.today.test.tsx` (22 tests, first commit of the branch).
- One list, one window, one question, bulk stop on the device: done.
- Links to one run, also when it is not among the rows: done, on both pages.
- The sentence about the page on screen stays true: done.
- View switch of the tab stays, in the address as it was: done.
- Every request of the device tab keeps the organization of the device: done, tested.
- Strings in 8 locales, unused ones removed: done.
- Docs: `features/scripts.mdx` and `scripts/stopping-a-running-script.mdx` changed. The first also said that a run past its delivery deadline reads "Expired"; it reads "Failed".
- Pull request: text above, not opened.

## Changed on purpose

Beside the list in the pull request text:

- The ring around the linked row on a device is gone: it was only to be seen behind the open window.
- On a device a run that never started shows "Requested ..." instead of a start, and a duration counts from the start, as on the page of a script.
- "Today" and "yesterday" are judged in the time zone that is shown.
- Rows can be shown in 10, 25, 50 or 100 on the page of a script, and the list writes its page size to the address. Columns can be chosen on both.
- Ticks go when the page or the filter changes.
- When the script cannot be read for Run again, the message is the translated one instead of the raw text of the error.
- Polling asks once at a time: the next wait starts when the answer is there. A read that fell due in a hidden tab is made on return.

## Deviations from the brief

- Files outside the "Yours" list, each with a small change: `shared/list/ObjectList.tsx` (four optional additions), `devices/DeviceDetails.tsx` (hands over the device name), `lib/deviceScriptsLink.ts` (ignores list keys behind the tab's own hash), two import lines in `ScriptProposalDetail.tsx` and `ScriptTestRunner.tsx`, guard lists, two docs pages, the Playwright page object.
- The code of the list was split into new files in `components/scripts`: `scriptRun.ts`, `scriptRunColumns.tsx`, `scriptRunsLook.ts`, `useOpenRun.ts`, `useScriptRuns.ts`, `useStopRuns.tsx`.

## For the next waves

- A third list of script runs should mount `ExecutionHistory` with `listOf`, and take `useStopRuns` and `useOpenRun`.
- `ObjectList` can now order only the page on screen (`sortsPageOnly`). Use it only beside a sentence that says so.
- Put a status filter of a page into the list's `filterState`, and read it in `toServerQuery`. Read from outside the list, it joins the new status to the old page number in one wrong request.
- `scripts/runListKit.tsx` has helpers for tests of these lists.
- In the output part of the details window a copy button stands inside the button that folds the part. It was so before; not changed here.

## Review

Review run: in-session reviewer subagent, one round. Seven findings, all fixed:

1. After a stop or a start, a list that could not be read was asked for again at once, without end. It now waits for the poll.
2. Five removed texts were still in the baseline of texts.
3. Run again on two scripts in quick succession could open the dialog of the first. The last one chosen wins.
4. Refresh on a device did not show that it works.
5. The error of a device list that was never read blinked with every poll.
6. and 7. Two tests about the order of answers did not overlap the reads. Replaced by one that does, on both pages.

## Checks

- `npx vitest run` over the changed folders (`components/scripts`, `components/devices`, `components/shared`), `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every web test that reads the source from disk (200 files): 809 of 809 files, 14,543 tests passed, 1 todo
- `npx tsc --noEmit -p .` in `apps/web`: 0 errors. `npx astro check`: 0 errors, 0 warnings
- `npx eslint src` in `apps/web`: clean
- `pnpm pre-pr`: 62 passed, 0 failed, 0 skipped
- Server drawing of both lists (`runLists.ssr.test.tsx`, no window): 2 passed
- Layout in a browser with made-up answers, 390, 1024 and 1280 px, page, both device views and the window: page width equals the window width, no row action outside

**Seen red first**

- The new list tests on the old code: 24 of 25 failed for lack of the shared list. With the old controls put in, 9 failed for the exact reasons (older question, no checkboxes, no parameters, no expiry, no notice for a part that could not be read).
- After the review: five tests, among them the endless reads (the test ran into its time limit), Refresh without a sign, the blinking error and the wrong run dialog.
- Found by older tests while they were adapted: page 2 of a new status was asked for before page 1, "none" was said of a filter still being read, and runs without a name were put into one row. All fixed.

**Refused calls:** none.

**Not verified**

- No run against a real API, a real device or a real agent.
- Playwright specs: adapted, not run.
- Whole web suite and whole API suite: left to CI. No API file changed, so no API checks were run beyond `pre-pr`.

**Pull request:** none, because the brief asks for the branch and this file only.

**Private notes for the orchestrator:** none.
