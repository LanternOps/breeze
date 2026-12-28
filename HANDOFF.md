# Handoff: security scans and threats

PR: #15645 https://github.com/LanternOps/breeze/pull/15645 (branch `fix/scan-and-threat-pages-say-more`, `Refs #14971, #14905`). Not merged, no issue closed.

## Findings

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/security/scans` | F6, newest 50 sweeps only | fixed | The API has pages: 50 to a page, with the total. The page is in the address (`sweeps.page`). |
| 2 | `/security/scans` | F7, a waiting scan cannot be cancelled | fixed | Same request and permission as the device's Security tab, after a question. A scan of a sweep shows "Part of a sweep" and a link, because the server cancels it only with its sweep. |
| 3 | `/security/scans` | F8, no Refresh button | fixed | The part after "Remains". Seen on `main`: the lists already read themselves again (`useFleetScans.ts`). |
| 4 | `/security/scans` | F13, sweeps cancelled without a question | fixed | One and all. Names the sweeps and the number of devices, and says what a device that has its scan does. |
| 5 | `/security/scans` | F14, skip reasons only on hover, as a code | fixed | Written in the row, with the number for each reason. |
| 6 | `/security/scans` | F16, threat count and rule sets are plain text | rule sets: fixed; threat count: needs the API | Rule sets link to their editor. For the count see below. |
| 7 | `/security/vulnerabilities` | F5, numbers count only what the filters leave | fixed | Each number says "Matching the filters" while a filter is on; for one device it says which numbers are not counted. |
| 8 | `/security/vulnerabilities` | F10, no menu for the threat or the device | fixed | Two menus, in the table and on the card. |

None of the eight was fixed completely on `main` already.

## Needs the API
- F16, the number of threats a sweep found: `GET /security/threats` has no parameter for a sweep, so no link can open the same rows that the number counts.

## Look at in a browser (at 390, 1024 and 1280 px)
- `/security/scans`: a queued scan, a scan waiting for an offline device, and a scan of a sweep under Active scans; the Cancel question; Refresh.
- `/security/scans#sweeps`: an active sweep with skipped devices (reasons, fixed action column, Cancel question); a group of several organizations (Cancel all); more than 50 sweeps (pager, Back).
- `/security/vulnerabilities`: with "Active" on, then with a device chosen (captions of the numbers); both menus on an active and on a quarantined threat, also on the card.

## Decisions for the owner
1. **`components/security/sweeps/` was edited.** The brief leaves "every other file of `components/security/`" to other work, and also says how sweeps are to be cancelled and paged. Findings 1, 4, 5 and 6 are only in `SweepsPanel.tsx`, so I took the specific instruction. Changed there: `SweepsPanel.tsx` and its test; new: `SweepCancelDialog.tsx`. If other work is on its way in that file, expect a conflict. The "scans page" commit holds nearly all of it.
2. The numbers of the Threats page say that they are filtered; they do not count all threats. Counting all would need a second read of the list for each change.
3. The page of the sweeps is a key of its own, read in `SweepsPanel.tsx`, because `scansHash.ts` was not to be changed. It could move into that grammar later.
4. The device menu on the Threats page has no Connect: the shared menu leaves it out for a button beside it. Not added, to keep the row narrow.
5. The Threats tab of `/security/scans` has the same rows without these menus. The finding named only the Threats page.
6. A person limited to some sites is offered Cancel only on sweeps they started, as the route decides it.

One private note for the orchestrator: `apps/web/src/components/security/VulnerabilitiesPage.tsx` and `ThreatList.tsx`.

## Review
In-session reviewer subagent, on the diff to `main`. One important finding, fixed: a sweeps page past the end trapped Back. Minor, fixed: Cancel was free again before the list was read; no read after a failed sweep cancel; Refresh showed no work beside a failure notice; the wording of the "running" number in the sweep question; who is offered Cancel on a sweep; one Italian label. Not covered by a test: Back and Forward between two sweep pages, and returning from a group to page 2.

## Checks
On the merged tip of this branch:
- `pnpm pre-pr`: 61 passed, 0 failed, 0 skipped (includes ESLint and `astro check` for the web app).
- `vitest run src/components/security/`: 1,208 passed (66 files).
- `vitest run src/lib/__tests__/ src/lib/i18n`: 1,243 passed, 1 todo (78 files).
- `vitest run` for the changed components and `src/locales`: 756 passed (38 files).

Before the last merge of `main` and the review fixes: `src/components/shared`, 1,530 passed (103 files). No shared component is changed.

Seen failing first: 31 of 50 tests before the code, and 6 of 44 for the review fixes.

An earlier `pnpm pre-pr` ended without a summary line; it is not counted. The result above is a complete later run, alone, on the final tree.
The web suite as a whole was not run.
The PR's CI had not finished when this file was written; its result is not known here.

## Seen red
- Before the code: 31 of 50 tests in `SweepsPanel.test.tsx`, `FleetScans.cancel.test.tsx` and `VulnerabilitiesPage.rows.test.tsx`, for a missing question, pager, link, button, menu or caption.
- After the review: 6 of 44 (Back past the last page, Cancel held until the read, limited person, Refresh beside a failure, wording).
- `translationCoverage.test.ts` for both French locales, by two new "Actions" strings; the shared `common:labels.actions` is used now.

## Refused calls
None.

## Not verified
- Nothing was looked at in a browser; the layout is reasoned from the classes.
- No Playwright spec uses a changed control; none was adapted and none was run.
- Whole web suite, API suites and integration suites: left to CI. No API or shared code was changed.

## Release note
Security: scans that wait can be cancelled from IOC Scans, sweeps ask before they are cancelled and are listed in full, skipped devices show why, and threats have menus for the threat and its device.
