# Handoff: discovery and the network asset page say what is really known

- PR: #15329, https://github.com/LanternOps/breeze/pull/15329 (base `main`, head `fix/discovery-pages-say-more`)
- Three commits: one for each page, one with the fixes from the review. `main` had not moved, so nothing was merged in.

## Findings

Tests are in `apps/web/src/components/discovery/` and `apps/web/src/components/devices/`.

| Page | Finding | Result | Test |
|---|---|---|---|
| `/discovery` | F2 | fixed | `DiscoveryPage.profiles.test.tsx`: a profile that is switched off is paused, not active |
| `/discovery` | F5 | fixed | `NetworkBaselinesPanel.truth.test.tsx`: says how many of all are shown, and loads the rest |
| `/discovery` | F7 | fixed | `DiscoveryJobList.test.tsx`: a failed / cancelled scan shows no percentage the server did not send; shows no host count the server did not send |
| `/discovery` | F8 | fixed | `NetworkBaselinesPanel.truth.test.tsx`: the group "one baseline" |
| `/discovery` | F10 | fixed (an unusual stored zone was already kept, #15036) | `DiscoveryPage.profiles.test.tsx`: names the zone of the schedule; `DiscoveryPage.profileEdit.test.tsx`: offers every time zone, and saves the one that was chosen |
| `/discovery` | F11 | fixed | `DiscoveredAssetList.truth.test.tsx`: the group "how old the state is" |
| `/discovery` | F13 | fixed | `DiscoveryJobList.test.tsx`: the assets and the profile name are links to that profile; `NetworkBaselinesPanel.truth.test.tsx`: "Changes" is a link to the changes of this baseline |
| `/discovery` | F14 | fixed | `DiscoveredAssetList.truth.test.tsx`, `DiscoveryJobList.test.tsx`, `NetworkChangesPanel.filters.test.tsx`: a filter survives a reload; `DiscoveryPage.profiles.test.tsx`: Back brings both back |
| `/discovery` | F16 | fixed | `DiscoveredAssetList.truth.test.tsx`: the group "approving and dismissing several" |
| `/discovery` | F17 | fixed | `DiscoveryJobList.test.tsx`: the group "cancelling a scan" |
| `/discovery` | F18 | fixed | `NetworkChangeDetailModal.test.tsx`: links the alert instead of showing its id; shows the state before and after in words |
| `/discovery` | F22 | fixed | `NetworkChangeDetailModal.test.tsx`: names no internal permission; `NetworkBaselinesPanel.truth.test.tsx`: a refused action names no internal permission |
| `/devices/network/[id]` | F2 | fixed | `NetworkDeviceDetailPage.test.tsx`: reads the monitoring again after a change in the settings dialog; `networkDevice/useAssetMonitoring.test.ts`: keeps the newest answer |
| `/devices/network/[id]` | F3 | fixed | `networkDevice/NetworkDeviceStats.test.tsx`: says that the lowest supply / the ports figure is stale; never shows a reading without a time as current |
| `/devices/network/[id]` | F5 | fixed | `networkDevice/health/GenericHealth.test.tsx`: says that a walked OID has more values than the one shown |
| `/devices/network/[id]` | F7 | fixed | `networkDevice/NetworkChecksSection.test.tsx`: links a check to the monitor that runs it; `networkDevice/IdentityCard.test.tsx`: links the discovery profile to its row |
| `/devices/network/[id]` | F9 | fixed | `networkDevice/NetworkChecksSection.test.tsx`: opens the form of a new check for this device |

No finding was wrong.

## Release notes

- Discovery: paused profiles and baselines, long baseline lists, failed scans, time zones and the age of an asset's state are shown as they are; filters stay after Reload and Back; links open only what they name; bulk decisions and cancelling a scan report their result.
- Network asset page: monitoring figures refresh after a settings change, old readings say how old they are, values with more rows say so, and checks, the discovery profile and "Add a check" open the right place.

## Left

- F18, the title of the alert: the change answers with the alert's id only, so the link reads "Open alert". Smallest server change: send the alert title with a network change.
- F17, stopping a running scan: cancelling marks the job and drops results that arrive later; the agent is not told. The question says so. Smallest server change: send the agent a stop for that job.

## Review

Review run: in-session reviewer subagent. Eight findings and one weak test, all confirmed against the code and fixed. The list is in the review comment on the PR.

## Checks

| Check | Result |
|---|---|
| `src/components/discovery`, `src/components/devices`, `src/components/shared` | 526 files, 8322 passed |
| `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 106 files, 1854 passed, 1 todo |
| API contract tests (`npx vitest run contract`) | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr`, after the last code change | 57 passed, 0 failed, 0 skipped; lint and `astro check` of web included |

Seen red on main's sources: 54 tests for `/discovery` and 11 for the network asset page. Seen red before the review fixes: 12. All failed for the reason the test names.

## Refused or changed calls

- No GitHub call was refused.
- The comment `@strix-security review` was sent with exactly that body, but GitHub's stored copy has a "Generated by Claude Code" footer that was added on the way. If the review did not start, post the line by hand.

## Not verified

- Nothing was seen in a browser: neither page, in no language, on no screen size.
- No Playwright spec was run. None uses a changed text or control, so none was changed. Their type check could not start because the packages of `e2e-tests` are not installed here.
- The rest of the web suite, the API unit suite, the API typecheck and the integration suites are left to CI. CI had not finished when this was written.
- The translations were not read by a native speaker.

## Decisions for the owner

- A cancelled scan, like a failed one, shows no percentage. The finding named only failed scans.
- "Changes" on a baseline keeps the default filter "unacknowledged". Should it show all changes?
- A click on a tab opens it without filters; only Reload, Back and links keep them.
- A job without a profile links nowhere.
- "Last seen" of an asset is empty when the server sent no time. It no longer falls back to the time the record was changed.
- "Add a check" is shown only to a person who may create monitors.
- A save in any section of the settings dialog reads the monitoring again, not only a save under Monitoring. (Replaced in round 2, point 8.)

## Round 2

Head of the PR: `eec5d3d2f6`. Two commits were added. `main` had not moved, so nothing was merged in. Every point held in the code.

| Point | What changed | Red first | Test |
|---|---|---|---|
| 1 | After no answer or a 5xx, a warning says that the outcome is not known, and the list is read again. The ticks stay | yes | `DiscoveredAssetList.truth.test.tsx`: after a 504 / a lost connection it says that the outcome is not known |
| 2 | The list names the stored zone; UTC only when none is stored | yes | `DiscoveryPage.profiles.test.tsx`: names a zone this browser does not know as it is stored |
| 3 | Only the years 1970 to 9999 are a start time; anything else is no filter | yes, also in an eastern time zone, where it threw | `NetworkChangesPanel.filters.test.tsx`: takes no start time outside the years of the field |
| 4 | Own-key test for status and type, and in the change dialog | yes | `DiscoveredAssetList.truth.test.tsx`: ignores a status / type that is no choice |
| 5 | "Loading…" while the profiles are read, "Profile name not available" after a failure, on Assets, Jobs and Network changes | yes | "a profile without a name" in `DiscoveredAssetList.truth.test.tsx` and `DiscoveryJobList.test.tsx`; `DiscoveryPage.profiles.test.tsx`: says that the name of a profile is loading; `NetworkChangesPanel.filters.test.tsx`: is not called unknown |
| 6 | Yes or No | yes | `NetworkChangeDetailModal.test.tsx`: says whether the scan saw it |
| 7 | The typed text goes when the filter is another than this field set | yes | `NetworkChangesPanel.filters.test.tsx`: a newer start time from the address |
| 8 | The Monitoring tab uses the page's read, so a save reads once. Only a save under Monitoring and a move to another site read again | yes (2 reads instead of 1, and 2 instead of 0) | `NetworkDeviceDetailPage.test.tsx`: reads the monitoring again after a save that changes monitoring / that does not |
| 9 | The read after an action, and the emptied baseline form, use what is set now | yes | `NetworkBaselinesPanel.truth.test.tsx`: after an action it reads the site that is set now; `NetworkChangesPanel.filters.test.tsx`: after an action it reads with the filters that are set now |
| 10 | An answer older than the one shown is dropped | yes | `DiscoveryJobList.test.tsx`: a poll that began before the cancel |
| 11 | Above 200 the limit and the number ticked are shown, and both buttons are off | yes | `DiscoveredAssetList.truth.test.tsx`: says the limit before the request |
| 12 | Five tests, no change of behaviour | no: the behaviour was right. Each was seen red with that behaviour broken on purpose | sends only the ticked rows that are shown; an answer from before a delete; an answer for the old site; reads all again when the total moved; Back brings the filter back (real history entries) |

### Results

| Check | Result |
|---|---|
| `src/components/devices`, `src/components/discovery` | 428 files, 6894 passed |
| `src/components/shared`, `src/components/discovery`, after the last code change | 127 files, 1874 passed |
| `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, after the last code change | 106 files, 1854 passed, 1 todo |
| API contract tests | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr`, after the last code change | 57 passed, 0 failed, 0 skipped |

The first run of `src/lib/i18n` had one failure: the key check could not tell the namespace of two texts. The second commit fixes that. It changes one file of `components/discovery`, so `src/components/devices` was not run again after it.

### Not verified

- Nothing was seen in a browser, and no Playwright spec was run.
- CI had no failure but had not finished when this was written.
- The new translations were not read by a native speaker.

### To know

- The settings dialog still reads its own form again after a save. "Once" in point 8 is about the page.
- A click on the Monitoring tab reads the monitoring again, as before. Back and Forward to that tab do not; they show the page's last read with its age.
- The site move counts as a save that changes monitoring because the server changes the checks of the asset with it.

## Round 3: found in a browser

Commit `c27a8768d3`, the head of the PR. `main` had not moved. All four points held in the code. No review was asked for, as the message says.

| Point | What changed | Test, and red first |
|---|---|---|
| 1 | `monitoring/MonitorEditor.tsx`: values filled in from the address or from the device are the starting state of a new monitor. What the person changed before the device was read stays, and still counts as unsaved. The "watch this service / process" links use the same form and are fixed with it | `MonitorEditor.leave.test.tsx`: 5 new. Red: the device check and the service. The other 3 (device not readable, a name or a timeout changed before the device was read) guard what was right already |
| 2 | `discovery/NetworkChangesPanel.tsx`: with a site, profile, type, state, "Since" or baseline filter it says "No change events match the selected filters." with a button "Clear filters", which does the same as "Reset filters". The hint that a profile records no changes stays below it | `NetworkChangesPanel.filters.test.tsx`: 9 new, 8 red. The ninth guards the hint |
| 3 | `devices/networkDevice/NetworkChecksSection.tsx`: "ICMP ping", "TCP port", "HTTP check", "DNS check", the texts the monitor form has. An unknown type is shown as it was sent | `NetworkChecksSection.test.tsx`: 4 new, all red |
| 4 | `discovery/DiscoveryProfileForm.tsx`: daily, weekly and monthly are not saved while the time is empty. "Enter a start time." is beside the field, which gets the focus | `DiscoveryProfileForm.test.tsx`: 4 new, all red |

Two new texts ("Clear filters", "Enter a start time.") are in all 8 locales.

### Results

| Check | Result |
|---|---|
| `src/components/discovery`, `monitoring`, `shared` | 181 files, 2550 passed |
| `src/components/devices/networkDevice`, `NetworkDeviceDetailPage`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 139 files, 2278 passed, 1 todo |
| `pnpm pre-pr`, with lint and type check of the web app | 57 passed, 0 failed, 0 skipped |

Point 1 was also tried in Chromium with made-up API answers: the old form asks on Back without a change, the new one does not, and it asks after the name was changed.

### Not verified

- Points 2, 3 and 4 were not seen in a browser. Point 1 was not tried against a real API.
- The other tests of `src/components/devices` and the API contract tests were not run by hand again; nothing they cover was changed.
- CI had no failure but had not finished when this was written.
- The new translations were not read by a native speaker.

### Left, not asked for

- Without a filter the tab shows only unacknowledged changes. When no profile records changes it then says "No change events recorded yet.", also if acknowledged ones exist.
- An emptied "Day of month" in the discovery profile is saved as day 1 without a message, like the start time was.
