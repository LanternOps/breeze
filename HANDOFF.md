# Handoff, round 2: software wizard, patches and software policies

PR: #15099, https://github.com/LanternOps/breeze/pull/15099
Branch `fix/software-wizard-follow-ups`, base `main`. Round 2 adds four commits and a merge of `origin/main` to `dc14751e3e`. Head: `4b83cd5f89`.

## Each point

| Point | State | What a person sees differently |
|---|---|---|
| 1. The Activate question | Done | The policy is read again when Activate is pressed. The question says what it uninstalls (its list, everything not on its list, or only the marked software) and whether it installs missing software. It says when: "with the first check, right after you activate it", or "N hours after a check first finds something to change". It says for whom: the named organization, or all organizations under the partner. A policy that changes nothing says "It only reports". If the read fails, a message says so and there is no question. A policy that is active by now is not asked about; the lists are read again. The list names the organization of each policy when the person has more than one. |
| 2. Forced reinstall and the last step | Done | "Reinstall even if already present" is off again for the next deployment, and the last step shows it when it is on, also for a fleet deployment. The last step also names devices, groups and filter conditions; see the list below. |
| 3. A package accepted with Next | Done | It counts as chosen. If fleet mode then rules it out, the wizard goes back to the first step and says "… is no longer selected", with the reason. None takes its place. |
| 4. Cancel a deployment | Done | "Nothing was cancelled: the deployment had already ended", or "every install that is left has already started", or, without a usable answer, that the result is not known. The deployment is read again in every case. The page of one deployment does the same. |
| 5. Dates | Done | A day on which the clock changes at midnight is whole. The tests fix a zone west and one east of UTC, for both lists. |
| 6. `audit` in the Activate question | Done | Test only. |
| 7. Approve question | Done | For a ring: it also allows installing by hand on every device under the partner, even where another ring declined the patch. For all organizations: it also replaces an earlier decline in a single ring. |
| 8. Bulk decline | Done | The window cannot be closed during the run. No row is marked; the list is read again at the end, for the ring that is selected then. "Declined: 1. Failed: 0. No answer, so not known: 3. Not sent: 2. …" |
| 9. Approve question under an empty selection | Done | It closes for good. The decline question does the same. |
| Gateway answers | Done | They count as "no answer" for the stop after three. The page uses the set that already exists in `lib/unknownOutcome.ts`: 502, 503, 504 and also 520 to 527. A bulk approval treats them as "status unknown" too. |

## The request bodies and the last step

`POST /software/deployments`, and the fleet request where the field exists there:

| Field | A choice of the person? | In the last step |
|---|---|---|
| `softwareVersionId`, or `catalogId` | Yes, the package and its version | Software name and version. Was there. |
| `versionMode`, `requestedVersion` | Yes | "Latest" or the exact version. Was there. |
| `name` | No, made from package and version | Not shown on its own. |
| `deploymentType` | No, always `install` | Not shown. |
| `targetType` | Yes | Devices, groups, filter or all devices. Was there. |
| `targetIds` (devices) | Yes | **New:** each device by name. Before: only the number. |
| `targetIds` (groups) | Yes | **New:** each group by name. Before: only the number. |
| `targetFilter` | Yes | **New:** the conditions, with names of organization, sites and groups. Before: "Dynamic filter". |
| `partnerGroupIds` (fleet) | Yes | **New:** each group by name, above the organizations it reaches. |
| `scheduleType`, `scheduledAt` | Yes | Kind and time. Was there. |
| `maintenanceWindowId` | Yes | Name, start and end. Was there. |
| `options.forceReinstall` | Yes | **New.** |
| `requestId` (fleet) | No, made by the page | Not shown. |

Names that cannot be read are counted, with a Retry. A long list scrolls; nothing is left out.

## What the server would have to send

- Cancel: how many installs this request cancelled. The page compares the count before and after. If somebody else cancelled since the list was read, it says "Deployment cancelled": true for the deployment, not for this press.
- Activate: whether stored states of an earlier check still exist. Deactivate on the page deletes them; other ways of switching a policy off keep them, and then the grace period can be over sooner. The question says so in one sentence.
- From round 1, unchanged: paging past the first 100 policies, one read for active and inactive policies, and a separate count of installs already sent.

## Release note

- The software deployment wizard no longer selects another package when the one you opened it from cannot be deployed. It says why and lets you choose.
- The last step of the wizard names the chosen devices, groups or filter conditions and shows a forced reinstall. That option is no longer kept for the next deployment.
- Approving several patches at once now asks first and says for whom the approval counts. Bulk approvals and declines confirm how many patches they covered. A bulk decline stops when the server no longer answers, and says for how many patches the result is not known.
- Inactive software policies can be listed and activated again. The question says what the policy uninstalls or installs, when that starts and for which organization.
- Cancelling a software deployment asks first, explains what happens to installs that were already sent, and says when nothing was cancelled.
- The "to" date in the deployments list includes the chosen day.

## Review

Review run: in-session reviewer subagent, on the new commits only. 13 findings, 2 of them high. 11 fixed:

- two removed texts were still in a baseline file, which failed a guard
- "every install that is left has already started" was also said when none was left
- "It only reports" was said of a policy that answers administrator requests
- the grace period sentence left out that an earlier check can have started it
- a chosen package missing from the first page of the catalog was called gone; it is now read by its own id
- a page of a gateway with status 200 counted as a cancelled deployment
- the Activate button lost the keyboard focus
- the question could open over a form that was opened in the meantime
- gateway codes 520 to 527 counted as failures
- an organization condition of a filter showed an id
- the policy sentences left out version limits and that another policy can win on a device

Not changed:

- After a decline run whose new read of the list fails, the old rows stay under the existing "could not refresh" notice. Marking them was what point 8 takes away.
- Another person's cancellation, see "What the server would have to send".

## Checks

| Check | Result |
|---|---|
| `vitest run src/components/software` (two halves) | 881 passed |
| `vitest run src/components/patches` | 593 passed |
| `vitest run src/lib/i18n src/locales src/lib/__tests__` | 1807 passed, 1 todo |
| `vitest run contract` (API) | 9467 passed, 3 skipped |
| `eslint src` (web) | 0 errors |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 57 passed, 0 failed, 0 skipped |

All ran on the head commit, after the merge of `origin/main` and after the last code change.

`main` moved by one commit (`b79f934b30`, viewer texts) after the last push. It shares no file with this branch and merges without a conflict, so it was not merged in.

In an earlier run with two suites at once, one guard test (plural forms) hit the 5 second test timeout. It passed in the full run of that suite alone.

Seen red first: 27 cases for points 1, 4, 5 and 6; 8 for points 2 and 3; 13 for points 7, 8 and 9; 14 for the review findings. Three kinds of test were green before the change and were proved by breaking the code: the west and east date tests (start day read in UTC, runner in UTC: 6 failed), "the window stays open during a run" (guard removed: 1 failed), and the package that is gone from the catalog, which only pins what was there.

## Refused calls

None. The PR and its comments were made through REST.

## Not verified

- Nothing was clicked through in a browser against a running stack.
- The translations were not read by native speakers.
- The whole web and API unit suites, the integration suites and E2E: left to CI.
- The API typecheck was not run on its own: nothing under `apps/api` changed on this branch.

## Decisions for the owner

- The Activate question names more than the brief asked: administrator requests, version limits, and that another software policy can win on a device. Without them "it only reports" or "it applies to" was not always true.
- The devices in the question are "those that a configuration policy assigns it to": a policy without an assignment reaches none. The page does not count them.
- The organization is named in the list whenever the person has more than one, also while one is selected in the header.
- Conditions of a filter are joined with "AND" and "OR" in every language, as on the other pages that use the same function.

One private note for the orchestrator: `apps/api/src/services/pamBridge.ts`.
