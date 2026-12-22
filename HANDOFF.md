# Handoff: page review, Backup (marks from code)

- PR: #14980, https://github.com/LanternOps/breeze/pull/14980 (open, base `main`, `Refs #14917`, `Refs #14905`).
- Marked: `/backup` (49 findings), `/c2c` (13), `/dr` (19), 9 shared faults, scenario S12. No issue filed, "Filed" cells empty.
- Marked in code at `613231353701d6a004dae27bce65611850a3dca5`. `main` was merged before the last push; none of the 47 cited files changed in that merge.

## The five findings that matter most

1. `/dr` F1: when saving a new plan fails half-way, the form is gone, and saving again makes a second plan.
2. `/dr` F2: emptying a target, a dependency or a duration is not saved, though the message says "Recovery plan saved."
3. `/dr` F3 and F4: an execution shows groups that were not part of it, and goes on "running" after an abort.
4. `/backup` F1, F2 and F5: Overview, SLA and Verification say that all is well when a read failed or failures exist.
5. `/backup` F4: the snapshot choice for a recovery token does not name the device, and the first one is already chosen.

## Findings I was unsure about

- `/c2c` F4: the two filters use different words for calendar and chat. Which one is stored was not found: apart from tests, no code in `apps/api/src` writes these rows.
- `/backup` F6 (Hyper-V state after an action): only discovery writes the stored list, by reading the code; not tried against a host.
- `/backup` F15 (index "preparing" for ever): read from the condition in the panel; how often an index ends as failed or none is not known.
- `/backup` F42 (health table against the shared device list): the table also holds rows that are not devices, so it is marked "needs a spec".

## Review

Review run: in-session reviewer subagent, one round. It found two wrong statements, about fifteen sentences that went too far, one wrong citation, two facts counted twice and five costs that were too high. I checked the main ones in the code, and all were corrected.

## Checks

| Check | Result |
|---|---|
| `pnpm pre-pr`, once, on the first commit | 55 passed, 0 failed, 0 skipped |
| Every cited `file:line` range exists (script), cited lines printed and read | ok |
| 15 marks per page; each Partial or Fail has a finding or a shared fault (script) | ok |
| Index coverage command | prints nothing |
| Diff only under `docs/testing/ui-coherence/backup/` | 4 files |

Seen red: nothing in the checks. Refused calls: none. One fetch failed: the branch `feature/14905-ui-coherence-page-review/wave-14907` no longer exists; its files are on `main`.

## Not verified

- Nothing was run in the app. What each role sees, and live backups, restores, discoveries and recovery runs, were not looked at.
- `pre-pr` was not run again after the corrections and the merge of `main`; the corrections are text in the same four files.
- Web and API unit suites and the integration suites: left to CI. The CI result was not waited for.

## Decisions for the owner

- `/c2c` is hidden and its sync and restore do not work yet. Its findings are filed at normal cost; they could wait until the feature is built.
- "Needs a spec": `/backup` F36 (ways to rebuild from bare metal), `/backup` F42 (health table), `/dr` F17 (plan editor as a page).
- `PageHeader`, tab strips and tables in this area have no wave in the shared-parts plan; they are marked "this area".

One private note for the orchestrator: `apps/web/src/components/backup/RecoveryBootstrapTab.tsx`.
