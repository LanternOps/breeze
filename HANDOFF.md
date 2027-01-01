| Point | Result | In short |
|---|---|---|
| R1 duplicate serial number | fixed now | After the create the window says that the asset was made and offers "Open it" and "Close". The other asset is named, with a link, when the person may see it. Without an answer the window says that the asset may or may not have been made. |
| R2 capital letters in tags | fixed now | The field uses `addTag`, the function of the device page. Tags that the asset has already are kept as they are. |
| R3 name of a link group | fixed now | A name field on the tab for a person with `devices:write`. |
| R4 actions without permission | fixed now | The section Time and Disk Cleanup offer nothing that needs `devices:execute`, and a line says why. |
| R5 partial scan | fixed now | The tab says before the start what will be read, while it runs what is read, and above the results how old they are and what they cover. New button "Full scan". |
| R6 cancel and raw ids | fixed now, with one limit | "Cancel cleanup", then "Being cancelled" until the device answered, then what it still did. The result shows the names of the list. Limit: after a page reload the panel does not know a run that is still going (see decision 3). |
| R7 window stays `scheduled` | fixed now | The status is worked out from the times when it is read. No job writes, no migration. One reader in a file of others is left: see "Lines for files of others". |

Branch: `fix/device-record-asks-and-knows`, from `fix/shared-parts-joined-28` (`4c257a0d72`). No pull request was opened.

## Deviations

- **R7 is smaller than it reads.** Everything that decides whether a device is in maintenance (`maintenanceService.ts`, `deploymentEngine.ts`, the software deployment services, `useDeploymentWindows.ts`) compares the times already. Only readers of the status were wrong: the lists, the filters, one window, the calendar and "active now".
- **R7, behaviour:** an occurrence whose end time has passed can no longer be started by hand, and one that was started by hand ends at its end time.
- **R1:** a create without a duplicate still closes the window with the usual message. The window stays only when there is something to say.
- **R1:** a manual asset has no page of its own, so "Open it" shows it in the same window for editing. Saving then changes it and makes no second one.
- **R1:** after "no answer" the button Create stays, because the asset may not exist. The warning stands beside it and the list behind is read again. Every answer from 500 up counts as "no answer", by the shared `mayHaveHappened`.
- **R2:** "vip" typed beside an existing "VIP" gives both, as on the device page.
- **R4:** the file cleanup below the preview is also hidden without `devices:execute`, because it needs it too.
- **R5, API:** `GET /devices/:id/filesystem/volumes` has a new field `nextScan`. It comes from the same new function that the scan route starts with (`filesystemScanPlan.ts`); which scan the route chooses did not change. When the tab said that the whole volume is read, it asks for exactly that.
- **R5:** a scan is also called incomplete when folders refused the agent. The agent does not set `partial` for that.
- **R6, API:** `GET …/system-cleanup/run/:id` has two new fields, `cancellation` and `lateResult`. The data was stored already.
- **R6:** one lost poll no longer ends the watch over a run. Before, a single 502 removed the running line while the device went on.

## Checks

| Check | Result |
|---|---|
| Web: all of `components/devices`, `lib/i18n` and every web test that reads files from disk | last commit: 667 files of 667 ran, 12,563 tests passed, 1 is marked as todo in the code |
| `npx astro check` in `apps/web` (after the review fixes) | 7,027 files, 0 errors, 0 warnings |
| API: every unit and contract test that names a changed service, route or the docs index | 60 files of 60 ran: 2,444 passed, 4 skipped, 1 failed (not from this branch, see below) |
| Integration: maintenance, manual assets, link groups, filesystem, device volumes | 21 files of 21 ran: 231 passed |
| `pnpm pre-pr` | last commit: 71 passed, 0 failed, 0 skipped. The first run found a type error in one of my tests; fixed |

- **The failing API test is not from this branch.** `services/mcpGuidancePromptTools.test.ts` compares `apps/docs/…/ai-tools.mdx` with the settings reference in `aiToolsConfigPolicy.ts`. This branch changes neither file, and the test fails in the same way on the untouched base commit.
- **Also red on the base commit:** two tests of `components/questionsCloseAfterTheChange.test.tsx` (accounting, device groups). That file is not in the 667; here 2 failed and 85 passed, as on the base commit.
- The whole API suite and the whole web suite did not run.
- Nothing was looked at in a running application.

## Seen red first

- R1 and R2: 13 of 14 web tests, 5 API tests.
- R3 and R4: 8 web tests.
- R5: 11 of 13 web tests. The API tests of the scan plan and of `nextScan` were written together with the code and were **not** seen red.
- R6: all 7 web tests, 4 API tests.
- R7: 3 of 3 integration tests, 1 route test.
- Review: 12 web tests and 2 API tests.

The reviewer found 11 points and no access problem. Ten are fixed; the eleventh is the file of others below.

## To look at in a browser

1. **R1.** Data: an organization with a manual asset with serial number `SN-1`. Add a second one with `SN-1`. Expect the notice, the name of the first as a link, "Open it" and "Close", and no "Create". Press "Open it", change the name, save: still two assets.
2. **R1, no answer.** Add an asset with the network switched off in the browser. Expect "may have been created", with the name that was sent.
3. **R2.** Data: a manual asset with the tag `VIP`. Add `New` in the field and save. Expect `VIP` and `new`.
4. **R3.** Data: two linked profiles. Name the group, empty the name again, leave with Escape. Then as a person without `devices:write`: the name is there, the field is not.
5. **R4.** Data: a person with `devices:read` only. Open Time and Disk Cleanup. Expect no actions and one line with the reason in each.
6. **R5.** Data: an online device with a finished full scan of a volume that is not nearly full. Expect the line about the largest folders and the button "Full scan". Press "Analyze Now": the yellow line says that only some folders were read and when the last full scan was. Press "Full scan": "the whole of".
7. **R5, small screen.** At 360 px the buttons of the title wrap and the long line stays readable.
8. **R6.** Data: an online Windows device. Start a slow cleaner (component store) and cancel it after some seconds. Expect "Being cancelled" until the device answers, then what it did, with names. With the keyboard: the focus goes to the running line and then to the result.
9. **R6, before the start.** Cancel immediately after the start. If the device had not taken the command: "Nothing was cleaned up."
10. **R7.** Data: a standalone window that ended an hour ago and a daily one whose first day is over. Expect `completed` and `scheduled` in the list, and the filters find them as that.
11. German and French at 360 px for points 1, 6 and 8: the texts are longer.

## Decisions for the owner

1. **Should the API itself write tags in small letters?** Today only the web does; a tag from the API or from Breeze AI keeps its capitals. Recommendation: yes, in the service, for new tags only.
2. **Should a serial number also be compared with devices that have an agent?** Today only manual assets are compared. Recommendation: yes, as a hint like this one.
3. **Should the panel find a running OS cleanup after a page reload?** The API answers a second start with `run_in_progress` and the id of the run, so the panel could show that run and its cancel button. Recommendation: yes, as its own small change.
4. **Should changing the times of a standalone window change its occurrences too?** Today it does not, so a longer window can have an occurrence that is over, and the calendar shows the old time. Recommendation: yes, for occurrences that have not started.
5. **Should cancelling a window also end an occurrence that was started by hand?** Today it goes on until its end. Recommendation: yes.
6. **The other buttons of the linked profiles tab** (add, unlink, remove) are shown without the permission for them and are then refused. Only the name was part of this work. Recommendation: hide them in the same way.

## Lines for files of others

**`apps/api/src/services/aiToolsFleet.ts`**, tool `manage_maintenance_windows`: `list` and `get` return the stored status, so Breeze AI says `scheduled` for a window that is over.

```ts
import { occurrenceStatusNow, withStatusNow } from './maintenanceWindowStatus';

// list: in place of `const windows = visibleRows.map(…)`
const windows = (await withStatusNow(visibleRows))
  .map(({ orgId: _orgId, siteIds: _siteIds, groupIds: _groupIds, deviceIds: _deviceIds, ...rest }) => rest);

// get: in place of the last `return JSON.stringify({ window: visibleWin, occurrences, … })`
const [readWin] = await withStatusNow([visibleWin]);
return JSON.stringify({
  window: readWin,
  occurrences: occurrences.map((o) => ({ ...o, status: occurrenceStatusNow(o) })),
  note: STANDALONE_WINDOW_NOTE,
});
```

**`apps/api/src/services/aiToolsFilesystem.ts`**, tool `system_cleanup`, action `status`: add `cancellation: run.cancellation, lateResult: run.lateResult` to the answer, so that Breeze AI can also say what became of a cancelled run.

**`apps/api/src/data/docsIndex.json`**: five documentation pages changed. Build it again with `scripts/build-docs-index.ts` when the branches are joined; I left it, because every branch that changes documentation would conflict there.

Documentation of others: nothing. The five pages of these parts are changed on the branch (`devices`, `filesystem-analysis`, `linked-profiles`, `maintenance-windows`, `time-sync`).

## Release note

- Adding a manual asset with a serial number that exists already now tells you which asset has it, and a second click no longer creates another one.
- Tags of manual assets follow the same rule as tags on the device page.
- A group of linked profiles can be named on its tab.
- Disk Cleanup says what a scan will read and what the results cover, and has a **Full scan** button.
- A running OS cleanup can be cancelled in its panel, and its results show names.
- Standalone maintenance windows read `completed` once they are over.
- Time and Disk Cleanup no longer offer actions that you have no permission for.

## Pull request text

**Title:** fix(devices): cleanup, clocks, names and manual assets say what is true

Refs #14905

**What changes**

- **Manual assets:** after a create with a serial number that exists already, the window says that the asset was made, names the other one when the person may see it, and offers "Open it" and "Close". An answer that does not come is called open, not failed. Tags use the function of the device page.
- **Linked profiles:** a name field for a person with `devices:write`.
- **Time and Disk Cleanup:** actions that need `devices:execute` are not offered without it, and a line says why.
- **Disk Cleanup:** the tab says what the next scan reads, what the running one reads and what the results cover. "Full scan" asks for the whole volume. `GET /devices/:id/filesystem/volumes` has the new field `nextScan`, from the function that the scan route uses.
- **OS cleanup:** a running cleanup can be cancelled. The panel says "Being cancelled" until the device answered and then shows what it still did. The run poll has the new fields `cancellation` and `lateResult`. Results show names in place of ids, and one lost poll does not end the watch.
- **Maintenance windows:** the status is worked out from the times when it is read, in `maintenanceWindowStatus.ts`. Nothing writes, and there is no migration.

**Tests**

New tests for each part, written first except those of the scan plan. Integration tests cover the window status against the database. All new texts are in the 8 languages, and five documentation pages are updated.

## Round 2

Two points, in one commit on the same branch: `4acdde1e8e`.

| Point | Result | In short |
|---|---|---|
| 1. R5, a full scan in steps | fixed now | While `scanState.hasCheckpoint` is set, the line above the results says "… was read in part so far. The full scan goes on." The line under the title says the same and that Analyze Now continues the scan. "That stopped" is gone in all 8 languages. Without a checkpoint, `partial` of an earlier step does not count. Folders that refused the agent still count. |
| 2. R6, a command that was never delivered | fixed now | A `failed` command without `executedAt` gives `before_start`, before and after the deadline of the run, with the text that was there. One with `executedAt` is still waited for. |

`routes/agents/helpers.ts` and `filesystemAnalysis.ts` are not changed.

**Three things in point 1 that you did not name**

- **"max depth reached" still counts without a checkpoint.** The agent sets `partial` for it too, leaves no checkpoint, and no later step reads those folders. The tab then says "not everything could be read".
- **The tab does not say "the whole" when it cannot know.** If the scan state is missing, or the results themselves still say that a checkpoint is pending, `partial` counts.
- **The yellow notice "Partial scan result" follows the same rule.** It would have contradicted the line above it after the last step. `DeviceFilesystemTab.tsx` passes the corrected value; `SnapshotPanels.tsx` is not changed.

**One limit.** "The full scan goes on" follows the checkpoint, as asked. The API stops the chain in some cases (remote tools turned off, the person who started the scan lost access, all continuations used up) and the checkpoint stays. The tab then still says that the scan goes on, although only the automatic scan or Analyze Now continues it. Recommendation: leave it, unless the API can say whether a next step is queued.

**Seen red first**

- Point 1: 4 web tests. The 3 tests for the yellow notice and for an unknown state were written together with the code and were not seen red.
- Point 2: 1 API test.

**Checks, all on `4acdde1e8e`**

| Check | Result |
|---|---|
| Web: all of `components/devices`, `lib/i18n` and every web test that reads files from disk | 667 files of 667 ran: 12,569 passed, 1 is marked as todo in the code |
| API: `services/systemCleanup*`, `services/filesystem*`, `routes/devices/filesystem*` | 13 files of 13 ran: 320 passed, 4 skipped |
| Integration: every file that names the filesystem scan or the cleanup | 14 files of 14 ran: 306 passed, 1 skipped |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 71 passed, 0 failed, 0 skipped |

**To look at in a browser**

1. Data: a device with a disk that takes longer than 300 seconds to scan. Press "Full scan". After the first step: "was read in part so far. The full scan goes on." After the last step and "Refresh": "the whole of", without the yellow notice.
2. Data: a device that loses its connection right after an OS cleanup was started. Press "Cancel cleanup" and wait for about 15 minutes: "Cancelled before the device started. Nothing was cleaned up."
