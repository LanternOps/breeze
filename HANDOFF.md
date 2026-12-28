# Handoff: security scans and threats

PR: #15645 https://github.com/LanternOps/breeze/pull/15645 (branch `fix/scan-and-threat-pages-say-more`, `Refs #14971, #14905`). Not merged, no issue closed.

## Round 2

All six points held against the code. The new tests are in `apps/web/src/components/security/`.

| # | point | result | where | test |
|---|---|---|---|---|
| 1 | "Part of a sweep" led to the first page of the sweeps; none for a running scan | fixed | `FleetScans.tsx`. The scan names its sweep but not the group, so the sweep is read when the button is used, and the address becomes `#sweeps&group=...`. It is a button, because there is no address before that read. | `FleetScans.cancel.test.tsx`: "leads to the group of its sweep" (waiting, running), "stays here and says so", "does not lead away once another filter was chosen" |
| 2 | two files with one rule on one device could not be told apart | fixed | new `ThreatPath.tsx` (row and card), `ThreatActionDialog.tsx` (whole path; every caller that passes a path gets it) | `VulnerabilitiesPage.rows.test.tsx`: "Two files that match one rule on one device" |
| 3 | rows of the former filter or page could be acted on | fixed | `FleetScans.tsx`, `sweeps/SweepsPanel.tsx`; the same for the pages of `VulnerabilitiesPage.tsx`. An open question goes away with its rows. | `FleetScans.cancel.test.tsx`: "takes no action on the scans of the former filter"; `sweeps/SweepsPanel.groups.test.tsx`: "nothing can be done with the rows of the former page"; `VulnerabilitiesPage.rows.test.tsx`: "takes no action on the threats of the former page" |
| 4 | Restore on a quarantined threat; ticking goes with the right to run actions | fixed | new `threatActions.ts`, used by `ThreatDetail.tsx`, the menu and the bar | `VulnerabilitiesPage.rows.test.tsx`: "offers Restore", "offers no action for a removed / restored threat", "Ticking threats" |
| 5 | a sweep and its group could be cancelled at the same time | fixed | `sweeps/SweepsPanel.tsx`, in both directions, also from the list | `sweeps/SweepsPanel.groups.test.tsx`: "Overlapping cancels" |
| 6 | a refused group cancel | fixed | `sweeps/SweepsPanel.tsx`, `sweeps/sweepsApi.ts`, `useHeldUntilRead.ts`. Says that nothing was cancelled and why; the list is not read again and Cancel is free at once. | `sweeps/SweepsPanel.groups.test.tsx`: "A group the server refuses to cancel" |

Missing tests, all added: groups over several pages, overlapping cancels, slow change of filter or page, two threats with one name, Restore, and Back from page 2 of the threats (`threatAddress.test.tsx`, Threats tab of `/security/scans`). Also Back and Forward between two pages of sweeps. The tests for groups over several pages, Back from page 2, and Back and Forward passed before the change: they add cover, they did not find a fault.

Changed in older tests: those that tick threats now sign in a person who may run commands on devices (`VulnerabilitiesPage.test.tsx`, `threatFilterBar.test.tsx`, `security403Sweep.test.tsx`). The test that expected disabled actions on a quarantined threat expects Restore now.

## Findings (round 1)

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/security/scans` | F6, newest 50 sweeps only | fixed | The API has pages: 50 to a page, with the total. The page is in the address (`sweeps.page`). |
| 2 | `/security/scans` | F7, a waiting scan cannot be cancelled | fixed | Same request and permission as the device's Security tab, after a question. A scan of a sweep shows "Part of a sweep" (see round 2, point 1), because the server cancels it only with its sweep. |
| 3 | `/security/scans` | F8, no Refresh button | fixed | The part after "Remains". Seen on `main`: the lists already read themselves again (`useFleetScans.ts`). |
| 4 | `/security/scans` | F13, sweeps cancelled without a question | fixed | One and all. Names the sweeps and the number of devices, and says what a device that has its scan does. |
| 5 | `/security/scans` | F14, skip reasons only on hover, as a code | fixed | Written in the row, with the number for each reason. |
| 6 | `/security/scans` | F16, threat count and rule sets are plain text | rule sets: fixed; threat count: needs the API | Rule sets link to their editor. For the count see below. |
| 7 | `/security/vulnerabilities` | F5, numbers count only what the filters leave | fixed | Each number says "Matching the filters" while a filter is on; for one device it says which numbers are not counted. |
| 8 | `/security/vulnerabilities` | F10, no menu for the threat or the device | fixed | Two menus, in the table and on the card. |

None of the eight was fixed completely on `main` already.

## Needs the API
- F16, the number of threats a sweep found: `GET /security/threats` has no parameter for a sweep, so no link can open the same rows that the number counts.
- Not needed, but simpler: the group of its sweep in each scan of `GET /security/scans` would save the read behind "Part of a sweep" and make it a plain link.

## Look at in a browser (at 390, 1024 and 1280 px)
Round 1 was looked at in a browser by the reviewer, as the request for round 2 says. New since then:
- `/security/vulnerabilities`: a long path in the row and on the card, its bubble on hover, focus and touch, also in the last row; the menu of a quarantined threat; the page of a person who may only read.
- `/security/scans`: "Part of a sweep" on a waiting and on a running scan.
- `/security/scans#sweeps&group=...`: the message after a refused group cancel.

## Decisions for the owner
1. **`components/security/sweeps/` was edited.** The brief leaves "every other file of `components/security/`" to other work, and also says how sweeps are to be cancelled and paged. Findings 1, 4, 5 and 6 are only in `SweepsPanel.tsx`, so I took the specific instruction. Changed there: `SweepsPanel.tsx` and its test, and `sweepsApi.ts`; new: `SweepCancelDialog.tsx` and `SweepsPanel.groups.test.tsx`. If other work is on its way in that file, expect a conflict. The "scans page" commit holds nearly all of it.
2. The numbers of the Threats page say that they are filtered; they do not count all threats. Counting all would need a second read of the list for each change.
3. The page of the sweeps is a key of its own, read in `SweepsPanel.tsx`, because `scansHash.ts` was not to be changed. It could move into that grammar later.
4. The device menu on the Threats page has no Connect: the shared menu leaves it out for a button beside it. Not added, to keep the row narrow.
5. The Threats tab of `/security/scans` has the same rows without these menus. The finding named only the Threats page.
6. A person limited to some sites is offered Cancel only on sweeps they started, as the route decides it.
7. `ThreatDetail.tsx` was edited in round 2, only to take its list of actions from the shared file.
8. Restore is not offered for several threats at once: it puts a file back that can be harmful, so each has a question of its own.
9. The question for many threats still names the first five and counts the rest, with the paths of those five.
10. The page of `/security/vulnerabilities` is not in the address (the page on the Threats tab of `/security/scans` is), so Back to it from a threat shows page 1. It was so before and is left as it is.
11. The rows of the Threats tab of `/security/scans` (`ThreatList.tsx`) are unchanged: no path in the row and no menu. Its question does show the path.

One private note for the orchestrator: `apps/web/src/components/security/VulnerabilitiesPage.tsx`, `ThreatList.tsx` and `ThreatDetail.tsx`.

## Review
Round 1: in-session reviewer subagent, on the diff to `main`. One important finding, fixed: a sweeps page past the end trapped Back. Minor, fixed: Cancel was free again before the list was read; no read after a failed sweep cancel; Refresh showed no work beside a failure notice; the wording of the "running" number in the sweep question; who is offered Cancel on a sweep; one Italian label. The two gaps it named (Back and Forward between sweep pages, return from a group to page 2) have tests since round 2.
Round 2 answers an independent review; no further reviewer subagent was run on it.

## Checks (round 2, final tree)
- `pnpm pre-pr`: 61 passed, 0 failed, 0 skipped (includes ESLint and `astro check` for the web app).
- `vitest run src/components/security/ src/components/dashboard/__tests__/countParity src/components/devices/DeviceSecurityTab`: 1,324 passed (71 files).
- `vitest run src/components/devices/pageFilterFieldLabels src/lib/__tests__/ src/lib/i18n src/locales`: 1,996 passed, 1 todo (108 files).
- Seen failing first: 31 of 50 tests before the first round, 6 of 44 for its review, 17 of 82 for the second round.

## Seen red
- Round 2: 17 of 82 tests before the code, for a missing group link, path, Restore, hold or message.
- Before the code: 31 of 50 tests in `SweepsPanel.test.tsx`, `FleetScans.cancel.test.tsx` and `VulnerabilitiesPage.rows.test.tsx`, for a missing question, pager, link, button, menu or caption.
- After the review: 6 of 44 (Back past the last page, Cancel held until the read, limited person, Refresh beside a failure, wording).
- `translationCoverage.test.ts` for both French locales, by two new "Actions" strings; the shared `common:labels.actions` is used now.

## Refused calls
None. A comment posted from here gets a footer added after its text, so the `@strix-security review` comment is not that line alone. If no review starts, post the line by hand.

## Not verified
- Round 2 was not looked at in a browser by the author.
- No Playwright spec uses a changed control; none was adapted and none was run.
- Whole web suite, API suites and integration suites: left to CI, whose result was not known when this file was written. No API or shared code was changed.

## Release note
Security: scans that wait can be cancelled from IOC Scans, sweeps ask before they are cancelled and are listed in full, skipped devices show why, and threats show the path of their file and have menus for the threat (quarantine, remove, restore) and its device.
