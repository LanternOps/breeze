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

# Round 2

All seven points are done on `feature/15677-open-threats/wave-15687`. `main` was not merged, and no pull request was opened. Deviations 2 and 3 of the first round are gone, and so are its mistakes "FindingDrawer", "FindingList" and "Review threats".

| Point | What changed | Seen red before the change |
|---|---|---|
| 1. The drawer belongs to its list | `FindingDrawer` takes `orgId` and `deviceId`; `FindingList` gives it what it is fixed to. It asks with that organization and does not wait for the header. A finding of another device, or of none, says "This threat is not here … or it is not a threat of this device", without facts and actions. One new text in 8 locales. With nothing fixed it is as before. | 8 tests: header on another organization, on all, on none yet; a switch of the header; a finding of another device and of none; a late answer for the device before; what the list hands to the drawer |
| 2. Refresh in place | `FindingList` and `DeviceThreats` take `refreshToken` and `onChanged`. Ticks, page and a pending "Create incident" stay. The action history is read again through `onChanged`. | 11 tests, two with an answer that comes late |
| 3. Columns on a device's record | Device and Organization are not among the default columns there. A person can add them, and what was stored stays. | 2 tests. Two more guard and were not seen red for their own reason: a person can add the columns, and what was stored stays |
| 4. Endpoint cards | One effect does both reads, and each new read drops the one before it. If the newest fails while no cards are shown, the section says so; if cards are shown, they stay. | 2 tests: the old answer after the new cards; an action that is answered only after the move. "Old answer first" and "a failed read keeps the cards" were green before: they guard |
| 5. Action history | Reads have numbers. An answer never replaces one that was asked for later, and nothing asked for before an action counts after it. It is also read again when the organization changes. | 5 tests, all with deferred answers. "Answers slower than the time between two polls are still shown" was green before: it guards |
| 6. Two consoles of one vendor | Nothing changed, see below | none |
| 7. `DeviceSecurityStatus.tsx` | Quick scan is offered with `devices:execute`; unknown grants hide nothing. "Review threats" moves the focus and the page to the list, and is drawn only where the page gives it a list. | 3 tests in its own file, 2 on the tab |

**Point 2, two more cases.** The shared list ignores a new token while it loads or shows an error. Refresh would then do nothing on a list that could not be read, and an action answered during a load would leave the older answer standing. The new file `threats/useListReads.ts` sees to both: it reads once more after the load, and opens a failed list again. In that last case only, ticks on other pages are lost.

**Point 6, what the server would have to send.** `FindingDetail` names neither the connection nor the endpoint. It has `vendorLink`, which the drawer shows already, but it does not say which console it is. For findings of kind `edr` the server would have to send **`endpoint: { id: string; tenantName: string | null } | null`**:
- `id` comes from `edr_detections.endpoint_id`. The old list put a detection under its endpoint with it.
- `tenantName` is what the endpoint card shows beside the vendor, so a technician can match the two.
- The name of the connection itself is not a good choice: the spec (§4.3) keeps it from callers of an organization.

## The new properties, for W23 and W24

| Property | Contract |
|---|---|
| `FindingList.refreshToken?: number` | Count it up to read the rows again in place. Ticks, page, sort, filter and open questions stay. A list in an error state is opened again. It does not read an open drawer again. Start at any number; never count down. |
| `FindingList.onChanged?(): void` | Called after an action of a row, of the bulk bar or of the drawer is answered, also when the source refused it, and after "Create incident", also when there was one already. Not called for a question that was cancelled, nor for an incident that failed. The list reads itself again; the page reads only its own other parts. If the list was closed and opened while the action was sent, it can be called twice. |
| `FindingDrawer.orgId?: string` | The organization that the request names. Absent: the one of the header, and the drawer waits for it. |
| `FindingDrawer.deviceId?: string` | A finding of another device is "not here". Absent: no check. |
| `DeviceThreats.refreshToken`, `.onChanged` | Passed on to the list. They replace `refreshes` and `onActionSent` of round 1. |
| `DeviceThreats.ref` | The card, a region named "Threats on this device", which can take the focus. |
| `DeviceSecurityStatus.onReviewThreats?: () => void` | Where "Review threats" leads. Absent: the button is not drawn. |
| `DEVICE_FINDING_COLUMNS` in `findingColumns.tsx` | The default columns when `deviceId` is given. |

- **W23:** the texts of deviation 9 still wait in `devices.json`. Nothing else is left behind.
- **W24:** the docs do not name "Review threats" or the Quick scan of the status card. The two places named in round 1 stand.

## Still open

- **Deviation 8** (the note "coverage is partial" only when the list is empty) is as it was.
- The Breeze part of the drawer (rule, timeline, related threats) still asks for its details without naming an organization. The route reads the threat by its id and takes no organization, so it does not need one. Read in the code, not tried against a server.

## Checks of round 2

| Check | Result |
|---|---|
| `src/components/devices`, `src/components/security`, `src/locales`, `src/lib/i18n` and every web test that reads the source from disk (200 of 200 files), in two halves | 704 of 705 files and 13,453 tests passed, 1 todo. One file failed with 3 tests, because its mock of `stores/auth` had no store. The mock was fixed and that file ran again: 4 of 4 passed |
| ESLint on `components/devices` and `components/security` | clean |
| `pnpm pre-pr`, complete, on the last commit, web type check included | 61 passed, 0 failed, 0 skipped |
| Chromium with made-up answers at 390, 1024 and 1280 px | the page is never wider than the window; "Review threats" puts the focus on the list and brings it into view; a ticked threat stays ticked after Refresh; no Device or Organization column |

Two existing tests got a mock that keeps the real `stores/auth` beside its own request function: `DeviceSecurityStatus.readFailure.test.tsx` and `unknownProtectionState.test.tsx`. What they assert is unchanged.

No second reviewer ran in this round. **Not verified:** a real API or device, Playwright specs (none names a changed control), the whole web and API suites (left to CI), dark mode, and the other languages on screen.

## What to look at in a browser, round 2

1. **Header on another organization, device record, open a threat:** its details show. Switch the header: they stay.
2. **Put the `open=` key of another device's threat into the address:** "This threat is not here", nothing else.
3. **Tick two threats, press Refresh:** both stay ticked.
4. **"Review threats" in the status card:** the focus is on the list.
5. **A person without `devices:execute`:** no Quick scan.

## Decisions for the owner, round 2

1. **Should the server send `endpoint` for findings of the EDR framework?** Recommended: yes, as an addition to the server part. Until then two consoles of one vendor look the same in the list.

## Pull request text, round 2

It replaces the one above.

feat(web): the Security tab of a device has one threat list for all sources

```markdown
> **Merge only after the server part is on `main`:** `GET /security/findings`, `GET /security/findings/:kind/:id`, `POST /security/findings/incident` and `openFindings` in the dashboard's answer. Without it the list on this tab says that the server does not have it yet.

## Summary

- The Security tab of a device shows one list, "Threats on this device", in place of the separate Breeze, SentinelOne, Huntress and EDR framework lists. It is `FindingList`, fixed to the device and its organization, and so are the details it opens.
- An action of the list names the organization of the device and reads the action history again. Refresh reads the list in place: ticks, page and an incident that is being created stay.
- Isolate, release, scan, the endpoint cards and both histories send what they sent. The endpoint cards and the action history show only the newest answer.
- Full scan, quick scan, cancel, isolate and release are offered to people with `devices:execute`. "Review threats" goes to the list.

## Linked Issues

Closes #15687
Refs #15677

## Merge Danger

**Door:** two-way (revert the PR)

**Blast radius:** the Security tab of a device; the combined threat list and its details, which the Threats page will use too

## Type of Change

- [x] New feature

## Page and shared parts (`docs/agents/ui-coherence.md`, section 6)

- Page type: a tab of an existing record page; no new page.
- Shared parts: `FindingList` on `ObjectList` for the list, filter, selection, paging, row actions, questions, drawer and states.
- Added by hand: 0 tables, 0 overlays, 0 tab strips, 0 search boxes, 0 formatters. The tab's own lists of Breeze threats and of framework detections are gone.
- New nouns: none.

New properties:

- `FindingList`: `refreshToken` (reads the rows again in place) and `onChanged` (an action was sent and is answered)
- `FindingDrawer`: `orgId` and `deviceId` (what its list is fixed to)
- `DeviceSecurityStatus`: `onReviewThreats` (where the button leads)

## Testing

- [x] Added new tests
- [x] Manual testing (below)

Evidence:

- Web tests of `components/devices`, `components/security`, `locales`, `lib/i18n` and all 200 test files that read the source from disk: 705 files, 13,456 tests passed, 1 todo (one file was corrected and run again by itself).
- `components/shared` and `lib/__tests__` were run in full before the last changes, which touch neither folder.
- ESLint on the changed folders: clean. `pnpm pre-pr`, with the web type check: 61 passed, 0 failed, 0 skipped.
- The blocks and requests of the tab in the four combinations of its two switches were written as a test on the old code first.
- New behaviour was seen red first, or was broken on purpose once and turned its tests red. Answers that come out of turn are tested with deferred answers.
- In Chromium with made-up answers at 390, 1024 and 1280 px: nothing pushes the page sideways, the row actions stay visible, Quarantine asks and sends one request, a ticked threat stays ticked after Refresh, "Review threats" moves the focus to the list.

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
```
