| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Posture (`/devices/posture`), the devices behind a product | 16, two actions only | fixed | `FleetPostureDrillDown.tsx` on `HostedDeviceList` |
| 2 | Posture, "Never scanned" and "Stale scans" | 16, two actions only | fixed | `FleetPostureScanList.tsx` on `HostedDeviceList` |
| 3 | CIS checks (`/cis-hardening#baselines`), the devices of a failed check | 16, two actions only | fixed | `CisCheckDevices.tsx` on `FixedRowsDeviceList` (`HostedDeviceList` with the page's own rows). The ticked rows' "Request remediation" is under **More** now, see Deviations |
| 4 | Monitors (`/alerts/monitors/<id>#activity`), the covered devices | 16, two actions only | fixed | `MonitorDevicesList.tsx` on `FixedRowsDeviceList`. The list "Removed or not available" stays without device actions, on purpose: the server does not name those devices |
| 5 | Partner (`/partner`), devices of all organizations | 16, two actions only | fixed | `PartnerDevices.tsx` on `HostedDeviceList` |
| 6 | Findings (`/fleet`), the devices of a finding | 16, no handlers at all | fixed | `FindingMembersList.tsx` on `HostedDeviceList` |
| 7 | Findings (`/fleet`), the figure "Deployments" | 25, counts the active ones only | fixed | The label is "Active deployments". No list shows exactly those rows, so the figure stays without a link |
| 8 | Findings (`/fleet`), a row of the list | 25, the organization is text | fixed | `FindingsFeed.tsx`: `EntityLink` beside the row's button, not inside it |
| 9 | Findings (`/fleet`), the drawer of a finding | 25, the organization is text | fixed | `FindingDrawer.tsx`: `EntityLink` |

Nothing was fixed already: on the base (`edf514efbf`) every page above still had the problem.

# Handoff: devices in reports have the same actions as everywhere

- Branch: `fix/report-lists-full-actions`, from `origin/fix/shared-parts-joined-15` at `edf514efbf`. `origin/main` was not merged.
- No pull request was opened, as asked. Title and text are under "Pull request text".

## What was asked for and where it stands

- All device actions in the lists of posture, CIS checks, monitors, Partner and findings: done.
- What a list shows beside the name, its order, filters, pages and addresses stay: done. The ids, hash prefixes, presets, columns and default sorts are the same values as before.
- After an action the list shows the new state: done and tested for all six lists.
- One test per list (all permissions: Connect, Reboot, Maintenance; read only: none): done, `components/devices/reportListActions.pages.test.tsx`.
- "Deployments" and the organization of a finding: done.

## How the two lists with their own rows work

CIS checks and monitors get their rows from an answer of their own, not from the device list's query.

- `components/devices/FixedRowsDeviceList.tsx` hands such rows to `HostedDeviceList` as `staticRows`.
- `components/devices/useFixedRowFacts.ts` reads the status, maintenance and site of these devices from `GET /devices/options`, and reads them again after an action.
- When that first read fails, or the person may not read devices, the list keeps to what is safe without these facts. CIS: Connect, Run script, Deploy software. A monitor whose device states are unknown offers none, as before. A monitor whose devices' organizations are unknown offers Connect and Run script.
- When only the read after an action fails, the list says so, keeps its actions and offers Retry.

## Deviations

1. **Scripts offered (Partner, and posture and partner-wide monitors in "All organizations").** Run script used to offer the scripts of the one organization whose devices are ticked. `HostedDeviceList` offers those of the organization in the header, or of all organizations when it names none. On `/partner` with organization B in the header, ticked devices of A are offered B's scripts; the server refuses such a run with `script_org_mismatch`, and the message says so. Two existing tests held the old behaviour: one in `PartnerDashboard.organizations.test.tsx` was removed and one rewritten there, and one assertion was dropped in `FleetPostureReport.list.test.tsx`. See decision 1.
2. **CIS, ticked rows.** "Request remediation" was a button in the bar and is now under **More**, because the bar shows the Devices list's own three first. In the row it still stands beside the menu. See decision 2.
3. **Connect is in the row menu, not beside it,** in the CIS and monitor lists. Their own action ("Request remediation", "Show episodes") keeps that place.
4. **`staticRows` goes through a wider type.** `HostedDeviceListProps` does not name it, though the host's settings are passed on as they are. The tests fail if that stops.
5. **Agent version on fixed rows.** Neither answer names it. Without one, Lock and Send message would claim that the agent is too old. `FixedRowsDeviceList` fills in the lowest version that can lock, so the server decides and leaves out an older agent. No such list offers the version as a column. Send message may therefore show an old agent as able to get the message until the server answers.
6. `useListDeviceActions` lost its "all matching" part (nothing used it any more) and gained Connect.

## What the shared parts and the API lack

- `DevicesPage.tsx:313`, in the `Pick` of `HostedDeviceListProps.list`: add `| 'staticRows'`. Then `FixedRowsDeviceList` needs no wider type.
- `DevicesPage.tsx:547`: `orgId: pinnedOrgId ?? undefined` could follow the ticked devices: remember their one shared organization when Run script opens, and pass that, or `null` when they have several. `useListDeviceActions.tsx` does this (`pickedOrgId`).
- `DeviceListView.tsx:976`: `const leads = (a: DeviceAction) => a.primary === true && !a.surfaces.includes('bulk');` A page's primary bulk action cannot lead the bar. Dropping the second condition would change other pages, so it was not tried.
- `GET /devices/options`: `agentVersion` on each option would end the stand-in of deviation 5.
- `FleetPostureReport.tsx`: its counts are not read again after an action in a list below them. Its read replaces the whole report with the loading state, which would close the list.
- `HostedDeviceList` reads the filter choices (sites, groups) also for fixed rows, which have no filter bar of that kind. If that read fails, its notice stands above the list.

## Review

Review run: in-session reviewer subagent. It reported two medium and four low findings. All six were fixed:

1. A monitor of another organization than the header's offered Deploy software, which runs in the header's organization. Now it does not. Tested.
2. A failed read after an action replaced the monitor's list with the plain one and stopped what it was following. Now the list stays. Tested.
3. A device that was not asked about yet could count as unknown to the server for a moment. Tested in `useFixedRowFacts.test.ts`.
4. The comment on the agent version named Lock only. Corrected; see deviation 5.
5. The notice of a failed read on `/fleet` still used the old title "Deployments". Corrected, and the old text removed from all 8 languages.
6. The failed read after an action had no test for CIS. Added.

## Seen red first

- The six "offer Connect, Reboot and Maintenance" tests: the lists offered only `run-script`, `deploy-software`, `start-chat`, or only `start-chat`.
- The six "show the new state after an action" tests: no maintenance action was there.
- The label of the deployments, and the two organization links: no such text, no such link.
- The read-only tests passed before the change too, as they must.
- The tests for review findings 1, 2, 3 and 6 were written together with their fixes. Each fix was then taken out again, and its test failed.

## Checks

- Tests (`cd apps/web && npx vitest run …`) of `components/{devices,cisHardening,monitoring,partner,fleet,shared}`, `lib/__tests__`, `lib/i18n`, `locales` and every web test that reads the source from disk: **893 of 893 files passed**, 15,674 tests passed, 1 todo.
- `astro check`: 0 errors, 0 warnings. It ran before the fixes of the review; the typecheck in `pre-pr` ran after them.
- `pnpm pre-pr`, after the last code change: 68 passed, 0 failed, 0 skipped
- Docs (`apps/docs/src/content/docs`): no text names a control that changed, so nothing was changed there.
- API checks: not needed, nothing was changed there.
- Refused calls: none.

## Not verified

- Nothing was looked at in a browser. Widths 390, 1024 and 1280 were not measured.
- No Playwright spec was run. None uses the test ids of these lists or of the findings' rows.
- The whole web suite, and everything of the API, are left to CI. Nothing under `apps/api`, `packages/` or `components/shared` was changed.

## What to look at in a browser

1. `/devices/posture`, a product with devices: open it. The row has Connect beside the menu; the menu has Reboot and Enable maintenance mode. Turn maintenance on: the status in the row changes, version and last scan stay. Needs an organization with a detected product.
2. Same page, "Stale scans" or "Never scanned" (a count above 0): the same.
3. `/cis-hardening#baselines`, open a baseline, then a failed check: "Request remediation" beside the menu, Connect first in the menu. Tick a row: "Request remediation" is under More. Needs a baseline with a failed check.
4. `/alerts/monitors/<id>#activity`, a monitor with devices: "Show episodes" beside the menu, Connect first in it. Turn maintenance on: the state of the monitor stays and the status changes. Needs one covered device; a removed device too, to see the list "Removed or not available" without device actions.
5. The same monitor of organization A with B in the header: no Deploy software.
6. `/partner`: Connect beside the menu, the security score still there. Repeat with an organization in the header: no Deploy software, and see decision 1 for Run script.
7. `/fleet`, open a finding with devices: tick a device. The bar stays at the top of the drawer while it scrolls. Choose Reboot and press Escape: only the question closes.
8. `/fleet`, the list: press the organization, its record opens; press anywhere else in the row, the finding opens. Check hover, Tab order (row, then organization) and a long organization name at 390 px.
9. `/fleet`, the figure reads "Active deployments". Needs one deployment that is under way, and one that is finished.
10. A person with read permission only: none of Connect, Reboot, Maintenance, Run script in any of these lists.
11. All of these at 390, 1024 and 1280 px: nothing pushes the page sideways and the row's menu is visible. The drawers (3 and 7) are the narrowest.

## Decisions for the owner

1. Which scripts should Run script offer for ticked devices of one organization? Recommendation: those of that organization, everywhere, with the change to `DevicesPage.tsx:547` above. It also helps the Devices list, OneDrive and the security lists in "All organizations".
2. Should "Request remediation" stand in the bar again for ticked devices of a CIS check? Recommendation: yes, with a small option of `DeviceListView` that lets a page name the action that leads its bar.
3. Should the posture counts be read again after an action in a list? Recommendation: yes, in a later package, without the loading state.

## For the next waves

- A list with rows of its own takes `FixedRowsDeviceList`, and `useFixedRowFacts` when its answer lacks the device's state. `onDevicesChanged` has to read those rows again.
- `useListDeviceActions` is only for a list whose device facts cannot be read.
- A row that opens something and also holds a link: see `FindingRow`. The button lies under the text and takes its name from it.

## Release note

Devices listed in the posture report, a failed CIS check, a monitor, the Partner page and a fleet finding now have the same actions as in the Devices list: Connect, reboot, maintenance and the rest, for one device or for several. On the Findings page, the organization of a finding opens its record.

## Pull request text

Every device action in the lists of posture, CIS checks, monitors, Partner and findings

```markdown
Refs #14905

## What changes

The devices in these places now have every action of the Devices list (Connect, Run script, reboot, maintenance, site, groups and the rest), in the row and for ticked rows:

- Posture report: the devices behind a product, "Never scanned" and "Stale scans"
- CIS: the devices of a failed check
- Monitors: the covered devices
- Partner: the devices of all organizations
- Findings: the devices of a finding

They use `HostedDeviceList`, as the OneDrive and security pages do. What each list shows beside the name stays, and so do its order, filters, pages and addresses. After an action the list shows the new state.

CIS checks and monitors have rows of their own. `FixedRowsDeviceList` hands these to the same list, and `useFixedRowFacts` reads the devices' status, maintenance and site. When that cannot be read, the page says so and offers Retry.

On the Findings page (`/fleet`):

- The figure reads "Active deployments", which is what it counts.
- A finding's organization is a link to its record, in the list and in the drawer.

## Good to know

- Run script offers the scripts of the organization in the header, or of all organizations, as in the Devices list. Before, Partner and posture offered those of the ticked devices' organization.
- "Request remediation" for ticked devices of a CIS check is under **More**. In the row it stays beside the menu.

## Evidence

- `npx vitest run` over the changed folders, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every test that reads the source from disk: 893 of 893 files, 15,674 tests passed, 1 todo
- New: `reportListActions.pages.test.tsx` (each of the six lists: all permissions, read only, the new state after an action) and `useFixedRowFacts.test.ts`
- `astro check`: 0 errors
- `pnpm pre-pr`: 68 passed, 0 failed, 0 skipped
- Review run: in-session reviewer subagent

## Not verified

- Not looked at in a browser; the widths 390, 1024 and 1280 px were not measured
- No Playwright spec was run; none uses the changed controls
- The rest of the web suite and all API suites are left to CI. Nothing in the API changed

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## Result per point

- **16**: closed
- **25** (the two parts named in the brief): closed

## Round 2

Decision 1 of the first round, as the product owner took it. Where this section differs from the text above, this section is right: deviation 1, decision 1, the lines about `DevicesPage.tsx:313` and `:547` under "What the shared parts and the API lack", deviation 4, and step 6 of the browser list (Run script).

The work is commit `3c34734026` on `fix/report-lists-full-actions`. This handoff branch holds only the report and starts from the commit before it.

### What changed

| page | Run script now offers |
|---|---|
| Partner, posture, findings, CIS, monitors, Devices list, and every other page with `HostedDeviceList` | the scripts of the one organization that all chosen devices share, for one row and for ticked rows |
| the same, devices of several organizations | the scripts of all organizations, whatever the header names |
| the same, "all matching" | those of the list's organization when the list is of one. In a list of several organizations: as before (the header's), unless every matching device was on a page that was shown; then as for ticked rows |
| a list that is pinned to one organization | no change: those of that organization |

- `DevicesPage.tsx`: a state for the organization, a small `openScriptRun`, and its two callers. Nothing was moved.
- `DevicesPage.tsx`: `staticRows` is named in `HostedDeviceListProps.list`. `FixedRowsDeviceList.tsx` needs no wider type any more.
- In the Devices list with an organization in the header, the request for the scripts now names that organization itself. The scripts are the same.
- Tests: the two on `/partner` and the assertion in the posture report are back. New on `/partner`: one row, and "all matching" with a device that was never shown. New in the posture report: "all matching" in a list of one organization.

### Seen red

Five tests failed before the change and pass after it:

- `/partner`, organization B in the header: ticked devices of A (the request named no organization); devices of two organizations (the header's organization was not left out); one row (no organization).
- Posture report: ticked devices, and all matching (no request named the organization of the devices).

The test "stay those of the header for all matching devices when one of them was never shown" passed before too, as it must: it holds what stays.

### Checks

- `npx vitest run` over `components/{devices,partner,monitoring,cisHardening,fleet,onedrive,security}` and every web test that reads the source from disk: **821 of 821 files passed**, 15,332 tests passed, 1 todo. Run in two halves.
- `pnpm pre-pr`, after the last code change: 68 passed, 0 failed, 0 skipped
- Not verified: nothing was looked at in a browser, and no Playwright spec was run. No second review was made for this round.

### To look at in a browser

`/partner` with organization B in the header. Open Run script for a device of A from its row, then for two ticked devices of A: the scripts of A are listed, and a run starts. Tick a device of A and one of C: the scripts of all organizations are listed. Needs a script that belongs to A only and one that belongs to B only.

### Corrected sentences of the pull request text

In "Good to know", the first point is no longer true. Replace it with:

```markdown
- Run script offers the scripts of the organization that the chosen devices share, also when the header names another one. For devices of several organizations it offers the scripts of all. This holds for the Devices list and every page that uses `HostedDeviceList`.
```

In "Evidence", add below the first point:

```markdown
- After the change to Run script: `npx vitest run` over `components/{devices,partner,monitoring,cisHardening,fleet,onedrive,security}` and every test that reads the source from disk: 821 of 821 files, 15,332 tests passed, 1 todo
```

The `pnpm pre-pr` line there now reads: 68 passed, 0 failed, 0 skipped.

### Release note, one more sentence

Run script now offers the scripts of the organization that the chosen devices belong to, also when another organization is chosen in the header.
