# Handoff: a condition that the list starts with is not the person's filter

- PR: #15816, https://github.com/LanternOps/breeze/pull/15816 (open, not a draft)
- Branch: `fix/filter-built-in-condition`, one PR to `main`, `Refs #13119`, `Refs #15677`. Comes after #15798 and #15748, both merged into the branch.

## What changed for whom

- **Anyone opening the combined threat list:** the chip "Open or in progress" is there and can be changed or taken out. There is no **Clear filters** and no "1 active" until they set something themselves.
- **With other filters:** only those count. **Clear filters** goes back to "Open or in progress".
- **Changed or taken out:** it counts, and **Clear filters** brings the start back.
- **An empty list** says "No open threats" at the start, and "No threats match" with its button only when the person filtered.
- **How it is told apart:** the chip is neutral grey instead of tinted, with the tooltip "The list starts with this filter."; a screen reader reads that sentence as the chip's description.
- **Every other list:** unchanged.

## How

| Place | Change |
|---|---|
| `shared/filter/types.ts` | `impliedConditions`, optional, given by the page. |
| `shared/filter/filterGroup.ts` | `ownConditions` (what counts as the person's) and `saysTheSame` (the order of listed values does not matter). In an "any of" every condition counts. |
| `shared/filter/FilterBar.tsx` | Counts only `ownConditions`; **Clear filters** follows the count. |
| `shared/filter/ActiveChips.tsx` | The neutral chip, tooltip and description. |
| `shared/list/ObjectList.tsx` | The same prop, for the empty text and its button. |
| `security/threats/FindingList.tsx` | Names the condition. Not beside a source status, where the list does not start with a state, and not while the list is held. |
| `locales/*/common.json` | `filterBar.implied`, in 8 locales. No existing text fitted. |

## Other lists that start with a condition of their own

Read in the code, not in a browser. None was changed.

| List | Today | Would it gain? |
|---|---|---|
| Alerts | The server hides dismissed ones; a line of text under the bar says so. | Yes: a chip in place of the line. |
| Fleet findings | Asks for open and acknowledged; nothing in the bar says so. | Yes, the clearest case. |
| Devices (also in an organization or site) | Removed devices are hidden; a menu item shows them. | Yes, but the menu item must stay in step. |
| Organizations | Archived ones are not read until the status filter asks for them. | Some. |
| Tickets | A tab, which starts on Open; merged ones behind a switch. | No, the tab says it. |
| Tickets of an organization | The same tab and switch. | No. |
| Patches | No condition on the main list; Missing apps has a locked chip. | No. |
| OneDrive, remote launcher | A locked chip, which is not counted. | No. |
| Detections of other EDR products, vulnerabilities | A select of their own that starts on Open; not the shared bar. | Only after they move to the shared bar. |
| Old threats list | Shows every status. | No. |

## #15792

`git merge-tree` of this branch with `feature/15690-device-questions-on-devices-list/wave-15708`: no conflicts, so there is nothing to solve. As it stands now, that branch does not change `ActiveChips.tsx` or `FilterBar.tsx`. Both change `ObjectList.tsx`, in different places. The merged result was not tested.

## Deviations from the brief

- `ObjectList` takes the mark too: a link that writes "Open or in progress" out would otherwise still say "No threats match" with a button that changes nothing.
- The list is not mounted, so the browser look used a temporary page that is not committed.

## Checks

- Red first: 20 of the new tests, then 3 more for what the review found.
- `shared/filter`, `components/filters`, `security/threats`, `shared/list`, `src/lib/__tests__`, `src/lib/i18n`: 139 files, 2,451 tests passed.
- `pnpm pre-pr`, before a last merge of `main` that changed only web test files: 61 passed, 1 not finished: the test half of the API typecheck ran out of memory in this environment, also when run alone; its source half passed. The two commits of this part change no API or `packages` file; that half is left to CI. The web and shared typechecks passed.
- Browser, Chromium, mocked answers, 1280 and 390 px: nine steps at each width, all as described; no page errors.

## Review

One round, a reviewer subagent, by reading only: no high, one medium, four low.

- Medium, fixed: Open added beside a source status was not counted.
- Low, fixed: a link with the values in another order had another chip text; a held link with the start twice had no **Clear filters**; missing tests.
- Low, left: the grey chip is a quiet mark (see below).

The fixes themselves were not reviewed again.

## Refused calls

None.

## Not verified

- A real API or database, Firefox, Safari, a real phone, a real screen reader.
- The whole web suite, API suites, integration tests and E2E are left to CI.

## What to look at in a browser

1. Threats, first visit: a grey chip "Open or in progress", no **Clear filters**. On a phone the button says only "Filters".
2. Press Critical, then **Clear filters**: the grey chip stays.
3. Take the grey chip out: "All states", tinted, with **Clear filters**, which brings the grey one back.

## Decisions for the owner

1. The grey chip has its explanation only in a tooltip, which a phone does not show. Is grey enough, or should it carry a small icon as well? Left at grey.

## Release note

None needed on its own: the combined threat list is not released yet. If it ships in the same release: "Threats: the list starts with open threats, and Clear filters appears only when you have set a filter yourself."
