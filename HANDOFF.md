| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/jobs`, list | W8, Run starts at once | fixed | A question names the job, its organization and its target. The number of devices stands there only for "All devices" and for a filter; chosen devices show how many were chosen, older conditions show no number of devices. |
| 2 | `/jobs`, run history: message after Cancel run | W11, "0 executions stopped" | fixed | Stopped, stop requested, already stopping and not confirmed are said apart, in the words that scripts use. |
| 3 | `/jobs`, run history: devices of a run | W11, a cancelled device reads as waiting | fixed | `automationRunData.ts` keeps `cancelled`; it has its own icon, colour and name, and counts as finished. |
| 4 | `/jobs`, run history: status filter | W11, no "Cancelled" | fixed | The filter offers Cancelled. |
| 5 | `/scripts`, row | W16, "cannot be undone", then Undo | fixed | The question says what stops working and that there are 5 seconds to undo. |
| 6 | `/scripts`, ticked rows | W16, other words, no Undo | fixed | Same question, names up to 5 scripts and the number of the rest; Undo for 5 seconds. |
| 7 | `/scripts/[id]` | W16, no Undo | fixed | Same question and Undo. The page waits, and Undo gives it back with its edits. |
| 8 | the three places above | W16, "used by" list | needs the API | See "Lines for files that are not mine". The question says in general that jobs and flows can no longer run the script. |
| 9 | `/flows/runs/[runId]`, script step | W17, only "sent" | fixed | The step says that the result is in the runs of the script, and links to them. |
| 10 | `/flows/runs/[runId]`, script step | W17, link for the time of the run | needs the API | The page of a script's runs reads no time from its address, and the step stores no run ids. The link therefore says "See all runs of this script". |
| 11 | `/scripts/[id]`, `/scripts/new` | W20, the way back | fixed | Saving stays on the script. Cancel, the breadcrumb, a finished delete and "Back to scripts" of a script that cannot be opened lead to the list with filter, order and page. |
| 12 | `/jobs/[id]`, `/jobs/new` | W20, the way back | fixed | Cancel, the back arrow, the breadcrumb and a save lead to the list with tab, filter, order and page. |
| 13 | `/scripts/[id]/executions`, script proposal | W20, the way back | left | Not named by the finding and not my files: both link to the plain `/scripts`. Lines below. |
| 14 | monitors (`/alerts/monitors/[id]`) | W20, the way back | left | By decision: scripts and jobs only. The plain address still stands at `MonitorEditor.tsx:827,936,970`. |
| 15 | `/jobs` | W15, switching the organization clears tab and filters | fixed | Tab, filters, search, order and page size stay. The page number and the id of an opened record are dropped. |

No point was "fixed already".

## State

- **No pull request.** The brief says to open none. The branch is `fix/scripts-jobs-runs`, made from `origin/fix/shared-parts-joined-16`; `origin/main` was not merged. Title and text stand under "Pull request text".
- What was asked: W8, W11, W16, W17, W20 (scripts and jobs) and the jobs page of W15. All are done as far as the web alone can do them; what needs the API is rows 8 and 10.

## Deviations from the brief

1. The finding for W20 proposes the pattern of `alertsListAddress`. I wrote `lib/listAddress.ts` after that pattern, one module for both lists, because `alertsListAddress` is made for one page. It notes the person and the organization in the same way and uses the logout hook, so `stores/auth.ts` did not have to change.
2. New files beside mine: `automations/JobRunTarget.tsx`, `scripts/deleteScripts.tsx`, `lib/listAddress.ts` and their tests. Changed though not on my list: `scripts/sendAfterUndo.ts` (only used by the delete), the test kit `automations/jobsListTestKit.ts`, and three docs pages.
3. Saving a **job** still leads to the list (as it was). The decision speaks of staying only for a script.
4. Bulk delete now waits 5 seconds and can be undone. Before, it was sent at once.
5. The session's own settings named another working branch; the brief's name was used.

## Lines for files that are not mine

- **API, "used by" (row 8).** A read such as `GET /scripts/:id/usage` that answers the jobs and flows which run the script, as `DeviceGroupUsage.tsx` shows for groups. `ScriptDeleteDialog` in `scripts/deleteScripts.tsx` is the one place that would show it.
- **API and the page of a script's runs, time of a run (row 10).** Either store the ids of the script runs on the step (`flows/builtins/runScriptOnTargets.ts`) or let `/scripts/[id]/executions` read a time range from its address. `FlowRunStepRecords.tsx` then only needs another address.
- **`scripts/ScriptExecutionsPage.tsx` (246, 259) and `scripts/ScriptProposalDetail.tsx` (85, 91).** `const home = useListAddress('scripts');` and `href: home` in place of `href: '/scripts'`.
- **`monitoring/MonitorEditor.tsx` (827, 936, 970)**, if monitors shall follow: add `monitors: '/alerts/monitors'` to `LISTS` in `lib/listAddress.ts`, call `useRememberedList('monitors', …)` in the list page, and use `listAddress` / `useListAddress` there.

## Review summary

Review run: in-session reviewer subagent

It read the whole difference and reported 2 important and 5 minor points.

| point | what was done |
|---|---|
| A new script saved without choosing an organization was refused at the second save (the page now stays, so this became the normal path) | fixed, with a test |
| A second delete of a script that is already waiting left the script page locked | fixed: the second one follows the first; 2 tests |
| A confirmed delete was lost when the person signed out within the 5 seconds | fixed: it is sent when the sign-out is pressed; test |
| The English sentence of the flow step was clumsy | reworded, also in the docs |
| The run history of a script and a script proposal link to the plain list | left, not my files (row 13) |
| The remembered list is removed at sign-out only if a page with this module was loaded since the last reload | left: what remains is only used for the same person and organization |
| For an old partner-wide job with a stored device group condition, the question names the conditions, and the server then refuses the run | left: old data only, and the run's own error says why |

After the review there was one more small change (see "Seen red"), which the reviewer did not see.

## Checks

All after the last code change.

| check | result |
|---|---|
| `npx vitest run` over all tests of `automations`, `scripts`, `flows`, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `lib/listAddress*` and every web test that reads the source from disk | 526 of 526 files ran (the web has 3488); 525 passed, 1 failed. 9937 tests passed, 1 failed, 1 todo. The failure is the one that is on the base already (below). |
| `npx eslint src` in `apps/web` | exit 0 |
| `pnpm pre-pr`, complete | 68 passed, 0 failed, 0 skipped. It includes `astro check` for the web and the docs. |
| Docs search | `scripts.mdx`, `automations.mdx` and `flows.mdx` changed where the text was no longer right. |
| API checks | none of my own: nothing under `apps/api` changed. |

Left to CI: the rest of the web suite, the API suites, the agent and Playwright.

**Seen red first, for the right reason**

- W8: no question appeared. W11: "Cancelled — 0 executions stopped.", no filter choice, a waiting icon. W15 and the remembered list: these tests were first red only because the module did not exist yet; with the reading switched off, all 4 tests of the two pages were red.
- W16: old words, no Undo on the page and for ticked rows, a second request for the same script. W17: no result line. W20: links to the plain address, and the page left after a save.
- Review findings: the second save sent `availability` without an organization; the page stayed locked; nothing was sent at sign-out.
- Two contract tests caught my own code: `no-bare-hash-anchor` (links whose address is built) and `keyUsage` (plural keys without a literal count). Both fixed.

**On the base already:** `automations/conversion/ConversionPanel.test.tsx` > "an unconverted Job shows the preview fidelity, findings and steps, and offers Start shadow" fails with and without this change. Not touched, `conversion/**` is not mine.

**Refused calls:** none for the work on the repository.

## Not verified

- Nothing was looked at in a browser. The layout at 390, 1024 and 1280 px was not measured.
- No Playwright spec was run. I searched the specs for the changed controls and found none that uses them, so none was changed.
- No real server was used: the 5 seconds, leaving the page and signing out are covered by tests with a fake clock.
- The translations were not read by native speakers.

## To look at in a browser

1. **W8.** Data: a job for all devices, one for a device group, one of all organizations. On `/jobs` press Run on each. The question names the job, whose it is and its target; the number appears only for all devices or a filter. Cancel starts nothing. Look at 390 px too.
2. **W11.** Data: a job that runs a slow script on at least one online and one offline device. Run it, open Run History, press Cancel run. The message tells stopped and requested apart; the devices show Cancelled; the filter has Cancelled and finds the run.
3. **W15.** Data: two organizations. On `/jobs` choose a tab, a filter and page 2, then switch the organization: tab and filter stay, the list starts at page 1. With the run history open, the switch closes it.
4. **W16, row.** Data: a script that a job uses. Delete it from the row, press Undo within 5 seconds, then delete again and wait.
5. **W16, ticked rows.** Data: 7 scripts, one with a run under way. Tick all and delete: 5 names and "2 more"; afterwards the one under way is named as skipped.
6. **W16, page.** Open a script, type something without saving, delete, press Undo: the typed text is still there. Delete again and wait: you land on the list. Also confirm a delete and go to another page at once: the script is gone afterwards.
7. **W17.** Data: a flow run whose script step reached a device. Open the step: the line "Result" and the link to the runs of the script. With a deleted script there is no link.
8. **W20, scripts.** On `/scripts` search, sort and go to page 2. Open a script and save: you stay. Press Cancel, or the breadcrumb: the list is as it was. Create a new script and save it twice: there is one script.
9. **W20, jobs.** The same from a tab of `/jobs`; here a save leads back to the list.

## Decisions for the owner

1. **Does a saved job also stay open, like a script?** Now it leads back to the list. Recommendation: keep it until someone asks; the decision named only scripts.
2. **"Used by" in the delete question.** Recommendation: add the read to the API as its own small package; the question has one place for it.
3. **A flow step that leads to exactly its own script runs.** Recommendation: store the run ids on the step; a time range would also catch other runs of the same script.
4. **Shall the same way back apply to monitors, the run history of a script and script proposals?** Recommendation: yes, with the lines above.

## Release note

Running a job now asks first and names the job and the devices it targets. Deleting a script works the same everywhere, with five seconds to undo; saving a script keeps it open, and going back from a script or job returns you to the list as you left it. A cancelled job run shows which scripts were stopped and which were only asked to stop.

## What the next waves must know

- `lib/listAddress.ts`: `useRememberedList` in a list page, `useListAddress` for links, `listAddress()` in events and effects only. A link with such an address in a plain `<a>` needs `claimSamePageHashClick`.
- `scripts/deleteScripts.tsx` is the one way to delete scripts: `ScriptDeleteDialog`, then `deleteScriptsAfterUndo`. Lists hear of it through the window event `breeze:scripts-deleted`, not through `onChanged`.
- `sendAfterUndo` now also sends when a sign-out is pressed.
- Tests that press Run on `/jobs` use `runJob` from `jobsListTestKit.ts`, which answers the question.

## Pull request text

fix(web): ask before a job runs, one way to delete scripts, and return to the list as it was

```
## Summary

- **Jobs ask before they run.** The question names the job, its organization and its target. It gives a number of devices only when the page knows it.
- **A cancelled job run is reported as it is.** The message tells stopped scripts from those that were only asked to stop. Cancelled is a state of a device, with its own icon, and a choice in the filter.
- **Scripts are deleted in one way.** A row, ticked rows and the page of a script share one question and five seconds for Undo. The request is sent once, also when the person leaves the page or signs out.
- **The way back.** Saving a script stays on it. Cancel, Back and the breadcrumb of a script or a job, a deleted script and a saved job lead to the list with its filter, order and page. `/jobs` keeps its tab and filters when the organization is switched.
- **A flow step that sent a script** says that the result is in the runs of the script, and links to them.

## Linked Issues

Refs #14905

Not included: the list of jobs and flows that use a script, and a link to exactly the script runs of one flow run. Both need the API. Monitors and the run history of a script still lead to the plain list.

## Merge Danger

**Door:** two-way

**Blast radius:** the jobs and scripts pages, and the steps of a flow run

## Type of Change

- [x] Bug fix

## Testing

- `npx vitest run` over the folders `automations`, `scripts`, `flows`, `shared`, `lib/__tests__`, `lib/i18n`, `locales` and every web test that reads the source: 526 files, 9937 tests passed, 1 failed (see below).
- `npx eslint src` in `apps/web`: exit 0.
- `pnpm pre-pr`: 68 passed, 0 failed, 0 skipped.
- Review run: in-session reviewer subagent. 2 important and 5 minor points; 4 fixed, 3 left with a reason.

**Not verified**

- Not looked at in a browser; the layout at 390, 1024 and 1280 px was not measured.
- Playwright was not run. No spec uses a changed control.
- `ConversionPanel.test.tsx` has one failing test that also fails on the base branch.

- [x] Added new tests

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] UI coherence: list pages and record pages. Shared parts used: `ConfirmDialog`, `TargetCountRegion`, `Breadcrumbs`, `RecordState`, the undo toast and the bulk result toast. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MhgUrJGSWhU6B9gToz
```

## Closed or open

- **W8: closed**
- **W11: closed**
- **W15, jobs page only: closed** (the other pages of W15 were not part of this package)
- **W16: open**, the list of jobs and flows that use a script needs the API.
- **W17: closed** as decided: the step says where the result is and links to the runs of the script; a link for the time of the run does not exist, and results inside the run need the API.
- **W20: open**, monitors still lead to the plain list (left by decision); scripts and jobs are done on every page that the finding names.
