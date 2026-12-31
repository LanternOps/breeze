# Handoff: CIS hardening pages

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | /cis-hardening, Baselines | F4: a save deletes excluded checks | fixed | The form sends back the excluded checks and, for a schedule that was not changed, its next scan time, also when it is overdue. It shows the excluded checks. |
| 2 | /cis-hardening, Baselines | F7: no way to request a remediation from a failed check | fixed | From the baseline's drawer: failed check, its devices, "Request remediation". Starting it from a results row: left: other work (`CisComplianceRow.tsx`). |
| 3 | /cis-hardening | F8: cards do not open what they count | fixed in part | Active Baselines and Pending Remediations open their lists. Failing Devices and "Scan failed on N devices": needs the API. Average Score counts nothing to open. |
| 4 | /cis-hardening | F10: whose device it is, with all organizations in view | fixed in part | Remediations (and baselines) name the organization. Results rows: left: other work (`CisComplianceRow.tsx`). |
| 5 | /cis-hardening | F11: a baseline has no page and its name is plain text | fixed | `#baselines&baseline=<id>` opens a drawer. The name links from Baselines and Remediations. In a results row: left: other work. |
| 6 | /cis-hardening, Compliance | F12: no row menu and no selection for a device in the results | needs the API | The results cannot be put on the shared device list without it. The devices of one failed check do have the menu and the selection, in the drawer. |
| 7 | /cis-hardening, Baselines | F13: Trigger Scan grey without a reason | fixed | The reason is a tooltip and part of the button's name. |
| 8 | /cis-hardening, Baselines | F14: a baseline cannot be deleted | needs the API | There is no route to delete one. |
| 9 | /cis-hardening, Compliance | F15: results filterable by system only | fixed | Filters for baseline and score band, kept in the link. Baselines also filter by status. |
| 10 | /cis-hardening | F17: times and dates not in the user's language | fixed in part | Remediations and the drawer use the shared formatters. The time in a results row: left: other work. |
| 11 | /cis-hardening | F19: header, tab strip and tables written by hand | fixed in part | Shared `PageHeader` and `OverflowTabs`. Left: the three tables (`CisListView`), larger than the finding's label; the results row belongs to other work. |
| 12 | /cis-hardening, Baselines | F20: the form is a hand-written overlay | fixed | Shared `Drawer`; asks before typed text goes away. |

No finding was fixed already. Pull request: none opened, as the brief says.
Branch: `fix/cis-hardening-pages` at `ba05463a9a`.

## Round 2: the independent review

Verdict of the reviewer: "merge after fixes".

1. A second request for the same device: fixed. A device whose request waits is left out and named with the reason; the button is off when none is left, and until it is read whether one waits. When that cannot be read, the dialog says so and the person decides.
2. Success without proof: fixed. A device counts only when the answer holds the id of its stored request. Any other success answer is treated like no answer: the device is named, not asked for again, and the rest is not tried.
3. The eleventh refusal: fixed. Every refusal and every device is named, in one region of bounded height that scrolls. With 30 devices and 25 refusals the buttons are on the screen at 390 px, also on a screen 664 px high.
4. Devices the route refuses: fixed. The row action and the bulk action check the operating system and the owner of the baseline (organization, or partner for a baseline of all organizations). A row says why; a request for several names each device left out and why.
5. An overdue scan: fixed. An overdue time is sent back, so the scan stays due. Read in the code: the scheduler starts one scan for a due baseline and then moves the time. A form opened before that would send the old time back and start another scan, so for an overdue time the form reads the stored one again just before it saves; if that read fails, nothing is saved and the text stays. A schedule without a value shows as on, every 24 hours, in the form, and also in the list and the drawer.
6. A switch of the organization with a request open: fixed. The dialog closes, does not come back, and no further device is asked for.
7. The cards: fixed. Numbers and the error belong to their organization; a late answer is dropped. The tabs stay while the new numbers are read.
8. "No compliance results found": fixed. It says "No scored results for this baseline." The documentation is corrected.
9. Typing during a save: fixed. The fields are off while it saves.
10. Tests for 1 to 9: added, 25 of them seen red first (see Checks).

No point was left unchanged.

## Look at in a browser

Page: `/cis-hardening`.

- `#baselines`, all organizations in view: organization under a name, status filter, an inactive baseline (hover its scan button), a baseline for all organizations as a user who does not manage all organizations.
- `#baselines&baseline=<id>` with failed checks: the drawer; then "N devices" of a check.
- There, with an online and an offline device ticked: Request remediation. The question names the check, the devices and that another person approves. A second user then sees the reason in the row and in the approval question. Ask again for the same devices: they are left out and the button is off. Change the operating system of the baseline: the action is off with a reason.
- Switch the organization with `#compliance` open: no number of the former one stays above the list.
- Edit a baseline with excluded checks, type, press Escape and Back: both ask first. Save, and check that the exclusions are still there.
- `#compliance`: filter by baseline and score. `#remediations` at 1280 px: the decision column stays visible while the table scrolls.
- The cards: click the numbers of Active Baselines and Pending Remediations.

## Pull request text

Title: `fix(web): CIS hardening: open what is counted, request a remediation, keep what the form does not show`

```
## Summary

- Saving a CIS baseline keeps its excluded checks and next scan time, an overdue one too, and the form shows the excluded checks.
- A baseline opens in a drawer with its settings and failed checks. Each check opens its devices on the shared device list, where a remediation can be requested. Devices that already wait for approval, or that the baseline does not cover, are left out with the reason. Another person still approves it on the Remediations tab, and now sees the reason of the request.
- The Active Baselines and Pending Remediations cards open what they count; results filter by baseline and score, baselines by status.
- Remediations and baselines name the organization while all are in view.
- The cards and an open request belong to the organization they were read for.
- A scan that cannot start says why, and buttons follow the permission of their route.

## Linked Issues

Refs #14969, #14905

The issues stay open: a failing-devices list, the results on the shared device list and deleting a baseline need the API, and the results row is other work.

## Merge Danger

**Door:** two-way

**Blast radius:** the CIS Benchmarks page

## Type of Change

- [x] Bug fix

## UI coherence (section 6)

- Page type: an existing list page with three tabs; no new page. The devices of a failed check open in a drawer over the baseline, not in a device group, because they come from the latest scan results.
- Shared parts: PageHeader, OverflowTabs, Drawer, ConfirmDialog, DeviceListView with its row menu, selection and paging, useListDeviceActions, FilterSelect, EntityLink, HashLink, ScopeBadge, ReadRegion and the state parts, useUnsavedForm, useDiscardGuard, the shared date formatters.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. Removed: one overlay, one tab strip, one header, one relative-time format. The three existing tables stay.
- New nouns: none.

## Testing

- [x] Existing tests pass (changed folders, counts below)
- [x] Added new tests
- [x] Manual testing: page drawn in Chromium at 390, 1024 and 1280 px with made-up answers

- `vitest run src/components/cisHardening src/lib/__tests__ src/lib/i18n src/locales src/lib/useListUrlState.test.tsx src/components/devices/pageFilterFieldLabels.test.tsx`: 122 files, 2235 passed, 1 todo
- `vitest run src/components/shared src/components/devices/list`: 136 files, 2378 passed
- `pnpm pre-pr`: 62 passed, 0 failed, 0 skipped

Not verified: against a running API, with a real device, in a screen reader; Playwright specs were not run (none uses these controls).

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## Needs the API

- F8: a filter for the devices that `summary.failingDevices` counts (distinct devices with a measured result and a failed check, active baselines only), and one for the devices whose scan failed. A score filter does not describe the same devices.
- F12: a CIS filter and CIS columns for `POST /devices/query`, so that the results can use the shared device list.
- F14: a route to delete a baseline, and what then happens to its results and open requests.
- The drawer reads failed checks from the 100 results with the lowest scores and says so when there are more. A count per failed check from the server would cover all results.

## Decisions for the owner

- A baseline opens in a drawer with its own address, not on a separate page.
- The request for a remediation starts from the devices of a failed check in that drawer, because the results row belongs to other work.
- Excluded checks are shown in the form but cannot be edited there. Should they be?
- If the answer to a request is lost, the dialog does not ask for that device again and points to the Remediations tab.
- A scheduled time that has passed is sent back, after it was read again, so a due scan runs at the next check of the scheduler. This replaces the decision of round 1. It also holds when an inactive baseline is made active again: its overdue scan is then due at once.
- When it cannot be read whether an overdue scan already ran, the save fails with a message, and does not guess.
- After a switch of the organization during a request, a message still says for how many devices it was requested; it names no device.
- New Baseline, Edit and Trigger Scan are hidden, not grey, for a user without the permission of the route.

## Release note

CIS Benchmarks: open a baseline to see its failed checks and the devices behind them, and request a remediation there; another person still approves it. Editing a baseline no longer removes checks excluded through the API. Results can be filtered by baseline and score.

## Review summary

Review run: in-session reviewer subagent. It read the first commit (round 1). 10 findings: 2 medium, 1 low to medium, 7 low. All 10 were changed in the second commit:

1. A request without an answer could be sent twice: it is no longer offered again.
2. The reason of a request was not shown to the approver: it is, in the row and in the question.
3. Back dropped typed text of a request: it asks first.
4. A request could move to another baseline: it keeps the one it was opened for.
5. Refusals after the tenth were not mentioned: changed again in round 2, point 3.
6. A form left open could cause an extra scan: changed again in round 2, point 5.
7. Baselines of the same name looked alike in the filter: the organization is added.
8. "Not known" was shown while requests were still loading: only after the read.
9. A failed refresh in the drawer was silent: it shows a notice.
10. Weak tests: tests added for the unsaved-text guard, the all-organizations edit rule, network, 5xx and 401 answers, and drawing the tabs on the server.

The second commit was read by the independent review of round 2 (above). The commit of round 2 had no further review.

## Checks

On the final commit `ba05463a9a`, which has `origin/main` merged (0 commits behind it at the last fetch, after the checks):

- The first vitest command in the pull request text: 122 files, 2235 passed, 1 todo.
- `src/components/shared` and `src/components/devices/list`: 136 files, 2378 passed.
- `pnpm pre-pr`: 62 passed, 0 failed, 0 skipped, with `astro check` for web and docs.
- `tsc` for web and `eslint` on the changed folder: no message (before the last merges and a change of one comment).

Seen red:

- Form tests, before the change: 6 failed (exclusions not shown or sent, next scan time, name of the interval field, interval of a schedule that is off, no dialog, closes without asking).
- Tests of the page, lists and baselines tab against the components of `main`: 23 failed, 87 passed. Some of these fail because a control or test id did not exist there.
- Tests for the review findings against the first commit: 12 failed, 179 passed. One of them, the schedule that is off, failed because its expected value changed.
- Round 2, tests against the commit before it: 25 failed, 58 passed in the drawer, form and page tests. Points 1 to 9 each have at least one. Two of the 25 failed for a changed sentence only.
- The drawer and request tests of round 1 cover new components, so apart from those they were not seen red.

Browser: the dev server with made-up API answers, at 390, 1024 (Baselines only) and 1280 px, for the three tabs, the drawer, the devices of a check (390 and 1280 px) and the form. Nothing pushed the page sideways. Round 2: the question of the request with 30 devices and 25 refusals at 390, 1024 and 1280 px, 844 and 664 px high (the final layout at 664), and Baselines and the form again.

Docs: `apps/docs/src/content/docs/features/cis-hardening.mdx` describes the request, the filters and the form.

## Not verified

- That an overdue scan runs exactly once was read in the scheduler and tested in the form, not run against a scheduler. Between the read and the save a short moment remains in which the scheduler could start it.
- Against a running API or a real device; the MFA refusal and the approval by a second person only in tests.
- Playwright specs were not run. None was found that uses the changed controls.
- The whole web and API unit suites and the contract suites were not run; no API file changed.
- Translations were written in this session and not read by a native speaker.

## Refused calls

None.

## Private note

One private note for the orchestrator: look at `apps/api/src/routes/cisHardening.ts`.
