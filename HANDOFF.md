| # | page | finding | result | note |

## State

Round 2 of the review.

- **Done:** round 1 is on the pull request branch. For round 2 every point was read against the code, and all nine hold. No code of round 2 exists yet: the code on this branch is that of the pull request.
- **Open:** the fixes and tests for points 1 to 9, the merge of `main`, the checks, the push to the pull request branch, the review request and the "Round 2" table of this file.
- **Waiting for:** nothing.
- **Blocked by:** nothing. The work stopped on a tool call that got no answer; it goes on now.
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
Branch `fix/software-inventory-pages-say-more`, target `main`. Two feature commits, one for each page, then docs and the review fixes.
About 2,730 changed lines without locale files: above the 2,500 aim. The last ~250 are review fixes with their tests; nothing was added after that.

## Look at in a browser

- `/software-inventory#inventory`: an application with more than three versions ("+N more", then a version); tick two applications, then Approve and Deny.
- `/software-inventory#policies` (Policies tab):
  - more than 50 policies, search, a filter, status Inactive and All; the row menu at 390, 1024 and 1280 px;
  - a policy opened by its name; one managed by a configuration policy; the same page for a person who may only read devices;
  - the form: type something, press Escape; turn on Enforce; a rule with a catalog link;
  - Deactivate: the question with the device count;
  - Recent violations narrowed to one policy, and the number of violations pressed;
  - two organizations that each have a "Default Blocklist"; a policy that another one overrides.

## Checks

| check | result |
|---|---|
| `pnpm pre-pr` (after the last code change; eslint, `astro check`/typecheck of web and docs, contracts) | 61 passed, 0 failed, 0 skipped |
| `src/components/software` | 98 files, 1353 tests passed |
| `src/lib/__tests__`, `src/locales`, `src/lib/i18n`, `src/components/devices/pageFilterFieldLabels.test.tsx` | 108 files, 2004 passed, 1 todo |
| `src/components/shared` | 103 files, 1531 tests passed |
| docs | `software-inventory.mdx`, `software-policies.mdx` brought up to date |

`origin/main` was merged before these runs. Node 22.24.0 was used; the repo pins 22.23.4.

Seen red:
- Inventory page: 14 tests failed before the code was written.
- Policies page: the code came first, against the brief. Its new and adapted tests were then run against the former sources of the six changed files: 37 failed, 31 passed.
- Review fixes: 9 new tests failed before the fixes, and the "late answer" test failed against the former file. The tests "opens the form of a link once the permissions are known" and the narrowed-then-pressed number of violations were only seen green.

Refused calls: none.

## Review

Review run: in-session reviewer subagent. 11 findings (3 medium, 3 low to medium, 5 low), all fixed. Details are in the PR comment.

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
- F22: the devices behind a policy's count; the configuration policy of a managed policy.

## Decisions for the owner

- Approve/Deny of one application still acts at once; the question comes from two on.
- Enforce and Auto-uninstall show the number of devices in the form, with no extra question on save.
- Managed policies, and all policies for people who may only read, open in a read-only form.
- Remediate stays a button in the row; the other actions are in the row menu.
- Create Policy is hidden without the permission to write devices, and a create link then opens nothing.

## Release note

The Software page lists every software policy with search, filters and sorting, opens the devices of a software version, asks before several applications are approved or denied, and shows how many devices a policy reaches before you enforce it.
