# Handoff: ticks and windows that were still written by hand use the shared parts

Branch: `fix/shared-selection-and-windows`. **No pull request was opened**, as the brief asks; title and text are under "Pull request text".

## Findings

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Custom field import, definitions (`CustomFieldDefinitionImportStep`) | 1, ticks of its own | fixed | one tick for all fields that can be imported, Shift |
| 1 | Custom field import, values (`CustomFieldValueImportStep`) | 1, ticks of its own | fixed | the tick for all covers only rows whose device was found without help, as before |
| 1 | Device, disk clean-up (`filesystem/CleanupPanel`) | 1, ticks of its own | fixed | limit of 200 files kept |
| 1 | Device, system clean-up (`filesystem/SystemCleanupPanel`) | 1, ticks of its own | fixed | the question now also names the actions |
| 1 | Fleet, fix picker (`FixPickerModal`) | 1, ticks of its own | fixed | every device starts ticked, as before |
| 1 | Discovery, network changes (`NetworkChangesPanel`) | 1, ticks of its own | fixed | also a tick for all above the cards of a phone |
| 1 | Scripts, export (`ScriptBundleImport`) | 1, ticks of its own | fixed | more than 200 is still refused with the same message |
| 1 | Script tags (`ScriptTagManager`) | 1, ticks of its own | fixed | no page shows this component |
| 1 | Timesheet (`TimesheetPage`) | 1, ticks of its own | fixed | tick for the week and for a day kept, Shift added |
| 1 | AI agents, Wisp trust (`WispTrustSection`) | 1, ticks of its own | fixed | one tick for each kind of fix, limit of 50 kept |
| 2 | Custom field import (`RmmCustomFieldImport`) | 2, window drawn by hand | fixed | asks before a loaded file is lost |
| 2 | Jobs, run history (`AutomationRunHistory`) | 2, window drawn by hand | fixed | also used by the automation tab of a configuration policy |
| 2 | Jobs, delete (`AutomationsPage`) | 2, window drawn by hand | fixed | names the job |
| 2 | Script categories (`ScriptCategoryTree`) | 2, windows drawn by hand | fixed | rename and new ask before typed text is lost; no page shows this component |
| 2 | Script tags (`ScriptTagManager`) | 2, window drawn by hand | fixed | names the tag and its number of scripts |
| 2 | Discovery, topology map (`NetworkTopologyMap`) | 2, `fixed inset-0` | left | its line stays in the baseline, see "Left" |

Nothing was fixed already, and nothing needs the API.

### Left

`components/discovery/NetworkTopologyMap.tsx`: what the guard finds is the full-screen mode of the map, not a window over the page. The shared `Dialog` is at most `5xl` wide and draws its content elsewhere in the document, so the map would be built again and lose its position and zoom. Escape already leaves the full screen.

## What was asked for, and where it stands

- Shared ticks in ten files: done. Ten lines fewer in `no-new-handwritten-selection.txt`.
- Shared windows in six files: five done, one left. Five lines fewer in `no-fixed-inset-overlay.txt`.
- Guards seen red first: done. With the lines out and the old code, both guards failed and named exactly these files.
- What is sent, written down as tests before the change: done for each of the ten files. The tests of what is sent passed on the old code.
- Number in the question, ticked rows and ids in the request are the same rows, for both clean-up panels and the fix picker: done; one helper in each test compares the three.
- One commit for each folder: done, then follow-up commits for the review (see "Deviations").
- One reviewer subagent: done. No pull request: none opened.

### Rows that the old code counted or kept although they could not be seen

- No file was found where the old code **sent** a row that had left the list.
- Fix picker: a device that left the finding while the picker was open was not sent, but it was still counted in the number and the question. Now it is neither.
- Fix picker: devices that the chosen script cannot run on keep an unseen tick, so that they are ticked again for another fix. That stays. New: when the tick for all takes every tick away, the unseen ones go too.
- Network changes: a tick stayed when the filter changed. Now a changed filter clears the ticks, as the shared rule says.

## Deviations

- **About 3,400 changed lines without locale files** (2,485 added, 897 removed; about half are tests), more than the 2,500 of the brief. I saw the total only after the last folder was converted. Nothing was left out for it.
- More than one commit for some folders: the first ones convert, the later ones are fixes from the review and from `astro check`.
- New small shared file `components/shared/list/rowSelection.ts` (the hook in the form that the shared boxes take, with an optional limit), and three optional properties on `SelectPageBox`: `label`, `hideLabel`, `disabled`. `SelectPageBox` also sets its mixed state after every render; before, a press that a limit cut short left an empty-looking box.
- Files outside the list that had to change: `CustomFieldImportPreviewTable.tsx` (draws the rows of the value step), `DeviceFilesystemTab.tsx` (system clean-up starts anew for another device), `AutomationList.tsx` (focus goes back to the menu button), `humanizedKeyBaseline.json` (three removed keys).
- Network changes still sends its requests as before, with messages inside the panel, and not through `runAction`: a part that fails is told there next to what worked. The same holds for the script tags and categories.
- The timesheet tick is now named "Select <entry>" and no longer "Select entry <entry>".
- Docs: one sentence on the clean-up panel in `features/filesystem-analysis.mdx`.

## Review summary

Review run: in-session reviewer subagent. It read the diff and ran nothing. It found no request that carries a row the person does not see ticked. Fixed after it, each with a test that failed first:

1. The tick for all looked empty after a press that a limit cut short, though 200 files were ticked.
2. The fix picker could be closed, or stepped back, while the fix was being sent; the answer was lost.
3. Browser Back did not ask while the rest of a value import was sent again, or after its mapping changed.
4. A late preview could replace the preview of another file, in both import steps.
5. Fix picker: unseen ticks came back after all ticks were taken away, and the number read aloud was not the number shown.
6. The question about cancelling a run could be closed during the request, so the list of what could not be stopped was lost.
7. System clean-up kept its ticks if the page changed to another device without loading anew.
8. The tick for all in system clean-up looked empty while the actions ran.
9. Three languages quoted another "Select all" than the one shown.

Not changed: ticks made in the timesheet while an approval is running are dropped by the read that follows, as before.

`astro check` found one fault that the tests had missed: a deleted timesheet entry showed an error after it was deleted. Fixed, with a test that failed first.

## Checks

All from `apps/web` unless said otherwise. `origin/main` was fetched again before the last push; the branch already held all of it, so there was nothing to merge.

| check | result |
|---|---|
| folders changed: `fleet`, `discovery`, `scripts`, `time`, `aiAgents`, `automations`, the automation tab of configuration policies, with `src/locales` | 220 files, 4,566 tests passed |
| folder changed: `devices` | 427 files, 7,410 tests passed |
| `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 228 of 229 files passed, 1 failed: the list of short texts named three removed keys. Fixed, and `src/locales` passed in the first row |
| every web test that reads the source from disk | 200 of 200 files ran, 199 passed, the same 1 failed and was fixed |
| `astro check` | 0 errors |
| lint, contracts and type checks: `pnpm pre-pr`, complete, after the last code change | 62 passed, 0 failed, 0 skipped |
| docs search for renamed controls | none wrong; one sentence added |

### Seen red

- Both guards on the old code, with the lines taken out.
- Before the change, in each converted file: no tick for all or no mixed state, no range with Shift, no dialog, no focus back, no question before typed text was lost.
- Every test written for the review findings above.
- After the change, once: `humanizedKeyRegression.test.ts`, because its list still named three removed keys. Fixed.

### Refused calls

None for this work. No GitHub API call was needed.

## Not verified

- Nothing was looked at in a browser. Layout at 390, 1024 and 1280 px was not measured.
- Playwright specs were not run. A search found none that uses a control renamed here; the test ids of the custom field import page object are unchanged.
- The whole web suite was not run; it is left to CI. API suites: not run, nothing was changed there.
- The translations were written here and not read by a native speaker.

## What to look at in a browser

1. **Device > Filesystem > clean-up**, with more than 200 candidates: tick one file, press the tick for all. Expected: 200 ticked, the box shows the mixed state, the question names the same number. Then tick one, hold Shift and tick another.
2. **Device > Filesystem > system clean-up**: tick two actions, press run. Expected: the question lists the two names. At 390 px the list scrolls and the buttons stay visible.
3. **Fleet finding > fix picker**, finding with devices of two systems: choose a script for one system. Expected: the others are grey and not counted. Press the tick for all until it is empty, go back, choose restart: none is ticked.
4. **Discovery > Changes** at 390 px and 1280 px: tick for all above the cards and in the header. Change the filter: the ticks go.
5. **Custom field import**: load a file, press Escape. Expected: a question; the file stays when it is answered with no. The same with the browser's Back.
6. **Scripts > export**: tick for all, then untick one; the number on the button follows.
7. **Timesheet** as an approver: tick an entry on Monday, Shift and tick one on Wednesday. Expected: running and approved entries between them stay unticked.
8. **AI agents > Wisp trust** with paused fixes of two kinds: each kind has its own tick for all.
9. **Jobs > menu of a job > Run history and Delete**: Escape closes, and the focus is on the menu button again. Also the run history in the automation tab of a configuration policy.

## For the next waves

- `listRowSelection` with `SelectPageBox` and `SelectRowBox` is the short way for a list that draws its own rows; pass `limit` where an action takes only so many.
- `presentIds` must hold the rows that can still be ticked, not all rows, where a row can become impossible to tick: the hook does not untick such a row by itself.
- `ConfirmDialog` calls `onClose` on Escape also while `isLoading` is set. A caller that must stay open has to ignore it.
- A menu item that opens a window should focus the menu button first, or the focus is lost when the window closes.
- `components/time/UnapprovedEntries.tsx` still has ticks of its own through `SelectAll` in `timesheetShared.tsx`. The guard does not list it, and it was not in this brief.

## Decisions for the owner

1. `ScriptTagManager` and `ScriptCategoryTree` are exported but no page shows them. Delete them, or finish them? As they are, a deletion changes only the page and not the server, although the question says more, and a refused request is not reported.
2. A person who cannot approve time still sees a tick on each timesheet entry, and the bar with Approve. The server answers with a refusal that is shown. Should the ticks be hidden for them? Left as it was.
3. Is it right that taking all ticks away in the fix picker also drops the unseen ticks? I chose the careful way: fewer devices, never more.
4. The topology map: keep its line in the baseline, or let the guard know a full-screen mode?

## Release note

Lists with ticks in the device clean-up, the fleet fix picker, network changes, script export, custom field import, timesheets and Wisp's paused fixes now have one tick for all rows, and Shift ticks a range. The run history and the delete question of jobs and the custom field import close with Escape, and the import asks before a loaded file is lost.

## Pull request text

fix(web): ticks and windows that were still written by hand use the shared parts

````markdown
## Summary

**Ticks.** Ten lists that kept a selection of their own now use `useListSelection`: custom field import (definitions and values), disk clean-up, system clean-up, the fleet fix picker, network changes, script export, script tags, the timesheet and Wisp's paused fixes. Each has one tick for all rows that can be ticked, with its mixed state, and Shift for a range. The limits stay (200 files, 50 attempts).

**Windows.** The custom field import, the run history and the delete question of jobs, and the windows of script categories and tags use `Dialog` or `ConfirmDialog`. Escape closes them, the focus goes in and comes back, and typed text or a loaded file is asked about before it is lost.

**What is sent.** For each list, tests written first and green on the old code say which ids an action sends. For both clean-up panels and the fix picker the number in the question, the ticked rows and the ids in the request are compared in one helper.

Also:
- The fix picker stays open until the server has answered.
- A late preview no longer replaces the one of another file in the custom field import.
- The question about cancelling a run stays until the answer is there.
- A new small helper, `components/shared/list/rowSelection.ts`, gives the hook to the shared boxes, with an optional limit.

Left: the full-screen mode of the topology map keeps its line in the baseline. It is not a window over the page, and the shared dialog would build the map again.

## Linked Issues

Refs #14941, #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the lists and windows named above, on the web only. The clean-up panels delete files and the fix picker starts scripts, so their requests have tests of their own.

## Type of Change

- [x] Bug fix
- [ ] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [ ] Existing tests pass (`pnpm test` / `make test`): the changed folders and the shared ones, see below; the whole suite is left to CI
- [x] Added new tests
- [ ] Manual testing

- Changed folders: `npx vitest run` on `fleet`, `discovery`, `scripts`, `time`, `aiAgents`, `automations` and `src/locales`: 220 files, 4,566 tests passed. `devices`: 427 files, 7,410 tests passed.
- `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n` and all 200 web tests that read the source from disk: passed, after three removed keys were taken out of `humanizedKeyBaseline.json`.
- `pnpm pre-pr`: 62 passed, 0 failed. `astro check`: 0 errors.
- Both guards were seen to fail with the lines taken out of the baselines and the old code. 15 lines fewer in the baselines.
- Review run: in-session reviewer subagent. Its findings were fixed, each with a test that failed first.

## Not verified

- Not looked at in a browser; layout at 390, 1024 and 1280 px not measured.
- Playwright specs not run; none was found that uses a renamed control.
- The whole web suite and all API suites are left to CI.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] If this PR adds or changes a page, list, table, filter, tab strip or overlay in `apps/web`: lists, clean-up panels and dialogs on existing pages; shared parts `useListSelection`, `SelectPageBox`, `SelectRowBox`, `Dialog`, `ConfirmDialog`; hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MgwcQidiW3SMrhKra7
````

## Round 2

Branch: `fix/shared-selection-and-windows`, five more commits. `main` was not merged, and no pull request was opened.

| point | page | result | what changed | seen red first |
|---|---|---|---|---|
| 1 | Import of definitions | fixed | A change of the owner, the organization or the source throws the preview and its ticks away; an answer under way is dropped. So does a name or type changed while a preview is under way. The owner cannot be changed while an import is written. | 7 tests: three changes after the preview, four during it |
| 2 | Import of values | fixed | The preview remembers what it was made with. When that differs, Import is off and the line above it says why. Going back to the former choice turns it on again. Also for the two options beside the date format (replace set values, replace warranty data), because the preview depends on them. | 10 tests: five changes after the preview, five during it |
| 3 | Import of values, rows that are done | fixed | A row with a result is grey and says why, for one tick, Shift and the tick for all, until the next preview. | 1 test |
| 4 | Fix picker, late failure | fixed | Same guard as on success. The failure itself is still reported. Each finding gets a picker of its own on the page, so that the guard also holds when another one is open. | 2 tests in the picker, 1 on the page |
| 5 | Network changes | fixed | Until the answer is there: no ticks, and Acknowledge Selected, Ack and Link are off. Details still opens. | 1 test |
| 6 | Disk clean-up | fixed | The question stays until the answer. After it nothing can be ticked, and a line asks for a new preview. The same after a refusal that only a new preview can solve. | 5 tests |
| 7 | Timesheet | fixed | Each button shows the number of entries it sends: "Approve selected (2)", "Unapprove (1)". A button with nothing to send is not shown. Without the right to approve there are no ticks and no bar. | 2 tests |
| 8 | Script export | fixed | The limit of 200 is passed on; the other boxes are grey and say why. | 2 tests |
| 9 | Entries not approved yet | fixed | Uses the shared ticks, with Shift. `SelectAll` and the text `selectEntry` are removed. | 2 tests |

33 test cases failed on the former code.

### To know

- Point 7: this page asks no question before approving, so the number and the request are what has to agree. With approved and open entries ticked together, "3 selected" counts both kinds and each button shows its own part.
- Point 7: after an approval, ticks on other entries now stay when the week is read again. Before, that read dropped them.
- Point 6: after a network failure, a server error without a result, or a request to update the agent, the ticks stay, because the same preview may still be used.
- Two tests of the first round were changed because the behaviour did: the export no longer lets 201 scripts be ticked, and Unapprove is no longer offered for entries that are not approved.
- A test found one fault in my own fix: after a preview whose rows had all been sent, the next one started without ticks. Corrected before the commit.
- Docs: `features/scripts.mdx` now says that a bundle holds at most 200 scripts.
- Size: 464 lines added and 145 removed in this round without locale files; 2,923 and 1,016 for the branch.
- No second reviewer subagent ran in this round.

### Decisions of the first round

- The fix picker drops the unseen ticks too: decided, kept. The topology map keeps its line: decided, kept.
- `ScriptTagManager` and `ScriptCategoryTree`: still open, left as they are.
- Ticks in the timesheet for people who cannot approve: done with point 7.

### Checks, after the last code change

| check | result |
|---|---|
| `src/components/devices` | 427 files, 7,435 tests passed |
| `fleet`, `discovery`, `scripts`, `time`, `aiAgents`, `automations`, `src/components/shared`, `src/lib/i18n`, `src/locales` | 356 files, 6,623 tests passed |
| every web test that reads the source from disk | 200 of 200 files, 4,490 tests passed, 1 todo |
| web type check (`astro check`, part of `pre-pr`) and lint | passed |
| `pnpm pre-pr`, complete | 62 passed, 0 failed, 0 skipped |

Not verified: nothing was looked at in a browser, the Playwright specs were not run (none uses a control changed here), and the whole web suite is left to CI.

### To look at in a browser

1. **Custom field import, values**: preview, then change the date format. Import is off, with the reason above it; change it back and it is on.
2. **Custom field import, definitions**, as a person who may choose the owner: preview, then choose the other owner. The preview goes.
3. **Device > Filesystem > clean-up**: delete one file, press Escape while it runs. The question stays; afterwards all boxes are grey and a line asks for a new preview.
4. **Discovery > Changes** on a slow connection: change the filter. Until the rows change, boxes and buttons are grey.
5. **Timesheet** as an approver: tick two open entries and an approved one, and read the two buttons. At 390 px the bar wraps. Then open it as a person who cannot approve: no boxes.
6. **Scripts > export** with more than 200 scripts: the tick for all stops at 200.

### Release note, round 2 (replaces the one above)

Lists with ticks in the device clean-up, the fleet fix picker, network changes, script export, custom field import, timesheets and Wisp's paused fixes now have one tick for all rows, and Shift ticks a range. The custom field import asks for a new preview after a change, and the timesheet shows how many entries each button approves or unapproves.

### Pull request text, round 2 (replaces the one above)

fix(web): ticks and windows that were still written by hand use the shared parts

````markdown
## Summary

**Ticks.** Eleven lists that kept a selection of their own now use `useListSelection`: custom field import (definitions and values), disk clean-up, system clean-up, the fleet fix picker, network changes, script export, script tags, the timesheet, its entries that are not approved yet, and Wisp's paused fixes. Each has one tick for all rows that can be ticked, with its mixed state, and Shift for a range. A list whose action takes only so many rows stops ticking there (200 files, 200 scripts, 50 attempts).

**Windows.** The custom field import, the run history and the delete question of jobs, and the windows of script categories and tags use `Dialog` or `ConfirmDialog`. Escape closes them, the focus goes in and comes back, and typed text or a loaded file is asked about before it is lost.

**What is sent.** For each list, tests written first and green on the old code say which ids an action sends. For both clean-up panels and the fix picker the number in the question, the ticked rows and the ids in the request are compared in one helper.

Also:
- Custom field import: a preview holds only for the file, owner, mapping and options it was made with. After a change, definitions need a new preview, and the import of values is off and says why. A row that has its result cannot be ticked again before the next preview. A late preview never replaces a newer one.
- Disk clean-up: the question stays until the answer is there, and a preview is used once.
- The fix picker stays open until the server has answered, and a late failure opens no run once its picker is gone.
- Network changes: until the answer for the present filter is there, its rows cannot be ticked, acknowledged or linked.
- Timesheet: Approve and Unapprove each show the number of entries they send. Ticks and the bar are there for people who can approve.
- The question about cancelling a run stays until the answer is there.
- A new small helper, `components/shared/list/rowSelection.ts`, gives the hook to the shared boxes, with an optional limit.

Left: the full-screen mode of the topology map keeps its line in the baseline. It is not a window over the page, and the shared dialog would build the map again.

## Linked Issues

Refs #14941, #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the lists and windows named above, on the web only. The clean-up panels delete files and the fix picker starts scripts, so their requests have tests of their own.

## Type of Change

- [x] Bug fix
- [ ] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [ ] Existing tests pass (`pnpm test` / `make test`): the changed folders and the shared ones, see below; the whole suite is left to CI
- [x] Added new tests
- [ ] Manual testing

- Changed folders: `npx vitest run src/components/devices`: 427 files, 7,435 tests passed. `fleet`, `discovery`, `scripts`, `time`, `aiAgents`, `automations`, `src/components/shared`, `src/lib/i18n` and `src/locales`: 356 files, 6,623 tests passed.
- All 200 web tests that read the source from disk: 4,490 tests passed, 1 todo.
- `pnpm pre-pr`, with lint and the web type check: 62 passed, 0 failed.
- Both guards were seen to fail with the lines taken out of the baselines and the old code. 15 lines fewer in the baselines.
- Review run: in-session reviewer subagent. Its findings were fixed, each with a test that failed first.

## Not verified

- Not looked at in a browser; layout at 390, 1024 and 1280 px not measured.
- Playwright specs not run; none was found that uses a renamed control.
- The whole web suite and all API suites are left to CI.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] If this PR adds or changes a page, list, table, filter, tab strip or overlay in `apps/web`: lists, clean-up panels and dialogs on existing pages; shared parts `useListSelection`, `SelectPageBox`, `SelectRowBox`, `Dialog`, `ConfirmDialog`; hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MgwcQidiW3SMrhKra7
````
