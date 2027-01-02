## State
Finished

# Last look before main: devices and monitoring

Read: `fix/shared-parts-joined-56` at `b897b9acf5`, against `main` at `50655c13d2`.
`W/` = `apps/web/src/components/`, `A/` = `apps/api/src/`.

**In short:** two findings should be repaired before this goes to `main`, ten are small. Each was put to a second reviewer who tried to refute it from the code; two went out and four were cut down (end of this file).

"Proof" names what a scratch test expected and how it ended on this branch and on `main`. The scratch tests are deleted. On `main` they ran with this branch's `packages/shared` and dependencies.

## To repair before this goes to main

### 1. Process list: with Auto Refresh on, a slow device never shows an answer
- **Where:** `W/remote/ProcessManager.tsx:195-205` (the tick) with `W/remote/RemoteToolsPage.tsx:631-666` (`processSeq`).
- **Steps:** Remote tools, Processes, tick Auto Refresh, on a device that needs more than 5 seconds for its process list (the server waits up to 60).
- **What happens:** every 5 seconds a new read starts although one is running, and that makes the running one out of date. Its answer, its error and the end of its loading state are all dropped. The list stays at its old rows, Refresh does nothing because it waits for the loading to end, and the device gets one more command every 5 seconds. It ends when Auto Refresh is unticked.
- **What should happen:** the list is renewed as fast as the device answers.
- **Smallest repair:** skip the tick while a read is running (`loading` through a ref, or in the dependencies of the effect).
- **Proof:** answers that take 7 seconds, 40 seconds of Auto Refresh: new rows expected. Red here (9 reads, none shown). Green on `main`.

### 2. When the person's rights could not be read, four places are empty, endless or untrue
- **Where:** `W/remote/RemoteAccessPage.tsx:15-31`; `W/remote/QuickSupportPage.tsx:1107-1116`; `W/backup/BackupTabStrip.tsx:69-76,108` with `W/backup/BackupDashboard.tsx:571`; `W/devices/DeviceFilesystemTab.tsx:283-287,366`.
- **Steps:** a session that has no stored rights yet; `GET /users/me` fails once (or is slow); open one of these pages.
- **What happens:** Remote access and Quick support show a title and nothing else. Backup shows no tabs, and `#hyperv` loads without end. The disk tab tells everybody, an administrator too, that a permission is missing; it also says so for a moment while the rights are still being read. `ensureSessionPermissions` asks once per session and these pages do not ask again, so it stays until the page is reloaded.
- **What should happen:** loading while the rights are read, then an error with Retry, as `DiscoveryPage` does. No sentence about a missing permission before the rights are known.
- **Smallest repair:** one shared "rights not read" state with Retry that calls `fetchAndApplyPreferences` (`ensureSessionPermissions` would not ask again). In the disk tab: the sentence only when `permissions !== undefined`.
- **Note:** `BackupDashboard.access.test.tsx` wants no tab and no refusal while the rights are not known *yet*. That can stay; the failed read is the fault.
- **Proof:** with unread rights, Remote access and Quick support were expected to show at least a link, button, status or alert, and the disk tab no permission sentence. All three red here, green on `main`. Backup: from the lines only.

## Small

### 3. Unused recovery code: a browser clock that is ahead calls a valid code run out, and offers to cancel it
- **Where:** `W/backup/UnusedRecoveryCode.tsx:36-39,63,99`.
- **Steps:** a computer whose clock is more than 15 minutes ahead; Backup, bare metal recovery, make a code.
- **What happens:** "ran out" stands beside the new code and Cancel is offered. The check before cancelling uses the same clock, so a code that still works can be ended. A clock that is behind does the opposite.
- **What should happen:** the server's time decides. The panel already corrects for the clock for the code it has just made (`endOfNewCode`, `BareMetalRecoveryPanel.tsx:80-85`); this part does not.
- **Smallest repair:** let the server send "expired" or the remaining time with the recovery, and use that.
- **Proof:** clock 20 minutes ahead, new code: no "ran out" expected. Red here. On `main` this part does not exist.

### 4. Event log: the error of the former filter stays under the new one
- **Where:** `W/remote/EventViewer.tsx:348-388, 847-854`.
- **Steps:** a read fails; change the time range, level or source.
- **What happens:** the old error stays in red until the new answer is there, which can take long on a slow device. It reads as if the new filter had failed.
- **What should happen:** loading, as on `main`.
- **Smallest repair:** keep the `filterKey` with the error and show it only for the same key.
- **Proof:** first read fails, filter changed, second read not answered: no old error expected. Red here, green on `main`.

### 5. Monitors: two changes at the same time can store a recovery condition that the kind does not know
- **Where:** `A/services/monitors/monitorService.ts`, `updateMonitorDefinition` (checked at 650-655, written at 730 and 734).
- **Steps:** an event log monitor; one person sets its recovery condition while another changes its kind to CPU.
- **What happens:** each change is checked against the row as it was before the other, and each now writes only its own fields. The row ends as a CPU monitor with an event log recovery condition; such an alert does not resolve by itself. `main` wrote all fields, so one change was lost but the row was sound.
- **Smallest repair:** read the row again with `FOR UPDATE` in the transaction and check there, as line 790 does.
- **Proof:** the fields written by both changes, made from the same row: together they give kind `cpu` with an `event_log` recovery condition. Red here, green on `main`. Shown with a mocked database, not with two real transactions.

### 6. Empty device list: "Ask an administrator to add one." beside an Add menu that works
- **Where:** `W/devices/DevicesPage.tsx:2307` (`installDenied`, 351).
- **Steps:** a person with `devices:write` but without `organizations:write`; no devices.
- **What should happen:** a sentence that fits the menu: they can add an asset, only the agent needs an administrator.
- **Smallest repair:** the "ask" text only when `devices:write` is missing too, and an own sentence for this case.
- **Proof:** red here, green on `main` (other text there).

### 7. System cleanup: "Nothing was cleaned up" may be untrue for a run cancelled very early
- **Where:** `A/services/systemCleanup.ts:698`.
- **Steps:** cancel a run before its command number is stored on it. The page cannot do this with its own run; a second caller who got the run from "already in progress" can, and so can a crash between sending and storing.
- **What happens:** a missing `commandId` counts as "never sent", while the device may have the command. Without a crash the next read is right again; after a crash the wrong answer stays.
- **Smallest repair:** with no `commandId`, look the command up by `payload->>'runId'` (the cancel does so already), and answer "waiting" while nothing is known.
- **Proof:** cancelled run without `commandId`, command `sent`: `waiting` expected, `before_start` received. `main` has no such answer.

### 8. Maintenance windows: the AI tool still calls ended ones "scheduled"
- **Where:** `A/services/aiToolsFleet.ts:2561-2631` (`list` and `get`).
- **What happens:** the REST list now says `completed` for a window whose time is over (`maintenanceWindowStatus.ts`: "whatever shows a status reads it here"). The tool gives the stored value, so the chat and the page disagree.
- **Smallest repair:** `withStatusNow` for the windows and `occurrenceStatusNow` for the occurrences.
- **Proof:** `list` with a one-time window that ended: `completed` expected, `scheduled` received. Red here and on `main`; `get` from the lines only. New is that the page says it otherwise.

### 9. Backup overview: an exact number of alerts where the list says "at least"
- **Where:** `A/routes/backup/dashboard.ts:505` leaves out `attention.scanStopped`; line 305 has it.
- **Steps:** a fleet so large that the scan of the provider rows stops at its limit. Rare.
- **Smallest repair:** `|| attention.scanStopped`.
- **Proof:** a scan that stopped: `attentionTotalIsMinimum: true` expected. Red here and on `main`. New is that the list says it otherwise.

### 10. Disk scan: "finished" although another disk was scanned
- **Where:** `W/devices/DeviceFilesystemTab.tsx` (the toast after the scan); the answer comes from `A/routes/devices/filesystem.ts:254-270`.
- **Steps:** a scan of D: is running; choose C: and press Analyze.
- **What happens:** the page says rightly that D: was running already. At the end that line goes and only "Filesystem scan finished" is left, without a name, over the unchanged numbers of C:.
- **Smallest repair:** when `inFlight` is set and `scanPath` is another disk, name that disk and say that the chosen one was not scanned.
- **Proof:** from the lines. The toast is the same on `main`.

### 11. Device groups: an older read can undo a move on the screen
- **Where:** `W/devices/DeviceGroupsPage.tsx:677-691`.
- **Steps:** apply a configuration policy to a group; while the list is read again behind it, move a device to another group; the slow answer arrives.
- **What happens:** the moved device jumps back to its old group until the next read. The server has it right.
- **Smallest repair:** `dropReadsBeforeThis()` before `setGroups`, then a quiet read, as the delete does (608).
- **Proof:** these steps, with the read answered last: the device was back in its old group. Red here. These steps do not exist on `main` (no such policy button there), and its code for the move was not compared by a test.

### 12. Agent restarted twice within a minute: the first wait ends the second
- **Where:** `W/remote/RemoteToolsPage.tsx:827-858`.
- **What happens:** the second restart does not clear the timers of the first. 60 seconds after the *first* press the "Agent Restarting" line goes, though the second wait has just begun. Very rare: the server refuses a restart unless the device is online.
- **Smallest repair:** clear the former interval and timer before starting new ones.
- **Proof:** second restart after 40 seconds: the line was gone at 60 seconds. `main` has the same lines; not run there.

## Not proven
- Backup overview for all organizations may be refused to a partner who has only `backup:read`.
- A Hyper-V checkpoint made outside Breeze can perhaps not be typed in once a list exists.
- The restore wizard may open the newest snapshot by itself although it is incomplete.
- The order of provider alerts from one page to the next.
- `ManualAssetModal` cannot be closed while a save gets no answer.
- `useAddDeviceTarget` takes loading and failed from the whole store, not from its own read.
- `useScriptRun` can start a script without an organization (same on `main`).
- Pax8 order by the AI: two messages of one race advise different things (`A/services/aiToolsPax8Orders.ts:197-201`).
- The cost of `candidateDevices` in the monitor coverage with more than 1,000 devices.
- `ConnectDesktopButton`: the VNC wait may go on after a change of device.
- Each group card asks for its policies by itself: many groups, many requests.
- The registry editor says "0 values" while it loads, and `fetchEventLogs` has no guard against late answers (both same on `main`).
- Backup jobs: the overview drops its job filter on a change of organization, while `jobListAcrossOrgSwitch` (`W/backup/backupJobFilter.ts:122`), made to keep it, is now used only by tests. One commit says that dropping is intended. Worth a yes or no, as two packages disagree.

## Went out after the second reading
- "An Add that was refused leaves a note that stays": it goes when another Add is chosen (scratch test green here).
- "Playbook runs started by the API are called started in a chat": new runs are stored as `manual`. Old ones still match, which the documentation partly says.

## One private note for the orchestrator
`apps/web/src/components/backup/UnusedRecoveryCode.tsx`

## Checks
- Existing tests, this branch: monitoring, discovery, topology, backup, remote and organizations (web): 362 files, 7225 tests, all green.
- Existing tests, this branch: devices (web): 493 files, 8475 tests, all green.
- Existing tests, this branch: the API folders and files for backup, devices, monitors, discovery, organizations, system tools and system cleanup: 243 files, 7306 tests, all green.
- No database, integration or browser test was run.
- Text keys used in the changed web files: none missing in English among those written out in full.

## Not read
- All test and fixture files, and all languages other than English.
- The large files outside the changed parts.
- `W/sites` has no change.
- `A/` files that are not of this area (invoices, tickets, AI billing and others).
- `apps/web/src/hooks` and the documentation pages: only in part.
- The changes of monitoring, discovery, topology and the monitor services I read myself. Those of devices, backup, remote and the other API files were read by helpers; I then read the places named above.
