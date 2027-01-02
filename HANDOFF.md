# A chosen device says whose it is

Branch `fix/a-chosen-device-says-whose`, from `origin/fix/shared-parts-joined-65`. No pull request is open.

| Point | State | What |
|---|---|---|
| 1. Option type, route, picker, run dialog | fixed now | `GET /devices/options` answers with `orgId`. The picker line reads "organization · site · system" when the list can hold several organizations. Site choice: "organization · site", sorted so. The question names the one device with its organization, or the number of organizations. |
| 2. `ScriptTestRunner.tsx` | fixed now | The plain choice is the device picker: search, "Load more", organization under the name and on the closed button. |
| 3. Other pages with the picker | fixed now: `SecurityScanManager.tsx`; left: the others (why: see "Point 3") | The one chosen device is named with its organization above "Start scan", and each device in the list of started scans. |
| 4. `W/monitoring/MonitorEditor.tsx` | left (file of others) | Lines below. |

**Needed together with this branch:** two test files under `W/backup/` do not load until the two lines under "Lines for files of others", 1, are in. Until then the web test job is red.

## Measured

Made-up large answers (all organizations; 1603 entries in the site choice, 2250 devices, `FRONTDESK-01` 200 times). Each line is the same at 1280 and at 360 px. The page and the dialog were never wider than the window and there were no errors in the console.

| Where | Language | Before | After |
|---|---|---|---|
| Run dialog, search `FRONTDESK-01`, 100 rows | en, de | 1 different text | 100 different texts |
| Same, the two long names | en, de | not to be told apart | "… Waterworks, Northern Region · Reception · Windows" / "… Waterworks, Southern Region · Branch office South · Windows"; nothing cut |
| Site choice, 1603 entries | en, de | 16 different | 1603 different |
| Question, one device | en | "… on 1 device as System." | "… on FRONTDESK-01 of Granite Accounting as System." |
| | de | "… auf 1 Gerät als System ausführen." | "… auf FRONTDESK-01 von Granite Accounting als System ausführen." |
| Question, three devices | en | "… on 3 devices as System." | "… on 3 devices of 3 organizations as System." |
| | de | "… auf 3 Geräten als System ausführen." | "… auf 3 Geräten von 3 Organisationen als System ausführen." |
| Test device | en, de | one choice of 2251 entries, no search; `FRONTDESK-01` 200 times, 2 different | search; 50 rows a page, 50 different, "Load more"; closed: "FRONTDESK-01 (Oakfield Accounting)" |
| Elements of the script page | en, de | 3664 (1280 px), 3064 (360 px) | 1421 (1280 px), 821 (360 px) |
| Security scan, one device ticked | en, de | no name | "FRONTDESK-01 (Oakfield Accounting)" |

First key in the script form (1280 px, English, processor slowed 4 times, nothing else running; before and after in turns for the first three rounds or more):

| Key pressed | | Before | After |
|---|---|---|---|
| 0.3 s after the click, while the code editor still loads | first key | 864, 888, 1024, 1232 ms | 696, 736 ms |
| 4 s after the click, the code editor is there | first key | 104, 152, 168 ms | 80, 88 ms |
| | second key | 56, 80, 120 ms | 32, 32 ms |

"After" is the last build of the branch; the build before the review gave 672 to 712 ms and 72 to 128 ms. What is left of the first key is mostly the code editor, which starts at that moment; it is not part of this work. One early run gave 80 and 104 ms for the first line: the editor happened to be there already, so those two are not used.

## Point 3: the other pages

- **Changes something and can show several organizations**
  - `W/security/SecurityScanManager.tsx`: repaired.
  - `W/sensitiveData/CreateScanModal.tsx`: starts a scan, but has neither a question nor a summary. The ticked row names the organization through the picker. Nothing changed.
  - `W/discovery/NetworkChangeDetailModal.tsx`: links a device to an event, without a question. The row names the organization through the picker. See decision 1.
- **One organization only, so nothing to name:** `W/auditBaselines/BaselineApplyTab.tsx`, `W/dr/DRPlanGroupCard.tsx`, `W/tickets/TicketDeviceEditor.tsx`, `W/tickets/CreateTicketDeviceField.tsx`, `W/software/DeploymentWizard.tsx` (with `ChosenDevices`), and the pages that use `W/filters/DeviceTargetSelector.tsx`.
- **Filters and views, change nothing:** `W/logs/LogScopeFilters.tsx`, `W/pam/PamRequestFilters.tsx`, `W/tickets/TicketDeviceFilter.tsx`, `W/security/ScanDeviceFilter.tsx`, `W/devices/DeviceCompare.tsx`. The rows name the organization through the picker.
- **Not touched, files of others:** `W/integrations/EdrUnlinkedEndpoints.tsx`, `W/backup/VaultConfigDialog.tsx`, `W/backup/SLAConfigDialog.tsx`, `W/backup/VMRestoreWizard.tsx` (each works in one organization), `W/monitoring/MonitorEditor.tsx`, `W/pam/PamRuleModal.tsx`, `W/security/threats/**`.
- **No picker, but names devices without their organization:** `W/remote/RemoteDeviceLauncherPage.tsx` (own list over `useDeviceOptions`), `W/flows/editor/TargetSummary.tsx`.

## Deviations

1. `orgId` is optional in the shared type: lists built from other rows do not have it yet (lines, 2).
2. A device whose organization is not known is named without it. If one of several chosen devices is such a one, the question keeps its old words, without a number of organizations.
3. With one organization the question names the one device too, without the organization.
4. The organization is also shown in a dialog of one organization while the header stands on all.
5. Test device: the list is by name, and within each page read the online devices come first. Before, all online devices stood first. A later page goes below, so no row moves.
6. Test device, script of two systems: one list for each system is read, because the route takes one.
7. Test device: the device's own name is shown, with the host name behind it if it differs. Before, only the host name. The words for its state are those of the Devices list; the two own keys went (`testRunner.deviceStatus`).
8. Test device: a device that the script no longer runs on is let go at once when the systems of the script change.
9. The list does not say which helper a device has. For a run as the logged-in user the device itself is read (`GET /devices/:id`).
10. In two test files of other folders (`W/dr/DRPlanGroupCard.test.tsx`, and `W/filters/DeviceTargetSelector.test.tsx`) the made-up `stores/auth` got `registerOrgIdProvider`, because the picker now reads the organization store.

## Checks

| Check | Result |
|---|---|
| Web tests: folders `scripts`, `security`, `filters`, `dr`; every test that reads source from disk; every test that reaches the picker | 747 of 749 files passed, 15348 tests. The 2 others are the files of `W/backup/` named above: they do not load. With their lines put in for a trial, both pass (111 tests); the lines are not in the branch. |
| `npx astro check` in `apps/web` (runs in `pnpm pre-pr`) | passed |
| API tests, folder `A/routes/devices/` | 106 of 106 files, 2358 tests |
| API contract tests: site scope, integration suite coverage | 2 of 2 files, 20 tests |
| Integration tests of the route, real database (`deviceOptions`, `targetPickerCount`) | 2 of 2 files, 2 tests |
| `pnpm pre-pr` | 80 of 81 checks passed. The Go linter failed because the header `pcap.h` was missing here; with it installed, the linter run by itself found 0 issues. No Go file is changed. |

Not run: the whole web and API test suites, the other integration suites, the end-to-end tests. Nothing was tried with a real server or a real device; the browser runs used made-up answers.

### Seen red

| Test | Against the old code |
|---|---|
| `A/routes/devices/options.test.ts` | 1 of 24 failed (`orgId` missing) |
| `W/filters/DeviceOptionPicker.test.tsx` | 4 failed |
| `W/scripts/ScriptExecutionModal.deviceOwners.test.tsx` | 5 of 14 failed |
| `W/scripts/ScriptTestRunner.test.tsx`, "choosing among many devices" | 5 of 5 failed (the 4 tests added after the review were not run against the old code) |
| `W/security/SecurityScanManager.owner.test.tsx` | 3 of 3 failed |
| After the review: always-on helper, device not readable, search forgotten after a run | 3 of 3 failed with these parts taken out again |

### Review

One reader went through the finished diff and found 7 things. All 7 are repaired in the last commit: an empty list for a script of two systems, online devices first, a test that could not fail, the focus when the list opens, a search that stayed after a run, a message that had no meaning without the permission to list sessions, and the words of the "clear" button. There was no second reading of that commit.

## To look at in a browser

Data: two organizations with long names that differ only at the end ("Association of Independent Municipal Waterworks, Northern Region" and "… Southern Region"), each with a site and an online Windows device called `FRONTDESK-01`; a third device with another name.

1. Header on all organizations, **Scripts**, **Run** on a Windows script. Search `FRONTDESK-01`: both rows name their organization, at 360 px on several lines.
2. Same dialog, site choice: "organization · site", sorted by organization. Open it at 360 px: how the list of a native choice breaks long names depends on the system, and the made-up runs did not open it.
3. Tick one device, **Execute**: the question names device and organization. Tick the second: "2 devices of 2 organizations".
4. Open a saved script (edit page), **Test run**: open the device choice with the keyboard. The focus is in the search; Enter there saves nothing; arrow keys choose and keep the list open; Enter or Escape closes it and the focus is on the button.
5. Choose a device, reload the page: the same device is chosen and named.
6. Script for Windows and Linux, with more than 50 macOS devices that come first by name: the list shows Windows and Linux devices at once.
7. Needs a real device whose helper starts on demand, with two signed-in people: **Run as** "Logged-in user" offers **Target session**.
8. **Security → Scans**, tick one `FRONTDESK-01`: name and organization stand above **Start scan**. Tick both and start: the progress list names both (long names are still cut there: lines, 3).
9. A person who sees one organization only: steps 1 to 4 show no organization name.

## Decisions for the owner

1. **Should the dialog of a network change offer only devices of the organization of the event?** It offers those of the header now. Recommended: yes, `orgId: event?.orgId ?? currentOrgId ?? undefined` in `W/discovery/NetworkChangeDetailModal.tsx:51`.
2. **Should the test device list start with online devices only, as the run dialog does?** Recommended: no for now. The search finds a device at once, and a second line of controls would take room at 360 px.
3. **Should `GET /devices/options` take several systems in one request?** It would make the second list of a script of two systems unnecessary, and would also help the run dialog, which drops the other systems in the browser and can show an empty page. Recommended: yes, as its own small change.

## Lines for files of others

The lines of 1 were tried (both files pass). None of the others was compiled or run.

**1. Needed with this branch: `W/backup/`**

`SLAConfigDialog.test.tsx:7`
```ts
vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn() }));
```
`VMRestoreWizard.test.tsx:15`, as the first line of the object
```ts
  registerOrgIdProvider: vi.fn(),
```

**2. `L/hooks/useFilteredDeviceOptions.ts:38`** (`toOption`): without it the run dialog names no organization while an advanced filter is on.
```ts
  id: row.id,
  orgId: row.orgId,
```

**3. `W/shared/ProgressBar.tsx:103`** (`ProgressItemList`): long names wrap instead of being cut at the part that differs.
```tsx
            <span className="wrap-anywhere font-medium text-foreground">
```

**4. `W/monitoring/MonitorEditor.tsx`**: picker in place of the plain choice. `loadTestDevices` (257-265) goes.
```tsx
import { useDeviceOptions } from '@/hooks/useDeviceOptions';
import { DeviceOptionPicker } from '../filters/DeviceOptionPicker';
import { deviceOrgName, useDeviceOrgNamer } from '../filters/deviceOrganization';
import { deviceLabelWithHostname } from '@/lib/deviceDisplayLabel';

// 355, in place of useListLoad(loadTestDevices, testOpen); below the useState of testDeviceId
const [testSearch, setTestSearch] = useState('');
const testDevices = useDeviceOptions({ search: testSearch, includeIds: testDeviceId ? [testDeviceId] : [], enabled: testOpen });
const testDeviceOrg = useDeviceOrgNamer(testDevices.options);

// 957
const device = testDevices.options.find((d) => d.id === testDeviceId);
const deviceName = device
  ? deviceLabelWithHostname(device.displayName, device.hostname, testDeviceId, deviceOrgName(device, testDeviceOrg))
  : testDeviceId;

// 1084-1104, in place of the label, the select and ListLoadNotice
<p className="text-xs font-medium text-muted-foreground">{t('monitoring:editor.testDialog.selectDevice')}</p>
<DeviceOptionPicker
  result={testDevices}
  selectedIds={testDeviceId ? [testDeviceId] : []}
  onSelectedIdsChange={([id]) => { setTestResult(null); setTestDeviceId(id ?? ''); }}
  search={testSearch}
  onSearchChange={setTestSearch}
  selectionMode="single"
/>
```
The tests that use `monitor-editor-test-device` and `monitor-editor-test-devices` change with it. If Enter in the search would save the monitor, stop it as `ScriptTestRunner.tsx` does.

Small step, if the picker has to wait (262-265):
```ts
  const body = await response.json();
  const data = asList(body, 'devices').map((d: { id: string; hostname?: string; displayName?: string }) => ({
    id: d.id,
    name: d.displayName || d.hostname || d.id,
  }));
  return { data, truncated: Boolean(body?.pagination?.nextCursor) };
```

**5. Documentation, `D/features/scripts.mdx`**

In the steps of the run dialog, at the choice of devices:
> When you see devices of several organizations, each device names its organization under its name, and the site choice names the organization of each site. The confirmation names the device and its organization, or, for several devices, how many organizations they belong to.

Before "When you run a script from a single device" (line 167):
> In the **Test run** panel, open the device choice to search for a device. **Load more** reads the next devices. Online devices come first on each page. Breeze remembers the last device for each script on this browser.

`D/features/security.mdx:114`, after "and start the scan.":
> With one device chosen, its name stands above **Start scan**, with its organization when you see several.

## Release note

Devices with the same name in several organizations can now be told apart where you choose one: the list of devices names the organization, the run dialog names it in the site choice and in the confirmation, and a security scan names it above **Start scan**. The test device of a script is now found by a search.

## Pull request text

**Title:** fix(web): a device that is chosen says which organization it belongs to

### Summary

Many organizations have a device with the same name, for example `FRONTDESK-01`. Where a page lists devices of several organizations, a person could not see which one they chose.

- `GET /devices/options` answers with the organization of each device (`orgId`, a field that is added).
- The device picker shows "organization · site · system" when the list can hold several organizations. Long names wrap. With one organization the line is as before.
- Run dialog: the site choice names the organization of each site. The question names the one device with its organization, or the number of organizations of the chosen devices.
- Script editor: the test device is chosen in the device picker, with a search and "Load more", in place of one plain choice that held every device. With 2250 devices the page has 1421 elements instead of 3664.
- Security scans: the one chosen device is named with its organization above "Start scan".

New words are in all 8 languages.

### Linked Issues

Refs #14905

### Merge Danger

**Door:** two-way

**Blast radius:** the pages that choose a device (scripts, security scans and the other pages with the device picker)

### Type of Change

- [x] Bug fix

### Testing

- [x] Added new tests: route, picker, run dialog in 8 languages, test device, security scan
- [x] Browser with made-up large answers at 360 and 1280 px, English and German

### Checklist

- Page types: unchanged. Shared parts used: `DeviceOptionPicker`, `useDeviceOptions`, `ReadFailed`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.
- No setting, no table, no migration, no change to permissions.

## Round 2

Same branch, three commits on top of `eedbeff179`. No other branch was merged, no pull request is open.

| Point | State | Commit |
|---|---|---|
| A. Run dialog behind an advanced filter | fixed now: `orgId: row.orgId,` in `toOption`, with the missing tests | `8d918c41c7` |
| B. Arrow key in the test device list, script of two systems | fixed now: the chosen device is read apart, the two lists carry no `includeIds` | `ecd8833c89` |
| C. Enter on a row that is not marked | fixed now: Enter chooses the row and closes the list | `55e55673d6` |

### Seen red

| Test | Against the code before |
|---|---|
| `W/scripts/ScriptExecutionModal.deviceOwners.test.tsx`, "with an advanced filter on" | 2 of 2 failed: no row names its organization. The second has a device ticked before the filter was switched on. |
| `W/scripts/ScriptTestRunner.test.tsx`, "an arrow key leaves every row usable and in its place …" | failed: the rows are disabled |
| same, "chooses the remembered device again, and keeps its row …" | failed: the rows are others after the arrow key |
| same, "Enter on a row that is not marked chooses it" | failed: nothing is chosen |

Three more tests for two systems passed before and after. They hold what the repair could have broken: a search keeps the chosen device, also while it is still being read, and a device that is gone is let go.

### Tried in the browser (B and C)

Made-up large answers, 1280 px, English, script for Linux and macOS, "Load more" pressed once, real keys.

| | Before | After |
|---|---|---|
| Focus after the first arrow key | out of the list, on the page itself: your suspicion was right | on the chosen row |
| Rows disabled at once | 200 of 200 | 0 |
| Rows half a second later | 150 (50 loaded rows gone) | 200 |
| Arrow keys 2 to 4 | do nothing | choose the next row each time |
| Enter on a row that is not marked | closes, "Select a test device…" | the device is chosen and named |

### To know

- There is still one read for each arrow key, now for one device (`limit=1&includeIds=…`). It holds nothing up, and its state does not count for the list.
- If that one read fails, no message says so. A chosen device stays chosen. A remembered one that is not among the loaded rows is not chosen again until the page is loaded anew.
- A row that only this read gave stays on the first page until the search or the systems change, so nothing moves when the choice goes on or when "Load more" reads its own page.
- No new texts.

### Checks

| Check | Result |
|---|---|
| Web tests: folders `W/scripts`, `L/hooks`, `L/lib`, `L/locales`, and every test that reads source from disk (255 files) | 629 of 629 files passed, 11949 tests |
| `npx astro check` in `apps/web` | 7395 files, 0 errors, 0 warnings, 542 hints |
| `eslint` on the 5 changed files | nothing found |

Not run in this round: `pnpm pre-pr`, the API tests (no API file changed), the whole web suite. The two files of `W/backup/` stay red on this branch by itself; their lines are in the joined state. Nobody has read this round's changes.

### Corrected sentences

Pull request text, in the summary, in place of the sentence "Script editor: …":

> - Script editor: the test device is chosen in the device picker, with a search and "Load more", in place of one plain choice that held every device. It works with the keyboard alone: arrow keys go through the devices, Enter takes the one it stands on. With 2250 devices the page has 1421 elements instead of 3664.

Pull request text, in place of the sentence "Run dialog: …":

> - Run dialog: the site choice names the organization of each site. The question names the one device with its organization, or the number of organizations of the chosen devices. This also holds while an advanced filter is on.

Pull request text, "Testing": add "advanced filter" and "keyboard" to the list of new tests.

Release note, whole:

> Devices with the same name in several organizations can now be told apart where you choose one: the list of devices names the organization, the run dialog names it in the site choice and in the confirmation, also with an advanced filter, and a security scan names it above **Start scan**. The test device of a script is now found by a search, with the mouse or with the keyboard alone.

No longer needed or true above: the reason in "Deviations" 1 (the filtered list has `orgId` now; the field stays optional for lists given by the page), and "Lines for files of others" 1, 2, 3 and 5 and decision 1, which are in the joined state.
