| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Device, Security tab | W22: one threat list for all sources in place of the Breeze, SentinelOne, Huntress and EDR framework lists | fixed | `DeviceThreats` = `FindingList` with the device, its organization and a locked chip. Shows data only with the server part: needs the API |
| 2 | Device, Security tab | W22: the blocks and requests of the four switch combinations, as a test first | fixed | `DeviceSecurityTab.blocks.test.tsx`, committed first and green on the old code |
| 3 | Device, Security tab | W22: no filter, link or stored column set changes the device of the request | fixed | `DeviceThreats.test.tsx`; a link that names another device sends no request |
| 4 | Device, Security tab | W22: an action names the organization of the device, not the one of the header | fixed | tested for a Breeze and a SentinelOne threat |
| 5 | Device, Security tab | W22: EDR switch off: SentinelOne rows without actions | was fixed already | `findingActions.tsx` on `main` does it; kept by a test here |
| 6 | Device, Security tab | W22: without `devices:execute` no action, no isolate or release, no full scan, no cancel | fixed | see also "Private notes" |
| 7 | Device, Security tab | W22: after an action of the list, the action history is read again | fixed | the history itself shows only actions of the EDR framework |
| 8 | Device, Security tab | W22: after isolate or release, read the list again only if its rows can have changed | fixed | they cannot change, so it is not read again |
| 9 | Device, Security tab | W22: the tab and the keys of the list live side by side in the hash | fixed | sorted and filtered, reload, other tab, back: the same request |
| 10 | Device, Security tab | W22: the five states of the list leave the rest of the tab working | fixed | and a sixth: a server without the route, with Retry |
| 11 | Device, Security tab | W22: isolate, release, scan, endpoint cards, both histories send what they sent | fixed | their assertions are unchanged; see deviation 5 |
| 12 | Device, Security tab | Review: details of a threat when the header stands on another organization | left | `FindingDrawer.tsx`, not a file of this wave; see "Mistakes in files of other waves" |

# Handoff: wave W22, one threat list on the device's Security tab

- Branch: `feature/15677-open-threats/wave-15687`. **No pull request was opened**, as asked. Its title and text are below.
- **It may reach `main` only after the server part** (`GET /security/findings`, `GET /security/findings/:kind/:id`, `POST /security/findings/incident`). Without it the tab says "This server does not have the combined threat list yet", and the old lists are gone.
- No API file was changed.

## Deviations

1. **The chip needs one more small read** (`GET /devices/options`, one device). The tab gets no device name, and `DeviceDetails.tsx` is not a file of this wave. Until the name is there, or if it cannot be read, the chip says "This device". The list does not wait for it.
2. **Refresh opens the list again.** `FindingList` has no way to be told to read again. Filter, order and page stay (they are in the address); ticks go, and the loading state shows if the answer takes longer. If Refresh is pressed while "Create incident" is being sent, the new list does not know of it and is not read again after the answer. By the plan's contract a second attempt gets a 409.
3. **The action history is read again through `useThreatRequests`**, because `FindingList` does not report its actions.
4. **Scan history is not read again after a threat action.** It was before; such an action changes no scan.
5. **Waits in the existing tests** for the removed SentinelOne list were replaced. Tests of the removed lists went with them. What the tests of isolate, scan, cancel and the endpoint cards assert is unchanged.
6. **While the permissions are not known yet, scan and isolate stay visible**, as before.
7. **The grid of the tab has one column now**: the list needs the whole width.
8. **The old note "coverage is partial"** of the framework section went with its list. The combined list says it only when it is empty (reviewer's reading of `FindingSourceNotes.tsx`; not tried).
9. **Unused texts stay in `devices.json`**, which the plan keeps out of this wave. For W23, in all 8 locales:
   - `deviceEdrPanel`: `sentineloneThreats`, `loading`, `noSentineloneThreatsForThisDevice`, `unknownThreat`, `unknown`, `detected`, `promoteToIncident`, `huntressIncidents`, `noHuntressIncidentsForThisDevice`, `reported`
   - `deviceEdrGenericSection`: `openDetections`, `coverageHeading`, `severity.*`, `detectionStatus.*`
   - `deviceSecurityTab`: `detected`, `emptyThreats`, `loadingThreats`, `recentThreats`, `severity.*`, `threatStatus.*`
10. **Row count:** 50 with a pager, the default. `ui-coherence.md` gives no smaller number for a list in a record.

## Mistakes in files of other waves (not worked around)

- **`threats/FindingDrawer.tsx:47` and `:55`, mounted at `threats/FindingList.tsx:317`.** The drawer reads the finding with the organization of the header, not the one of the device. With the header on another organization than the device, the list and its actions work, but by the contract the details answer "not here". Read in the code, not tried against a server. Proposed: an optional `orgId` on the drawer, filled from `ownOrgId`, used in the key and the request, without the wait for the header. Best before this wave is released.
- **`threats/FindingList.tsx:203`.** On a device record the Device column always says the same, and it is shown by default. With "All organizations" the Organization column is too.
- **`threats/FindingList.tsx:203`.** No prop to read again in place and none that reports an action. With `refreshToken` and `onChanged` deviations 2 and 3 would go.
- **`security/DeviceSecurityStatus.tsx:417`.** The button "Review threats" does nothing. It could go to the list on the same tab.

## Private notes

- One private note for the orchestrator: `apps/web/src/components/security/DeviceSecurityStatus.tsx`.

## What the next waves must know

- **W23:** nothing on the device record uses `S1ThreatList.tsx` or `HuntressIncidentList.tsx` any more. The texts of deviation 9 can go.
- **W24:** `features/edr-integrations.mdx:355` says that GravityZone detections do not appear on the device's Security tab. They do once this wave and the server part are out. `deploy/environment.mdx:1036` describes the EDR switch.
- The list on the device has the test ids `device-threats` (card) and `device-findings` (list).

## What to look at in a browser

Needs the server part, and a web image with both switches on.

1. **A device with open threats of two sources, `#security`:** one list "Threats on this device", with a locked chip that names the device.
2. **Quarantine one:** the question names the threat and the device; afterwards the list is read again.
3. **Isolate, then release:** the question and the message as before; the list does not flicker.
4. **Sort by Found, filter by severity, reload, open another tab, come back:** the same list each time.
5. **Header on another organization than the device:** rows and actions work; open the details of a threat (see the drawer above).
6. **EDR switch off:** SentinelOne rows are there without actions.
7. **A person without `devices:execute`:** no row actions, no isolate, no full scan.
8. **An API without the route:** the list says so, with Retry; the rest of the tab works.

## Checks

| Check | Result |
|---|---|
| `src/components/devices`, `src/components/security/threats`, `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and every test that reads the source from disk (200 of 200 files), in one run | 769 of 769 files, 13,818 tests passed, 1 todo |
| The disk-reading tests, `security/threats` and the tab's tests again on the last commit | 220 of 220 files, 5,009 tests passed, 1 todo |
| `astro check` | 0 errors, 0 warnings |
| ESLint on `components/devices` and `components/security/threats` | clean |
| `pnpm pre-pr`, complete, on the last commit | 61 passed, 0 failed, 0 skipped |
| Layout in Chromium with made-up answers, both switches on, 390, 1024 and 1280 px | the page is never wider than the window; the row actions are visible; Quarantine asks, sends one request and the list is read again; the text for a server without the route shows at all three widths |
| Docs search for the changed controls | nothing to change in this wave; see W24 above |
| Playwright specs | none uses a control that was changed; none was run |
| API checks | not run, no API file changed |

**Seen red**

- After the change and before the tests were adapted: 19 failed, 26 passed, all in tests of the removed lists or waits for them.
- The new tests were written beside the code, so each behaviour was broken on purpose afterwards:

| Broken on purpose | Tests red |
|---|---|
| list without the organization | 7 |
| list without the device | 11 |
| the tab is not told of an action | 3 |
| Refresh does not reach the list | 2 |
| full scan and cancel without the permission | 1 |
| isolate without the permission | 2 |
| action history not read again | 2 |

**Review run: in-session reviewer subagent.** One round. It confirmed that the requests name the right device and organization and that isolate, release, scan and the histories send what they sent.
- Fixed: the body of a release request was not tested; a test title promised more than it checked.
- Recorded above, in files of other waves: the drawer, the partial coverage note.
- Recorded as a deviation: Refresh during "Create incident".
- Known: the server part must come first.

**Refused calls:** none.

**Not verified:** anything against a real API or a real device; the drawer with the header on another organization; the whole web and API suites (left to CI); dark mode; the other seven languages on screen.

## Release note

The Security tab of a device shows the threats of all sources in one list, with the same filters and actions for each of them. Isolate, release and scan are where they were.

## Decisions for the owner

1. **Should the drawer be fixed before this wave is released?** Recommended: yes, it is a small change in the two files named above. Otherwise a technician whose header stands on another organization cannot open the details of a threat.
2. **Should the list on a device hide the Device column by default?** Recommended: yes, in `FindingList`. Left as it is.

## Pull request text

feat(web): the Security tab of a device has one threat list for all sources

```markdown
> **Merge only after the server part is on `main`:** `GET /security/findings`, `GET /security/findings/:kind/:id`, `POST /security/findings/incident` and `openFindings` in the dashboard's answer. Without it the list on this tab says that the server does not have it yet.

## Summary

- The Security tab of a device shows one list, "Threats on this device", in place of the separate Breeze, SentinelOne, Huntress and EDR framework lists. It is `FindingList`, fixed to the device and its organization.
- An action of the list names the organization of the device and reads the action history again. Isolate, release, scan, the endpoint cards and both histories send what they sent.
- Full scan, cancel, isolate and release are offered to people with `devices:execute`.

## Linked Issues

Closes #15687
Refs #15677

## Merge Danger

**Door:** two-way (revert the PR)

**Blast radius:** the Security tab of a device

## Type of Change

- [x] New feature

## Page and shared parts (`docs/agents/ui-coherence.md`, section 6)

- Page type: a tab of an existing record page; no new page.
- Shared parts: `FindingList` on `ObjectList` for the list, filter, selection, paging, row actions, questions, drawer and states.
- Added by hand: 0 tables, 0 overlays, 0 tab strips, 0 search boxes, 0 formatters. The tab's own lists of Breeze threats and of framework detections are gone.
- New nouns: none.

## Testing

- [x] Added new tests
- [x] Manual testing (below)

Evidence:

- Web tests of `components/devices`, `components/security/threats`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and all 200 test files that read the source from disk: 769 files, 13,818 tests passed, 1 todo.
- `astro check`: 0 errors, 0 warnings. ESLint on the changed folders: clean. `pnpm pre-pr`: 61 passed, 0 failed.
- The blocks and requests of the tab in the four combinations of its two switches were written as a test on the old code first.
- Each new behaviour was broken on purpose once, and its tests turned red.
- In Chromium with made-up answers at 390, 1024 and 1280 px: nothing pushes the page sideways, the row actions stay visible, Quarantine asks and sends one request.

Left to CI: the whole web and API suites. No API file changed.

Not verified:

- against a real API or a real device
- Playwright specs were not run; none uses a control that was changed
- dark mode, and languages other than English on screen

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] States the page type, the shared parts and the count of hand-written parts

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXGq6ibXgkzfJAF29B7
```
