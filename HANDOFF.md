## State

Round 2 of the review is finished and pushed to the pull request branch.

- **Done:** all nine points, with tests; `main` merged; targeted tests and `pnpm pre-pr` run; `@strix-security review` asked in a comment of its own.
- **Open:** nothing of round 2 in the web. What needs the server is under "Needs the API".
- **Waiting for:** CI (paused until a release is out) and the answer to the security review.
- **Blocked by:** nothing.
- The code on this branch is that of the pull request branch, plus this file.

## Round 2

All nine points held when read against the code. Files are in `apps/web/src/components/software/` unless named.

| # | point | result | where | test |
|---|---|---|---|---|
| 1 | Number before Enforce can be too low | fixed: "at least N; devices you cannot see may be affected too" for a policy of all organizations and for every person of one organization | `PolicyForm.tsx`, `ComplianceDashboard.tsx` | `ComplianceDashboard.freshPolicy.test.tsx` |
| 2 | Saving can overwrite newer rules | fixed in the web: no form without a fresh read; read again before the save; a question when the policy changed, and again when it changed once more. The guard in the server needs the API | `ComplianceDashboard.tsx` (`openPolicy`, `handleFormSubmit`) | `ComplianceDashboard.freshPolicy.test.tsx` |
| 3 | Approve and Deny say too little | fixed: publisher or "every publisher", all versions, whole organization with its name; the same in the question for "all matching". Applications without a publisher come first. One such application alone asks as well | `titles/policyListActions.tsx` | `titles/policyListActions.test.tsx` |
| 4 | Packages of the wrong organization | fixed: read for the owner of the policy; the form names the owner | `usePolicyCatalog.ts`, `PolicyForm.tsx` | `ComplianceDashboard.freshPolicy.test.tsx` |
| 5 | Buttons that the server refuses | fixed where the web knows it: site-limited people on the inventory, and policies of all organizations, each with one line why. On the policies page a site limit is not known: needs the API | `titles/useSiteLimited.ts`, `titles/createPolicyAction.ts`, `SoftwarePolicyList.tsx`, `ComplianceDashboard.tsx` | `SoftwareInventory.ticks.test.tsx`, `ComplianceDashboard.freshPolicy.test.tsx` |
| 6 | A late answer takes ticks away | fixed: only what was done is unticked; refused stays ticked; an answer for another organization or site changes nothing in the list | `SoftwareInventory.tsx`, `../shared/list/useListSelection.ts`, `../shared/list/ObjectList.tsx` | `SoftwareInventory.ticks.test.tsx`, `useListSelection.test.ts` |
| 7 | Refresh keeps old device numbers | fixed: read again; the old number stays until the new one is there | `SoftwarePolicyCoverageBadge.tsx`, `policyCoverageReads.ts` | `ComplianceDashboard.requests.test.tsx` |
| 8 | "Open in Devices" with the devices of one version | link left out while the filter has a version or a removal field; there is no exact translation | `softwareDeviceList.tsx`, `ApplicationDevicesDrawer.tsx`, `../devices/list/DeviceListView.tsx` | `ApplicationDevicesDrawer.test.tsx` |
| 9 | Cost with many policies | fixed, numbers below | `usePolicyCatalog.ts`, `policyCoverageReads.ts`, `ComplianceDashboard.tsx` | `ComplianceDashboard.requests.test.tsx` |

Requests to open the policies page, with 200 policies on one page and 10,000 packages:

| | before | after |
|---|---|---|
| packages | 100 | 0 (100 when a form opens, once for each owner until Refresh) |
| device numbers | 200, all at once | 12 (rows on screen), four at a time; the others as they are scrolled to |
| the rest | 4 | 4 |
| **total** | **304** | **16** (the test holds exactly this) |

The names of policies are counted once in a map instead of comparing each with all.

Touched outside the software folder: `ObjectList` has a new optional property (`settledRows`), and `openInDevicesFilter` of `DeviceListView` can be a function. Without them nothing changes for other lists. `pageFilterFieldLabels.test.tsx` and the baselines were not changed.

## Round 1

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | Policies | F2 at most 100 active policies | fixed | Reads every page (200 each, up to 5,000 for each status) into the shared list; a note shows "x of y" beyond that. |
| 2 | Policies | F4 recent violations end at 500, numbers open nothing | fixed in part, rest needs the API | Violations can be narrowed to one policy, so older ones than the newest 500 of all are reachable. The number of violations reads the rest (up to 500) and opens it. Devices checked and compliant open nothing: there is no list of them. |
| 3 | Inventory | F11 which policy blocks or allows an application | needs the API | The inventory answer has the status, not the policy. |
| 4 | Inventory | F12 versions "+N more" is text | fixed | The rest opens in the row; a version opens the drawer filtered to that version. |
| 5 | Inventory | F14 Approve/Deny of ticked applications without a question | fixed | One application from its row, or one ticked, still acts at once (see decisions). |
| 6 | Policies | F15 no search, filter, sorting | fixed | Search over name, mode and organization; filters for mode, organization, enforcement; all in the address. |
| 7 | Policies | F16 organization of the device in coverage and violations | coverage fixed; violations need the API | The violations answer has no organization. The organization shows when there is more than one. |
| 8 | Policies | F17 coverage and violations without the shared device list | needs the API | The device list query has no filter or column for either. The rows stay as they are. |
| 9 | Policies | F18 hand-written windows, Escape does not close | fixed | Shared Dialog and ConfirmDialog; Escape, Cancel and the close button ask before typed text is lost. |
| 10 | both | F19 default lists named in English | fixed | Display only; the stored name is unchanged. Search finds both names. |
| 11 | Policies | F20 how many devices Enforce/Auto-uninstall reach | fixed | A line in the form with the number of devices the policy applies to. The preview of automatic install cannot answer for the other two: it counts only missing software. |
| 12 | Policies | F22 name, device count and "Managed by configuration policy" lead nowhere | fixed in part, rest needs the API | The name opens the policy (read-only for a managed one). The configuration policy of a winning policy is linked by its name. A list behind the device count, and the configuration policy of a managed policy, are not in any answer. Which policy is open is not in the address. |
| 13 | Policies | F23 unknown-state devices not shown | fixed | "Status unknown: N" below "Devices checked". |
| 14 | Policies | F24 catalog choice stops at 50 packages | fixed | Reads the whole catalog up to the shared reader's bound and says so when there are more; a link to a package not in the list stays chosen. |

## PR

PR 15656: https://github.com/LanternOps/breeze/pull/15656 (open, not merged)
Branch `fix/software-inventory-pages-say-more`, target `main`. Round 2 is one commit on top of the merge of `main`. Above the 2,500 lines aim.

## Look at in a browser

- `/software-inventory#inventory`: an application with more than three versions ("+N more", then a version); tick two applications, then Approve and Deny.
- `/software-inventory#policies` (Policies tab):
  - more than 50 policies, search, a filter, status Inactive and All; the row menu at 390, 1024 and 1280 px;
  - a policy opened by its name; one managed by a configuration policy; the same page for a person who may only read devices;
  - the form: type something, press Escape; turn on Enforce; a rule with a catalog link;
  - Deactivate: the question with the device count;
  - Recent violations narrowed to one policy, and the number of violations pressed;
  - two organizations that each have a "Default Blocklist"; a policy that another one overrides.

- Round 2: Deny for one application without a publisher; tick, confirm, Escape, tick others; the drawer of one version (no "Open in Devices"); a policy of another organization than the one in the header (owner and packages); the same policy edited in two tabs; the policies page as a person of one organization, and as an MSP person without the right to policies of all organizations.

## Checks

| check | result |
|---|---|
| `pnpm pre-pr` (after the last code change; includes `astro check` of web and docs) | 61 passed, 0 failed |
| `src/components/software`, `src/lib/__tests__`, `src/locales`, `src/lib/i18n`, `softwareFetch`, `pageFilterFieldLabels.test.tsx` | 209 files, 3401 tests passed, 1 todo; one unhandled rejection from a test of the packages, corrected after this run |
| `src/components/software` again, after the last code change | 101 files, 1394 tests passed |
| `src/components/shared`, `src/components/devices/list`, device group form | 3514 tests passed |
| docs | `software-inventory.mdx`, `software-policies.mdx` brought up to date |

`origin/main` was merged before these runs. Node 22.24.0 was used; the repo pins 22.23.4.

Seen red, round 2:
- Policies page: 21 of 26 new tests failed before the code.
- Inventory page: 8 new tests failed before the code (questions 4, "Open in Devices" 2, ticks 2), then the site limit, and "leaves the ticks of another organization alone".
- Only seen green: the unit tests of `settle`, the error after a change, "all matching" unticked, the read that overlaps a change, and creating for the only organization.
- Adapted because the behaviour changed on purpose: tests that approved one application without a publisher at once, and three that expected the list to be mounted again.

Seen red, round 1:
- Inventory page: 14 tests failed before the code was written.
- Policies page: the code came first, against the brief. Its new and adapted tests were then run against the former sources of the six changed files: 37 failed, 31 passed.
- Review fixes: 9 new tests failed before the fixes, and the "late answer" test failed against the former file. The tests "opens the form of a link once the permissions are known" and the narrowed-then-pressed number of violations were only seen green.

Refused calls: none.

## Review

Round 2 had no second independent review; the diff was read once more by its author, which found the answer that arrives after a switch of organization.

Round 1 review run: in-session reviewer subagent. 11 findings (3 medium, 3 low to medium, 5 low), all fixed. Details are in the PR comment.

## Not verified

- Nothing was seen in a browser; layout and focus were judged from code and jsdom.
- No Playwright spec was run. A search found none that uses a changed control.
- The whole web suite and the whole API suite: left to CI.
- Translations were not read by native speakers.

## Needs the API

- F11: the policy (id and name) behind an application's status in the inventory answer.
- F4: a list of the devices checked and of the compliant ones; an offset and a total for violations.
- F16: the organization in a row of the violations.
- F17: a device list filter and columns for security agent coverage and for policy violations.
- Overwriting newer rules: a condition on the version of the policy when it is saved. The web reads and asks, but two saves in the same moment can still cross.
- A flag for people who are limited to some sites, beside the other rights of the person: for the buttons of the policies page, and for an exact device number in the form.
- An owner filter for the packages, so that those of all organizations can be read alone.
- A device filter for an application's version with its publisher, and for removals, so that "Open in Devices" can carry them.
- F22: the devices behind a policy's count; the configuration policy of a managed policy.

## Decisions for the owner

- Approve/Deny of one application with a publisher still acts at once. Without a publisher it asks, because it takes every application of that name.
- Every person of one organization reads "at least N", also one who sees all its sites: the web cannot tell them apart.
- "Open in Devices" is left out for one version instead of opening a list that is not the same.
- A person without the right to policies of all organizations chooses an organization before Create Policy shows.
- A policy of all organizations offers only packages of all organizations.
- Enforce and Auto-uninstall show the number of devices in the form, with no extra question on save.
- Managed policies, and all policies for people who may only read, open in a read-only form.
- Remediate stays a button in the row; the other actions are in the row menu.
- Create Policy is hidden without the permission to write devices, and a create link then opens nothing.

## Release note

The Software page lists every software policy with search, filters and sorting, opens the devices of a software version, asks before several applications are approved or denied, and shows how many devices a policy reaches before you enforce it. It asks before a save replaces a policy that somebody else changed.
