# HANDOFF: the browser tests follow the pages (devices, software, network)

Branch `fix/e2e-specs-devices-and-software`, from `origin/fix/shared-parts-joined-35`. Files only under `e2e-tests/`; no page is changed. Docker worked, so all 22 specs were run against a seeded product (`scripts/dev/wt-stack`), before and after the change.

**20 of 22 specs are green. Two are red on purpose: they show two real faults of the pages (findings 1 and 2).**

## The specs

"Before" is the unchanged spec on the base branch. "After" is the last full run.

| Spec | What changed | Before | After |
|---|---|---|---|
| `device-hardware-health` | product tour off | green | green (6 tests) |
| `device-reattach` | the two mocked routes also match with `?orgId=`; the request now has `expectedEvidenceLevel` (on purpose, #12641) | red | **red: finding 1**. Both tests green in a 1100 px high window |
| `device-record-groups` | product tour off | green | green (1) |
| `devices-list` | product tour off; a check for a part of the removed old list is out (it could never fail) | green | green (7) |
| `devices-list-v2` | the same | green | green (1) |
| `manual-assets` | ported from the removed `#list=classic` to the list of today: search by name, the name opens the edit dialog, Delete is in the row menu | red | green (1); see finding 3 |
| `manual-network-asset` | ported the same way; switches the Source column on in the chooser and off again; test address under `example.com` | red | green (1); see finding 4 |
| `network-device-truth` | the page object waits for the tab strip before it asks where the Monitoring tab is | red | **red: finding 2**. "All scan details" and "Health card" are green when run alone; "a polled printer" needs `E2E_SNMP_FIXTURE` and was skipped |
| `printer-supplies` | product tour off | green | green (1) |
| `patch-advisories-admin` | takes the platform admin flag through a shared helper, so that it can run beside `third_party_catalog` | green | green (3) |
| `patch-broken-install` | its seed file removes the waiting re-check of an earlier run; a second run on the same stack was refused | green, red on a second run | green (4) |
| `patch-held-versions` | product tour off | green | green (2) |
| `software-inventory-bulk` | sets the organization before the page loads, not through the switcher | green | green (1) |
| `software_deploy_ui` | product tour off | green | green (1) |
| `software_inventory_remove` | the same change of organization; waits for the "queued" state instead of reading it once | red now and then | green (4) |
| `third_party_catalog` | the page is for platform admins and the seeded admin is none: the spec makes it one and takes it back; waits until the search field works; looks up the whole package id (an ESR entry matches too) | red | green (3) |
| `vulnerabilities` | each test starts with the one seeded finding open again; the second test used it up for the third and fourth | red | green (4) |
| `custom-field-import` | the address keeps the state of the list behind `#import-values`; imports with "update", so that a second run works | red | green (1) |
| `remote-desktop-browser` | two mocked routes also match with `?orgId=` | green | green (4) |
| `script-cancel` | product tour off; an outdated comment in its page object | green | green (1) |
| `schedule-script` | product tour off | green | green (4) |
| `flows-editor` | product tour off | green | green (5) |

## Findings: the page seems wrong, the spec right (nothing changed)

The suggested lines are not tried.

### 1. The reattach dialog has no scrolling: on a laptop its buttons are outside the window

- **Where:** `apps/web/src/components/devices/ReattachDeviceDialog.tsx:42` (`<Dialog … maxWidth="2xl" className="p-6">`). By reading, the same holds for `AssignParkedDeviceDialog.tsx:324`, which shows the same form.
- **What a person sees:** in a 1280 × 720 window the heading is cut off at the top, and Cancel and Reattach lie below the lower edge. Nothing scrolls. The mouse cannot reach either button; by reading, Enter in the field for the name still sends the form.
- **Why not on purpose:** `Dialog.tsx` centres its panel in a fixed layer that does not scroll, and leaves the height to the caller. Other dialogs pass `max-h-[90vh] overflow-y-auto` or `alignTop`. This one never did (since e9158f0ad3, 2026-11-14), and no commit names it as a decision.
- **Seen red in:** `device-reattach`, "element is outside of the viewport". The same test passes in a window of 1100 px height.
- **Suggested line:** `className="p-6 max-h-[90vh] overflow-y-auto"` in both dialogs.

### 2. A network device without SNMP shows the heading "OIDs" with nothing under it

- **Where:** `apps/web/src/components/devices/networkDevice/OidTable.tsx:115` shows "not configured" only for `collection === null`. `apps/api/src/routes/monitoring.ts:356` never sends null: without an SNMP device it sends `deriveCollection({ … snmpDevice: null … })`, which has the status `never_polled` and no OIDs.
- **What a person sees:** on the Monitoring tab of a switch without SNMP, the heading "OIDs" and then at once the next section. "Poll status" says "Never polled" where nothing is set up.
- **Why not on purpose:** the text for this case is written, translated and unit tested, but no answer of the server leads to it. Page (eb07234255) and route (6cf25f59e6) were made on the same day, 2026-09-16, in two waves. The spec says so itself: "the honest state is 'not configured' — not an empty table that reads as 'nothing to report'".
- **Seen red in:** `network-device-truth`, "the Monitoring tab shows collection state…".
- **Suggested fix:** the route sends `collection: null` without an SNMP device, or the page treats "no OIDs and no SNMP device" as not configured. Check the other readers of `collection` first.

### 3. A manual asset has no Edit button in the Devices list

- **Where:** `apps/web/src/components/devices/list/deviceActions.ts:540` defines Edit as the button of a manual row, and `DeviceListView.ported.test.tsx:955` tests it with a handler. `DevicesPage.tsx:2021` gives handlers only to `connect`, `connect-with`, `terminal` and `edit-details`, so the button is never drawn.
- **What a person sees:** a manual row has only the "…" menu, and no Edit in it. Editing works by a click on the name, which nothing says. The card view still has an Edit button, as the old list had.
- **Why not on purpose:** b54e7c21a3 (2026-12-13) left the handler out because "View and Edit apply only to network and manual rows, which this wave does not read". The rows came later, the handler did not.
- **The spec** now edits through the name.
- **Suggested line**, beside the loop at `DevicesPage.tsx:2021`: `listV2Handlers.edit = async ([row]) => handleSelectDevice(deviceRowToLegacyDevice(row));`

### 4. The Source column of the Devices list shows the stored word in every language

- **Where:** `apps/web/src/components/devices/list/deviceColumns.tsx:246` with `assetTextCell` (`deviceColumnCells.tsx:225`).
- **What a person sees:** "manual", "scan" or "unifi" in small letters, in German or French too. The old list showed a translated label, for manual as a badge.
- **Why not on purpose:** dd365ff596 (2026-12-17) speaks only of showing a value instead of a dash. 9873d7a496 (2026-12-19) then removed `deviceList.source.*` from all 8 languages as unused keys. The export has the raw value too, and there a test expects it (`deviceColumns.test.tsx:633`).
- **The spec** checks the word without regard to capitals, so a label can come back without a change to it.

### Smaller, seen on the way

- Delete on one manual asset asks the question for several ("…1…") without the name of the asset. Shutdown and removal of one device ask by name (`ASKED_BY_NAME`, `DevicesPage.tsx:161`).

## Deviations

- Two specs stay red, as the brief asks. Both are serial files, so the tests after the red one do not run in a full run; they were run alone.
- New files: `helpers/onboardingTour.ts`, `helpers/platformAdmin.ts`, `pages/ManualAssetsPage.ts`. The last one is separate because `DevicesPage.ts` is shared with specs of others.
- `seed-broken-install.sql` is changed; only `patch-broken-install` reads it.
- After a run the seeded admin is always no platform admin, as the seed has it.

## Checks

| Check | Result |
|---|---|
| The 22 specs on a seeded stack, two workers, last full run | 64 tests: 58 passed, 2 failed (findings 1 and 2), 4 not run behind them |
| Those 4 alone | 3 passed, 1 skipped (`E2E_SNMP_FIXTURE`) |
| `device-reattach` in a 1100 px high window (a copy, not committed) | 2 of 2 passed |
| Unit tests of `e2e-tests` | 8 of 8 files, 71 tests |
| Web tests that read the source from disk | 217 of 217 files, 5,019 tests |
| `npx astro check` in `apps/web` | 7,099 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 73 passed, 0 failed |
| `tsc` in `e2e-tests` | 3 errors, none in a file of this branch (`topologyFixtures.ts`, `topologyWorkerFixture.ts`, `ai-agents.spec.ts`) |
| API, contract and integration tests | not run: no file under `apps/` changed |

One reviewer read the difference. Five of its six points are fixed: three in the platform admin helper, the waiting for "queued", and the Source column. The sixth is a line for `DevicesPage.ts` below. The stack is torn down.

## What was seen red

- Before the change, 8 of the 22 specs: `custom-field-import`, `device-reattach`, `manual-assets`, `manual-network-asset`, `network-device-truth`, `software_inventory_remove`, `third_party_catalog`, `vulnerabilities`.
- On a second run on the same stack: `patch-broken-install` and `custom-field-import` (left-over data), `manual-network-asset` (the row was not on the first page).
- `software_inventory_remove`, the drawer: the page was watched while it opened. A switch through the organization switcher loads the content again after the new name shows, and writes the address a second time. An address set in between can be lost. I saw that second write, not the loss itself in the same run.

## To look at in a browser

1. Window 1280 × 720. Data: a device with a reinstall candidate (the banner "possible replacement"). Open Reattach: heading and buttons are cut off (finding 1).
2. The same dialog from the holding area ("Assign" on a parked device with a candidate): is it cut off too? Only read, not seen.
3. Data: a network asset of the type Switch without SNMP. Monitoring tab: empty "OIDs" section (finding 2).
4. Data: one manual asset. Devices, segment Manual: no Edit in the row or its menu (finding 3).
5. Data: one asset typed in by hand and one found by a scan. Language German, Source column on: the words are not translated (finding 4).

## Decisions for the owner

1. Finding 1: give the two dialogs a height and scrolling, or let `Dialog` do it for all. **Recommendation:** the two dialogs now, because it is one line each; the shared part as its own change.
2. Finding 2: change the route or the page. **Recommendation:** the page, because other readers may rely on `collection` being there.
3. Finding 3: a button, or only the name. **Recommendation:** the button, which is defined and tested already.
4. Most of these specs run in no pull request. **Recommendation:** run them each night on a seeded stack; the 22 take about four minutes with two workers.

## Lines for files of others

**Browser tests**

- `e2e-tests/tests/sites-reachability.spec.ts:185-194` and `:278-284` use `gotoClassicAgents`, `rowSelect` and `bulkMoveSite` of the removed old list. By reading they must fail; not run. In the list of today: `devices-list-v2-table-select-agent:<id>` in the row, then the site move in the bulk bar (`devices-list-v2-bulk-action-move-site`, or under `devices-list-v2-bulk-more`).
- `e2e-tests/pages/DevicesPage.ts`: after that, take out what belongs to the old list: `gotoClassic`, `gotoClassicAgents`, `editButton`, `deleteButton`, `deleteAsset`, `confirmDeviceAction`, `countLine`, `countParts`, `statusChip`, `noMatches`, `rowCell`, `rowSelect`, `bulkMoveSite…`. Then `ManualAssetsPage.ts` can go into it.
- `e2e-tests/fixtures.ts`, in `authedPage` after `const page = await ctx.newPage();`, for all specs at once (then `helpers/onboardingTour.ts` and its lines in the specs can go):
  `await page.addInitScript(() => localStorage.setItem('breeze-onboarding-complete', 'true'));`

**Test ids that pages do not have**

- `deviceColumns.tsx:246`: the Source cell, for example `device-${r.id}-source`.
- `SoftwareCatalog.tsx`: the buttons "Add package" and "Bulk deploy".
- `AddPackageModal.tsx`: name, version, the two choices of source, the download address, Create.
- `VariableInput.tsx`: the warning about an unknown variable, the button that inserts one.
- `DeviceGroupsPage.tsx`: the checkbox of a group's card.
- The fields for the parameters of a script (`script-parameters`).

**Comment**

- `apps/web/src/components/devices/devicesDialogHash.ts:4` still names `list=classic`; that state is gone.

**Documentation:** none needed.

## Release note

None. Only tests changed.

## Pull request text

test(e2e): the devices, software and network specs follow their pages

Refs #14905

The browser tests of the Devices list, manual and network assets, patches, software and remote desktop described pages that have changed since. Eight of the 22 specs failed on a seeded stack.

- **Ported to the pages of today:** manual assets and network assets use the shared Devices list instead of the removed old one. Mocked routes and addresses allow for the chosen organization and the state of the list.
- **Safe to run again and side by side:** specs put their data back, set the organization before the page loads, and share the platform admin flag without taking it from each other.
- **Product tour:** it no longer opens over a page under test.

20 of the 22 specs pass. Two stay red because they show faults of the pages: the reattach dialog does not scroll, so its buttons are out of reach in a 720 px high window (`device-reattach`), and a network device without SNMP shows an empty "OIDs" section (`network-device-truth`).

Only files under `e2e-tests/` change.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mm2ZRhKiJYuNqt17R3
