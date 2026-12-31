# Wave 3a (#15459): the preview is built, the device list projection is stopped

**No pull request was opened**, as asked. Work branch: `feature/15447-deployment-policy-windows/wave-15459`.

## Read first: what other waves must know

1. **The projection `policyWindow` and the filter field `policyWindow.state` do not exist.** The measurement of task 3
   does not fit the budget of the device list, and the plan says to stop and ask before the list is built. Wave 4a
   needs them for "the devices behind a number"; waves 3b, 3c and 5 do not.
2. The types and names of the contract are unchanged. Added beside them in
   `packages/shared/src/types/policyWindowDeployment.ts`: `POLICY_WINDOW_WAIT_DAYS` (35), `PolicyWindowOpening` and
   `PolicyWindowPreview` (the answer of the route). Waves 2b and 3b can use the constant.
3. For wave 3b: `countPolicyWindows(deviceIds, asOf)` in `services/policyWindowPreview.ts` gives the counts for
   devices that are already resolved. That file imports `softwareDeploymentOps.ts`; an import back is safe as long as
   neither file uses the other while it loads.

## The question for the owner

**How shall the device list answer the filter `policyWindow.state` for a large target?**

Measured on the test stack with 10,000 devices of one organization, in the caller's context and under the list's own
read conditions (JIT off, 500 ms for a statement, 1.5 s for the request):

| Policies | Statements of `readDeviceWindows` | Through the list's bounded read |
|---|---|---|
| 50 policies, each on a device group | 100 (5 per 500 devices) | **timed out, 3 of 3**, before the page and the count were read |
| 1 policy on the organization | 40 (2 per 500 devices) | fits, 3 of 3, with most of the budget left |

Computing the 50 windows is a small part. Most of the time is `primeExecutionGroups`, which judges per device whether
a group may choose its policy. `executionGroupsForDevices` (`services/executionGroupMembers.ts`) searches all
membership rows of the batch again for each device of the batch, so larger batches make it worse, not better.

- **A. Speed up the read first, as its own small change (recommended).** Tried and thrown away, with the same
  fleet: with the membership rows indexed by device once, the read just gets under the budget but leaves no room for
  the page and the count. With that and batches of 2,000 devices, about a third of the budget is left. The read of
  the scheduler and every caller of `checkDeviceMaintenanceWindows` gain too. It changes two files that this wave
  may not touch, and the statement counts that `deviceWindows.integration.test.ts` asserts. The whole list request
  must then be measured, with the target step, the page and the count. That was not done.
- **B. A row shows its window, without the filter.** The fallback of the plan. The numbers in the wizard could then not
  open exactly their devices.
- **C. Build it as planned, and let large targets with group policies time out.** Wave 4a offers Retry, but the retry
  times out again.

Not measured: dynamic or reviewed groups, several policies on one device, and other shapes between the two above.

## What the plan asked for, and where it stands

| Task | State |
|---|---|
| 3, first step: measure 10,000 devices | done first; does not fit |
| Shared types | done |
| 1. The counts, `previewPolicyWindows` | done |
| 1. No opening in reach is `too_late`, and never a date | done |
| 2. The route `POST /software/deployments/window-preview` | done |
| `openapi.ts` | done, for the route |
| 3. The projection, its registration, `deviceList.ts`, `deviceListPolicyWindowProjection.integration.test.ts` | **not built, see the question** |
| `10,000 devices on 50 policies compute 50 windows` | not added as a test: it belongs to the projection. `readDeviceWindows` computes a window once per distinct settings since wave 2a |

## Deviations

- **A window with less than 15 minutes left does not count as open.** Its next opening decides. The contract says only
  "open now"; §2.2 and §3 of the spec say that the scheduler starts nothing in such a window. Without this the wizard
  would say "these devices start at once" for devices that wait. One condition in `policyWindowStateOf`.
- `lastDeviceOpening`, `nextOpening` and `suppressPatching` cover only devices of `withWindow`. A device whose window
  opens after 35 days gets no install, so its opening is not the last one of the deployment. Devices whose window is
  open now are not in the two openings: they wait for none.
- The route answers a partner-wide group before it asks for the organization, in the order of the create.
- A new OpenAPI tag `Software`: no software route was described before.

## Decisions for the owner

1. The question above (A, B or C).
2. May the preview say `warnings`? A create names a group that runs on no device because its rules read what devices
   report about themselves. The contract has no such field, so the preview counts correctly but does not say why that
   group is missing.
3. The 15 minutes (first deviation): keep it, or count such a window as open.

One private note for the orchestrator: `apps/api/src/services/softwareDeploymentOps.ts`.

## Checks

| Check | Result |
|---|---|
| Unit: contract, site scope, `routes/software*`, `deviceListQuery`, `deviceWindows`, `policyWindowPreview`, `softwareDeployment*`, `openapi*`, self-managed routes | 430 files, 12,778 passed, 3 skipped |
| Integration on real Postgres and Redis: `softwareDeploymentWindowPreview`, `deviceWindows`, `softwareDeploymentSiteScope`, `softwareDeploymentPolicyWindowStatus` | 4 files, 27 passed |
| `.github/scripts/integration-suites.test.mjs` | 26 passed; no new line in the suite map needed |
| `pnpm pre-pr` | 62 checks passed (ESLint of the API, typecheck of web and shared, the Node contracts); the API typecheck did not finish because it ran out of memory and is left to CI. Its source half finished with no error, and the four new test files pass a typecheck of their own |

**Seen red.** All 34 unit tests first: the service was a stub that throws, the route answered 404, OpenAPI had no
entry. The two tests for the review findings, before their fixes. The integration file was written after the service:
with the caller's sites left out of the target step, 3 of its 5 tests fail.

**Review run: in-session reviewer subagent.** No finding on tenancy or permissions. Three findings: a window about to
close counted as open (fixed), the order of the refusal for partner-wide groups (fixed), the missing `warnings`
(decision 2).

**Refused calls:** none. No comment was posted, because there is no pull request; `@strix-security review` and the
review summary are still to be posted on it.

## Not verified

- The whole API unit suite, the other integration suites and the web suite: left to the CI of the pull request.
- A browser. The wave has no page, so there is nothing to look at yet; wave 4a shows these counts. To see the route:
  sign in with a second factor as a person with `devices:execute`, send `POST
  /api/v1/software/deployments/window-preview` with `{"targetType":"all"}` (and `?orgId=` for a partner user), and
  compare `counts.devices` with the devices of a deployment created with the same targets.
- That the preview and the scheduler agree on a device: wave 2b is not on `main`.

## Release note

None (as the plan says).

## Text of the pull request

**Title:** `feat(api): preview the maintenance windows of a software deployment (#15459)`

> Closes #15459 fits only when the projection is in too. If this part goes first, use `Refs #15459`.

```markdown
Refs #15459
Refs #15447

`POST /software/deployments/window-preview` takes the target fields of a software deployment and counts, for the
devices that a create with these targets reaches for this caller, how many have a maintenance window from a
Configuration Policy, how many are open now, and when the first and the last one open. It creates nothing.

- The devices come from `resolveSoftwareTargetDeviceIds`, the function of the create, with the caller's organization
  and sites. The refusals are the create's own. The route asks for `devices:execute` and MFA.
- The windows come from `readDeviceWindows`. No opening within 35 days, or none in reach, is "opens too late"; only a
  device without a policy window is "none".
- A window with less than 15 minutes left counts as over, as the spec has it for the scheduler.
- The types are in `packages/shared/src/types/policyWindowDeployment.ts`. The route is in the OpenAPI document.

The device list projection of this wave is not in this pull request: reading the windows of 10,000 devices on 50
group policies takes 100 statements and does not fit the budget of the device list.

**Evidence**
- `npx vitest run contract siteScope src/routes/software src/services/deviceListQuery src/services/deviceWindows src/services/policyWindowPreview src/services/softwareDeployment src/openapi src/middleware/selfManaged`: 430 files, 12,778 passed, 3 skipped
- `npx vitest run -c vitest.integration.config.ts` with `softwareDeploymentWindowPreview`, `deviceWindows`, `softwareDeploymentSiteScope`, `softwareDeploymentPolicyWindowStatus`: 4 files, 27 passed
- `pnpm pre-pr`: 62 checks passed (ESLint of the API, typecheck of web and shared, the Node contracts); the API typecheck did not finish because it ran out of memory and is left to CI. Its source half finished with no error, and the four new test files pass a typecheck of their own

**Not verified**
- The whole API unit suite, the other integration suites and the web suite are left to CI.
- Agreement with the scheduler's step, which is a later wave.

No new setting, table, permission or environment variable. Release note: none.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
