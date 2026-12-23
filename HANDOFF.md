# Handoff: patches and software, every step does what it says

PR: #15093, https://github.com/LanternOps/breeze/pull/15093 (branch `fix/patches-software-true-steps`, base `main`). Not merged.
All five parts are complete. No point was already fixed on main.

## Answers

- **Can the install step take chosen patches?** No. `POST /patches/install` takes `deviceIds` only and installs every approved patch each device is missing. The choice therefore stays visible in words above the device list and in the install confirmation, with a neutral message.
- **Can the list be narrowed to the devices that need the patch?** No. Its filters know counts and severities, not one patch. The page says so. Without a selected ring, the choice shows each patch's device count, with the names on click.
- **What does the API expect for a maintenance window?** `scheduleType: "maintenance"` and `maintenanceWindowId`. The window must belong to the deployment's organization; a partner-wide one is refused. The deployment starts only while the window has status `scheduled` and now lies between its stored start and end; repeats are not evaluated.
- **Which windows does it accept for a deployment over several organizations?** None. The option is disabled there, with the reason.
- **`shared/states/`** was not on main at the start and arrived with the first merge. `ErrorState` and its error helpers are used for the failed catalog and version reads.
- `PatchComplianceDeviceList.tsx` has a small change only: one new prop and a note in the install confirmation. Filters, search and paging are untouched.

## Commits

One per part, then one with the review fixes and one type fix, plus merges of `origin/main`.

## Review summary

Review run: in-session reviewer subagent. Seven findings, all fixed: decline text against the latest-decision-wins rule, three points on counts and window wording, a stale package after a repeated read, an ended window that could be chosen again, an empty catalog shown during a sign-in redirect.

## Checks

| Check | Result |
|---|---|
| Patches suites, `src/lib/i18n`, `src/locales`, `src/lib/__tests__` | 134 files, 2367 passed, 1 todo (568 of them patches) |
| Software suites | 76 files, 782 passed |
| `eslint` on the changed folders | clean |
| `astro check` | 0 errors |
| `pnpm pre-pr` | 56 passed, 1 failed: web typecheck, 5 errors in the new `TargetDeviceCountLine.tsx`. Fixed; `astro check` clean afterwards. The whole `pre-pr` was not run again |

The last merge of `origin/main` came after these runs and touched only the API.

## Seen red

- Patches page: 9 of 9 new tests.
- Wizard review step: 6 of 6. Maintenance window: 9 of 9. Failed reads: 6 of 7 (the seventh guards the really empty catalog).
- Request body: on the old code a maintenance deployment was sent without `maintenanceWindowId`.
- Review fixes: 11 tests red before the fixes. The 401 case was already green.
- The test that the install confirmation repeats the choice was written after the code and was not seen red.

## Refused calls

None.

## Not verified

- Nothing was tried in a browser against a running stack.
- The whole web suite and the API, agent and integration suites are left to CI. CI results were not looked at.
- `pre-pr` did not run an API typecheck: this branch changes no API code.
- Translations are machine-drafted, pending native review.

## Decisions for the owner

1. Should the bulk install accept chosen patches? That needs an API change. Until then Deploy can only name the choice.
2. Bulk decline: "Clear all ring approvals" is ticked at the start when a ticked patch is approved, which keeps the earlier effect, and it applies to all ticked patches. For one patch it starts unticked. Keep the difference?
3. A refused (403) catalog read also offers Retry, as the brief asks. The shared `LoadErrorState` would show "access denied" without Retry.
4. Partner-wide windows and later repeats of a window cannot be used for a deployment. The wizard leaves them out and says so. Should the server support them?
5. The option is now called "Maintenance window" instead of "Next maintenance window", because the user chooses it.
6. Device counts for groups, filters and all devices are bounds or estimates ("about", "up to", "at least"): the server fixes the set when the deployment is created.
7. If the organization changes on the last step, a maintenance deployment goes back to the schedule step. It never becomes an immediate one.

## Private notes

- One private note for the orchestrator: `apps/api/src/services/deploymentTargetResolver.ts`.
- One private note for the orchestrator: `apps/api/src/services/softwareDeploymentOps.ts`.

## Release note

- Deploy on approved patches keeps the chosen patches in view on the Compliance tab and says what an install covers.
- Declining several patches asks first and lets you choose between this scope and all rings.
- The software deployment wizard says when a deployment starts and how many devices it covers, lets you choose a maintenance window, and shows failed reads with Retry.
