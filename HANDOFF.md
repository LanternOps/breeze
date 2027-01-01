# Handoff: one device, the same actions and questions in list, grid and record

Branch `fix/device-actions-one-way`, from `origin/fix/shared-parts-joined-19`. No pull request was opened. `origin/main` was not merged.

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Devices list, row menu | D6 questions and names | fixed | End maintenance, Lock, Reboot, safe mode, Shut down ask with the name; Wake runs at once |
| 2 | Devices list, bulk bar with one tick | D6 questions and names | fixed | asks like the row; several devices keep the number |
| 3 | Devices list, grid card | D6 questions and names | fixed | End maintenance asked nothing before; it asks now |
| 4 | Device record | D6 questions and names | was fixed already | `DeviceActions.tsx` `getModalConfig` asks with the name and `useDeviceRecordActions.tsx` runs Wake at once. Added here: the questions of Shut down and safe mode say when the command is queued, and the toast of a queued command and of a failure name the device |
| 5 | Lists of other pages built on `DevicesPage` (partner, fleet, monitoring, CIS, OneDrive, security, sites, organizations) | D6 questions and names | fixed | same component; their tests ran |
| 6 | Devices list, row menu | D7 Wake and "Run script when online" | fixed | Shut down had the same difference and follows the connection too |
| 7 | Devices list, grid card | D7 the same | fixed | same registry |
| 8 | Device record | D7 the same | was fixed already | `withConnection` in `deviceConnection.ts`, used by `DeviceActions.tsx` |
| 9 | Devices & Assets, row | D11 menu of a network asset | fixed | open, Open Web UI, Edit monitoring settings |
| 10 | Devices & Assets, card | D11 the same | fixed | replaces the one "View" button |
| 11 | Site record, Devices tab | D11 the same | fixed | `SiteDevicesTab.tsx` mounts `PinnedDeviceList` of `DevicesPage` |
| 12 | Devices & Assets and site record | D11 pause or resume | needs the API | the row has no SNMP facts, see "Missing API fields" |
| 13 | Devices & Assets, status cell | D15 words of a network asset | fixed | filter and export keep their words, as decided |
| 14 | Devices & Assets, card | D15 the same | fixed | the coloured dot has the word as its title and for screen readers |
| 15 | Network asset record, Settings, Identity | K6 read-only | fixed | values shown, one line says why |
| 16 | Network asset record, Settings, Monitoring | K6 read-only | fixed | the same; Add check follows `alerts:write` |
| 17 | Network asset record, Settings, Link | K6 read-only | fixed | the same |
| 18 | Network asset record, Settings, Approve, Dismiss, Delete | K6 | was fixed already | they follow `devices:write` in the Danger section |

**Each point in one word**

- D6: **closed**
- D7: **closed**
- D11: **open**: pause and resume are missing in Devices & Assets and on the site record until the API sends the SNMP facts of a row.
- D15: **closed**
- K6: **closed**

## What was asked and where it stands

- Same actions and questions for one device in list, grid, bulk bar and record: done.
- Menus that follow the connection during maintenance: done.
- The menu of a network asset in the device lists: done without pause and resume.
- Discovery's status words: done.
- Read-only settings of a network asset: done.

## Deviations

1. Files changed outside the list: tests only, except one docs page. `NetworkDeviceDetailPage.test.tsx` (its auth mock), `DeviceDetailPage.actionsTable.test.tsx`, `DeviceDetailPage.commandDelivery.test.tsx`, `deviceMenus.parity.test.tsx` and `components/security/deviceBulkActions.pages.test.tsx` (new wording or the question of one device), `locales/humanizedKeyBaseline.json` (one entry of a removed text), `apps/docs/.../features/devices.mdx`.
2. One ticked device now uses the request for one device, not the bulk request. That gives the same result text as on the record.
3. The network menu stands in every list built on `DevicesPage`, not only on the two pages named. Pickers and other lists do not get it (`networkAssetActions` on `DeviceListView` is opt-in).
4. An empty list of web pages in a row can mean "none found" or "not looked yet". The button is therefore offered, and a press finds out.
5. An organization switch also closes an open question about one device, several devices, or deleting manual assets.
6. The brief's rule for a `renderToString` test was not used: no part of the page frame changed.

## What to look at in a browser

Look at 390, 1024 and 1280 px; the width of the card's first line with Open Web UI beside the name matters most.

1. Devices, a device with a display name, online. Row menu, Reboot and Lock: the question names "Display name (HOSTNAME)". Same on the card and with one tick.
2. The same device in maintenance. End maintenance from row, card, one tick and record: one question with the name. Two ticked devices: the question has the number.
3. A device that is offline and can be woken. Wake from the row, the card and one tick: no question, a toast with the name. Several ticked: a question.
4. A device in maintenance that is switched off for longer than five minutes. Row menu: Wake and "Run script when online", no Shut down.
5. One ticked offline device, Shut down from the bulk bar: the question says that the command is queued. A quarantined device: that it waits for the approval.
6. Devices & Assets with class Network, an asset with an address whose scan found a web page, one without a page, one without an address. Row and card: the menu, and Open Web UI for the first two; the second says that there is no page.
7. The same on a site record, Devices tab.
8. Status of a network asset that responds, one that does not, one not verified: the words in the cell, and as a title on the dot of the card.
9. A network asset's Settings as a person who has only `devices:read`: Identity, Monitoring and Link show values and one line, and nothing to save.
10. Sign in as a person without row actions, class Agent: the table has no empty last column.

## What the next waves must know

- `commandQueuedMessage` and `commandWaitsSentence` (`devices/commandQueuedMessage.ts`) hold the words for a queued command of one device. The record and `DevicesPage` both use them.
- `deviceStatusKey` (`devices/list/deviceStatusWords.ts`) gives the status word by class.
- In `DevicesPage`, `onlyName(devices)` is null for several devices and for a device the list never loaded, whose hostname is its id. Use it before naming a device in a result.
- `renderRowActions` of `ObjectList` replaces the menu of every row, so `DeviceListView` draws the standard `RowActions` itself for the other classes.
- The registry action `view` has no handler in any list now.

## Missing API fields

On a network row of `POST /devices/query` (`apps/api/src/services/deviceListQuery/rows.ts`, type in `packages/shared/src/types/deviceList.ts`):

- `snmp: { configured: boolean; isActive: boolean }`: gives pause and resume.
- `webPagesState: 'unchecked' | 'none' | 'found'`: hides Open Web UI where the scan found no page.
- `approvalStatus` is not needed today: the list holds approved assets only.

## Lines I would add to files that are not mine

- `devices/list/deviceRowToLegacyDevice.ts`: `webPages: row.webPages,` and, later, `snmp: row.snmp,` (with the fields in `deviceTypes.ts`). The card would then need no extra props.
- `devices/networkDevice/reachabilityCopy.ts`: export `STATE_KEYS`, so that `deviceStatusWords.ts` need not repeat the three keys.
- `devices/bulkSiteMove.ts`: no change; `DevicesPage` hands it devices that already carry the full name.

## Release note

Wake, End maintenance, Lock, Reboot and Shut down now ask the same way in the Devices list, on its cards and on the device page, and always name the device. Network assets have their menu (web page, monitoring settings) in the Devices list and on site records, and show the same status words as in Discovery.

## Decisions for the owner

1. Pause and resume of SNMP polling from the Devices list needs two facts from the API. Recommendation: send `snmp` with each network row; the web part is then one line.
2. The filter says Online and Offline where a network asset's cell says Responding and Not responding. Decided that way; recommendation: keep it, since the filter serves every class.
3. Bulk results for several devices count them and name only failures. Recommendation: keep it.

## Pull request text

Title: `fix(web): one device gets the same actions and questions in list, grid and record`

````markdown
Refs #14905

One device now gets the same actions and the same questions in the list, on the grid card, in the bulk bar and on its own page.

**What changes**

- **Wake** of one device runs at once. **End maintenance** asks with the device's name: from the row, the card, the record and the bulk bar with one tick. Several devices keep the question with the number.
- Lock, Reboot, Reboot in safe mode and Shut down of one device name it. When the command is queued, the question says so (not online, in maintenance, quarantined).
- Questions, toasts and results call a device "Reception PC (DESKTOP-7F3K)".
- The toast of a queued command says which command, for which device, and when it runs or expires.
- The row and card menus follow the connection during maintenance: Wake for a device that is not connected, Shut down for one that is, and "Run script when online" as on the record.
- A network asset in Devices & Assets and in every list built on `DevicesPage` (the site record among them) has the menu it has in Discovery: open the asset, Open Web UI, Edit monitoring settings. In the table and on the card.
- The status of a network asset reads Responding / Not responding / Unverified in the cell and on the card. The filter keeps its words.
- Settings of a network asset: Identity, Monitoring and Link are read-only for a person who may only view devices, with one line that says why.
- An organization switch closes an open question about a device of the former organization.

**No new tables, endpoints or settings.** Web and one docs page only.

**Evidence**

- `npx vitest run` over 1,043 of the 3,487 web test files: the changed folders, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, the pages that host the list, and every test that reads source from disk. 1,040 files passed; 3 still expected former texts or the former request, were adapted and then passed.
- New tests were seen failing first, among them: read-only settings (8), status words of a network asset (6), menus by connection (3), menu of a network asset (6), no empty action column (1).
- `npx eslint` on the changed files: clean. `astro check`: 0 errors.
- `pnpm pre-pr` after the last code change: 67 passed, 1 did not finish: the API typecheck was stopped before its end. Nothing under `apps/api` or `packages/` changed; that check is left to CI.

**Not verified**

- Nothing was looked at in a browser; the layout at 390, 1024 and 1280 px was not measured.
- Playwright specs were not run. No spec or page object refers to a test id that this PR removes.
- Against a real agent: delivery of Wake, Lock and queued commands.

**Left to CI:** the rest of the web suite, the API typecheck and suites, the integration suites and Playwright.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mhc7f6J88yUHNNXET7
````

## Review

Review run: in-session reviewer subagent, on the diff against `origin/fix/shared-parts-joined-19`, before the last four commits (the fixes themselves were not reviewed again). It reported five findings, all fixed:

1. The toast of a queued Lock on a quarantined device lost its expiry. It now says it, and a queued reboot says both the approval and the expiry.
2. Shut down and safe mode of a connected device in maintenance did not say that the command is queued. The question says it now, on the record too.
3. The maintenance toast could show a device id where the list never loaded the device. It counts there instead.
4. An unused import in `LinkSection.tsx`.
5. Tests for 1 and 2 were missing.

Found by me after the review and not reviewed again: an empty action column for a person without row actions. Fixed with a test.

## Checks

| check | result |
|---|---|
| Web tests, 1,043 of 3,487 files, in four parts | first run 1,040 files passed, 3 failed: `DeviceDetailPage.commandDelivery.test.tsx` (1 test), `security/deviceBulkActions.pages.test.tsx` (13), `locales/humanizedKeyRegression.test.ts` (1). All three are adapted and passed when run again. No source file changed after the first run, only tests and the baseline list |
| `npx eslint` on the changed files | clean |
| `astro check` | 0 errors |
| `pnpm pre-pr` after the last change | 67 passed, 1 failed: `typecheck @breeze/api` was killed before its end (SIGKILL), so it has no result. Nothing under `apps/api` or `packages/` changed. Left to CI |
| Docs search | `features/devices.mdx` has a new paragraph on one device and on the network asset menu |

**Seen red first:** K6 8 tests; D15 6; D11 6; D7 3 (the new tests against the former registry); the empty action column 1. For D6 the 17 existing tests that described the former questions failed after the change and were rewritten; the new D6 tests were written after the code and were not seen red.

**Refused calls:** none.

## Not verified

- Nothing was looked at in a browser, so the layout at 390, 1024 and 1280 px is unmeasured.
- Playwright specs were not run. No spec or page object refers to a test id that was removed, so none was changed.
- No run against a real agent.
- The API typecheck has no result, see above.
- The rest of the web suite and all API and integration suites were not run.
