# Handoff: repairs before main: devices, remote and backup

Branch `fix/repairs-devices-and-backup`, from `fix/shared-parts-joined-58` at `0c48aad60e`. No pull request, no migration.

| # | Point | Result |
|---|---|---|
| 1 | Process list with Auto Refresh on a slow device | fixed now |
| 2 | Rights that could not be read: Remote access, Quick Support, Backup tabs, Disk cleanup | fixed now, with one shared part (`shared/states/PermissionsRegion.tsx`) |
| 3 | Event log shows the error of the former filter | fixed now |
| 4 | Two changes of a monitor at the same time | fixed now, tested on a real database with two transactions |
| 5 | "Ask an administrator to add one." beside an Add menu that works | fixed now, a sentence of its own in 8 languages |
| 6 | "Nothing was cleaned up" for a run cancelled very early | fixed now |
| 7 | Overview of Backup gives an exact number of alerts | fixed now |
| 8 | "Filesystem scan finished" although another disk was scanned | fixed now |
| 9 | A device removed on its own page stays in the list | fixed now, also for "Delete permanently" |
| 10a | `RestoreWizard` opens the newest snapshot although it is incomplete | left (file of others): **yes, it does**, see below |
| 10b | Registry editor says "0 values" while it loads | proven, fixed now |
| 10c | `fetchEventLogs` has no guard against late answers | proven; left, because it is in `RemoteToolsPage.tsx` (file of others). Lines below |
| 10d | `ConnectDesktopButton`: the VNC wait goes on after a change of device | proven, fixed now |
| 10e | `ManualAssetModal` cannot be closed while a save gets no answer | left: intended and pinned by an existing test; see "Decisions" |
| 10f | `useAddDeviceTarget` takes "loading" and "failed" from the whole store | proven, fixed now |
| 10g | `jobListAcrossOrgSwitch` is used only by tests | removed with its tests |

**10a in detail.** From reading, not from a test. `RestoreWizard.tsx` about 365 takes `group.snapshots[0]` when nothing was picked. `GET /backup/snapshots` answers newest first and includes partial copies (`coverageKind: 'seed_checkpoint'`). With one device in the organization, or as soon as a device is chosen, a partial copy is therefore selected by itself when it is the newest. The step marks it as partial, so the person can see it.

## Deviations

- **2:** the button says "Retry", the word of the shared error part, not "Try again".
- **2:** on Backup the error stands in the place of the tabs. The page below stays as it was: unknown rights refuse nothing there. The endless loading of the Hyper-V tab is gone, because the place of the tabs now says what is the matter.
- **2:** existing tests changed. `BackupDashboard.access.test.tsx` and `BackupDashboard.test.tsx` got `fetchAndApplyPreferences` in their mock, and no assertion changed. One assertion in `remoteAccess.test.tsx` said that nothing at all is requested while the rights are unknown; it now allows `/users/me` and nothing else.
- **6:** once the deadline of the run has passed and there is still no command, the answer is "never started", because it was never queued. Until then it is "waiting".
- **7:** with no alert found in a read that stopped early, the overview now says that it could not check, with Retry. A Retry that stops at the same limit says the same again.
- **9:** `useDeviceRemoval` has `onRemoved` as an option now. The list listens to the event instead, so one removal reads it once.
- **10f:** two tests of `AddDeviceModal` had a store that never answered and expected "No sites available". Their store answers now, as the real one does.

## Checks

| Check | Files | Result |
|---|---|---|
| Web: `components/remote`, `backup`, `shared` | 284 of 284 | 6080 tests passed |
| Web: `components/devices` | 497 of 497 | 8569 of 8570 passed. `DeviceGroupsPage.findAndOpen.test.tsx` failed once in the full run; alone it passed 3 of 3 times. Not a file of this work |
| Web: every other test that reads the source from disk | 210 of 210 | 4743 passed, 1 todo |
| `npx astro check` | 7307 files | 0 errors |
| API: `routes/backup`, `services/monitors`, `routes/monitorDefinitions`, `services/systemCleanup*`, `routes/devices/filesystem*`, `systemCleanup*` | 112 of 112 | 3218 passed |
| API contract: site scope, integration suite coverage | 2 of 2 | 20 passed |
| API integration: monitors, backup, cleanup, fleet design, network check conversion, run-as, caught queries, own organization | 31 of 31 | 318 passed |
| `pnpm pre-pr` | 82 checks | 82 passed, none skipped. The first run had a type error in a new test (fixed) and no `pcap.h` for the Go linter (installed) |

In the first run of the web tests, `BackupDashboard.overdue.test.tsx` left two unhandled errors behind, because its mock lacked the new read. The mock has it now, and the file was run again with no error. The whole `components/devices` and `components/remote`, `backup`, `shared` runs were not repeated after that change of a test.

### Seen red for the right reason

| # | Test | Red with |
|---|---|---|
| 1 | `ProcessManager.autoRefresh.test.tsx` | 5 reads instead of 1 |
| 2 | `shared/states/PermissionsRegion.test.tsx` | no read, no loading state, no error, in all four places |
| 3 | `EventViewer.keyboard.test.tsx` | the old error stood under the new filter |
| 4 | `monitorConcurrentPatch.integration.test.ts` | answers 200 and 200 instead of 200 and 400 |
| 5 | `DevicesPage.listV2.test.tsx` | the old sentence |
| 6 | `systemCleanup.runStatus.test.ts` | `before_start` instead of `waiting`; after the review `no_answer` instead of `before_start` |
| 7 | `routes/backup/dashboard.test.ts`, `BackupDashboard.attention.test.tsx` | `attentionTotalIsMinimum` was false; "looks good" with a number that is only a minimum |
| 8 | `DeviceFilesystemTab.coverage.test.tsx` | no warning, only "finished" |
| 9 | `useDeviceRemoval.test.tsx`, `DevicesPage.listV2.test.tsx` | 0 events; the list did not read again |
| 10b | `RegistryEditor.keyboard.test.tsx` | "0 values" while loading and beside a failed read |
| 10c | a test that was deleted again | the late failure of the first read replaced the newer list |
| 10d | `ConnectDesktopButton.browser.test.tsx` | the button of the new device stayed unusable |
| 10f | `useAddDeviceTarget.test.tsx` | "failed" from another read, "not loading" before its own answer, a failure that disappeared |

One reviewer read the finished difference (reading only). Five findings:

- Fixed: 7 with no alert found at all, where the page still said "Backup health looks good"; 6 after the deadline; the keyboard in Quick Support after a Retry that succeeded; a test comment in the wrong place.
- Left: on Backup the keyboard focus is lost when a Retry succeeds and the person turns out to have no tab at all. Low effect; the fix would rebuild the page.

## To look at in a browser

Nothing was looked at in a browser. Each step names the data it needs.

1. An online Windows device whose process list takes longer than 5 seconds (or a throttled connection). Open Remote tools, Processes, turn Auto Refresh on: the list appears and is read again only after an answer.
2. Any person. Block `/users/me` in the developer tools and open a session whose stored user has no `permissions`. Open `/remote`, `/remote/quick-support`, `/backup` and the disk cleanup tab of a device: error with Retry, no sentence about a missing permission. Unblock and press Retry with the keyboard: the page appears and the focus stays in it. Also at 375 pixels width.
3. An online Windows device. In the event log, choose a filter whose read fails (device offline for a moment), then another filter: the old error is gone.
4. A person with `devices:write` but without `organizations:write`, and an organization with no agent: the sentence speaks only of the agent and names the Add button. In German and French it is long; look at it at 375 pixels.
5. An online Windows device with two disks. Start a scan of C:, choose D: and press Analyze while the first runs: when it ends, a warning names C: and says that D: was not scanned.
6. Two devices. Open one, choose Remove and let Undo run out while the list is open again: the row goes away without a loading state. The same with "Delete permanently" for a device that was removed.
7. A device with VNC only and a machine without the viewer. Press Connect, change to another device at once: its button can be used and no card of the first device shows.
8. An online Windows device. Registry editor, open a large key: the bar below the table has no number until the values are there, and it does not jump.
9. An organization without sites. Add device: first loading, then "No sites available".

## Decisions for the owner

1. **May the window of a manual asset be closed while a save has no answer?** Today it may not. An existing test pins that on purpose, and a request gives up after 30 seconds, so nobody is caught for longer. Recommendation: leave it.
2. **Should the restore wizard open the newest complete snapshot instead of the newest one?** Recommendation: yes, choose the newest complete one and fall back to the newest partial one only when there is no complete one.

## Lines for files of others

**`apps/web/src/components/remote/RemoteToolsPage.tsx`, `fetchEventLogs` (10c)**, the same guard as `fetchProcesses`:

```ts
const eventLogsSeq = useRef(0);
const fetchEventLogs = useCallback(async () => {
  // An older answer never replaces a newer one.
  const seq = ++eventLogsSeq.current;
  setEventLoading(true);
  try {
    // … unchanged up to and including:
    const json = await res.json();
    if (seq !== eventLogsSeq.current) return;
    // … unchanged
  } catch (err) {
    if (seq !== eventLogsSeq.current) return;
    // … unchanged
  } finally {
    if (seq === eventLogsSeq.current) setEventLoading(false);
  }
}, [deviceId]);
```

**`apps/web/src/components/backup/RestoreWizard.tsx` about 365 (10a)**, if decision 2 is yes:

```ts
return group.snapshots.find(isSnapshotNamed(pickedSnapshotId))
  ?? group.snapshots.find((snapshot) => snapshot.coverageKind !== 'seed_checkpoint')
  ?? group.snapshots[0];
```

**`apps/web/src/components/devices/DevicesPage.tsx` about 2340 (5)**. `devicesPage.emptyNoAccess` in the empty page follows `installDenied` too, so it also reaches a person who may add other assets. Left, because nothing else in this file was to change.

**`apps/web/src/components/discovery/DiscoveryPage.tsx` about 616 to 625 and 700** could use `PermissionsRegion` in place of its own copy.

**`apps/docs/src/content/docs/features/filesystem-analysis.mdx` about 437 (6)**. Replace `` `waiting`, `` by:

> `waiting` (the device has not answered yet, or it is not known yet whether it got the command),

and add to `before_start`: "or was never queued".

## Release note

- The process list shows the answer of a slow device while Auto Refresh is on.
- Remote access, Quick Support, Backup and Disk cleanup say so when your permissions could not be loaded, and offer Retry.
- The event log no longer shows the error of an earlier filter.
- Two changes of a monitor at the same time can no longer store a recovery condition that does not fit it.
- A disk scan that finished for another disk says which disk was scanned.
- A device that was removed on its own page disappears from the device list.
- A cleanup that was cancelled early is no longer called "nothing was cleaned up" before that is known.
- The Backup overview says "at least" when not all alerts could be counted.
- The Add device window, the registry editor and Connect Desktop no longer show the state of another read or another device.

## Pull request text

fix: repairs for devices, remote access and backup

## Summary

- **Remote:** Auto Refresh of the process list waits for the running read; an event log error belongs to its filter; the registry editor gives no number before the values are read; the wait for a VNC viewer ends with a change of device.
- **Permissions:** Remote access, Quick Support, the tabs of Backup and Disk cleanup show loading, then an error with Retry when the permissions of a person could not be read. One shared part, `PermissionsRegion`.
- **Devices:** the list hears of a removal that was confirmed on the device's own page; a scan of another disk is named as such; only the agent needs an administrator; the Add device window follows its own read of the sites.
- **API:** a monitor is read again with `FOR UPDATE` before its recovery condition is checked; a cleanup cancelled early is `waiting` until it is known what became of its command; the backup overview marks its number as a minimum when the provider read gave up.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** device pages, remote tools and the backup page in the web app; saving a monitor

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass
- [x] Added new tests: each fix has one that was seen red first; the monitor fix is tested on a real database with two transactions

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Changed pages in `apps/web`: the detail, tool and list pages named above. Shared parts: `StateRegion`, `LoadingState`, `ErrorState`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0
