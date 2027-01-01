# Wave 3b (#15460): the create and the reads

Branch `feature/15447-deployment-policy-windows/wave-15460`, from `919c71bb` of the joined branch, plus the one commit
`ab9b72bf` that was asked for later. Compare with `origin/feature/15447-deployment-policy-windows/waves-2b-and-3a`.
**No pull request was opened**, as asked; its text is below. Nothing was aborted: the design fits the code.

## Read first

No name, type or text of "The contract" was changed. Four things the other waves should know:

1. **The window fields are in a row only when the deployment is `policy_window`.** Rows of the other schedules have exactly
   the fields of today. So a reader treats a missing `waiting` as "not this schedule", as the page of wave 4b does.
2. **`earlier_install_may_run` can outlive its window.** `windowReasonOf` does not look at the end of the window, and for
   this state the next check is set to the time when the earlier install is surely over. When the window closes before that,
   the row shows a window in the past together with this reason, until that check. Nothing starts outside a window. The
   brief asks to leave `windowReasonOf` for a `pending` row as it is, so it is unchanged, and the API docs say "had opened
   at the last check". Suggested for the second round of wave 2b: ask for `windowClosesAt > now` there, and let the next
   check be no later than the end of the window.
3. **`windowReason` of a failed row is read from the columns and the times**, as asked: failed, never queued
   (`dispatched_at` empty), and ended between the end of the wait and 24 hours after it. The upper bound keeps the sweep's
   last limit ("The outcome of this install is unknown") at `null`. Two rare rows differ from their text:
   - the scheduler stood still for more than a day after the end of the wait, and then ends the row before the sweep does:
     `null`, where the text says that no window came;
   - the package changed in the minute in which the wait of a device ended: `none` or `opens_too_late`, where the text
     names the package.
4. **`windowTimezone` is the zone of now, the dates are of the last check.** When a policy is taken away in between, a row has
   dates and no zone for up to 15 minutes. The page of wave 4b then shows the time of the viewer.

`missedWindow` needs no correction in waves 1b-5 and 1b-7: `returnRowToWaiting` leaves `dispatched_at`, the retry empties it.
One private note for the orchestrator: `apps/api/src/services/softwareDeploymentQueries.ts`.

## What was asked for, and where it stands

| Asked | State |
|---|---|
| The other schedules keep everything; tests first | Done: 3 tests over HTTP, green before the change and after it |
| A maintenance create with a window id, and its refusals | Done: in those 3, and the unit tests that were there |
| The create: rows, first check, end of the wait, fingerprint, nothing queued, one transaction | Done |
| `windows` in the answer, over the rows made | Done; equal to the preview for every target, and for a person of one site |
| `serverFeatureReady` before anything is written, after valid and allowed | Done; the reason is in the log only |
| Who may pass the type | Done, see "Callers" |
| The reads, `waiting=true`, the marks, `windowTimezone`, `windowReason` of a failed row | Done |
| Cancel and retry through the routes | Done. The numbers were there from wave 1b-7; the audit of a retry changed, see below |
| The audit names numbers, no list | Done |
| The reads stay cheap | Done for what this wave adds; what still grows is named under "Measured" |
| The API docs | Done. `docsIndex.json` was not rebuilt |
| The JSON of wave 4b against the real answers | Done, one test |
| A deployment through the route over two windows | Done, with the claim of the heartbeat and the answer over the agent's socket |

## Deviations

- **`services/softwareDeploymentLifecycle.ts`, one line.** The audit of a `policy_window` retry listed the devices that the
  request named (`requestedDeviceIds`). It has their number now (`requestedCount`), next to `retriedCount` and
  `skippedCount`. The retry of the other schedules is unchanged.
- **`services/policyWindowStart.ts`**: `windowReasonOf` takes two more fields, `dispatchedAt` and `completedAt`. They are
  optional, so that the tests that the second round of wave 2b writes for `pending` rows still compile.
- **`services/softwareDeploymentScheduleTypes.ts`**: the list `SOFTWARE_DEPLOYMENT_SCHEDULE_TYPES` moved there from
  `softwareDeploymentQueries.ts`, which still exports it.
- **The results read takes the page first and joins `device_commands` after it**, still in one statement and with the same
  rows, order and total. The unit tests of the route that count its queries were adjusted.
- Two unit tests (`softwareDeploymentQueries.test.ts`, `fleetDeploymentRequests.test.ts`) mock `policyWindowStart`, because
  the reads import it now.

## For waves 3c, 4a and 5

**The body of a create**, `POST /software/deployments[?orgId=]`:

```json
{
  "name": "Reader for everyone", "softwareVersionId": "…", "deploymentType": "install",
  "targetType": "devices", "targetIds": ["…"], "scheduleType": "policy_window"
}
```

Instead of `softwareVersionId`: `catalogId`, with `versionMode` and `requestedVersion` as today. Every `targetType` of today.
Leave `scheduledAt` and `maintenanceWindowId` out.

**`201`:**

```json
{
  "data": { "id": "…", "name": "Reader for everyone", "scheduleType": "policy_window", "scheduledAt": null, "maintenanceWindowId": null, "dispatchedAt": null },
  "windows": {
    "devices": 3, "withWindow": 2, "openNow": 1, "withoutWindow": { "none": 1, "opensTooLate": 0 }, "suppressPatching": 0,
    "nextOpening": { "at": "2027-01-03T07:00:00.000Z", "timezone": "UTC" },
    "lastDeviceOpening": { "at": "2027-01-03T07:00:00.000Z", "timezone": "UTC" }
  }
}
```

`data` is the whole deployment. With `catalogId` there is also `deployments`, one or two; `data` is the first and `windows` is
the sum over both. `warnings` as today.

**Refusals**, in this order. Only the last one is new:

| Status | Body | When |
|---|---|---|
| 401, 403 | as today | no token; no `devices:execute`; no second factor |
| 400 | as today, with the path `maintenanceWindowId` or `scheduledAt` | one of them with `policy_window` |
| 400 | as today, with the path `deploymentType` | `uninstall` or `update` |
| 400 | as today, `GROUP_TARGET_BROKEN`, `FILTER_TOO_LARGE`, … | group or filter targets; organization not named |
| 404 | as today | version or package not found |
| 403, 400 | as today | a device of a site that is not the caller's; no devices |
| **409** | `{ "code": "SERVERS_UPDATING", "error": "The servers are being updated. Try again in a few minutes." }` | a server of another version runs, or ran within two minutes; nothing was written |

**The other answers.** One test holds them against the JSON in the handoff of wave 4b:

```json
// GET /software/deployments/:id/results?limit=200&waiting=true   (next to the fields of today)
{ "data": [{ "id": "…", "deviceId": "…", "status": "pending", "queuedOffline": false, "sentAt": null,
    "waiting": true, "windowOpensAt": "2027-01-03T07:00:00.000Z", "windowClosesAt": "2027-01-03T09:00:00.000Z",
    "windowTimezone": "America/New_York", "waitUntil": "2027-02-05T10:00:00.000Z",
    "windowReason": null, "missedWindow": false, "cancelRequested": false }], "total": 1 }

// GET /software/deployments/:id   (`data`; the list has the same counts)
{ "data": { "id": "…", "scheduleType": "policy_window", "status": "pending",
    "counts": { "pending": 15, "waiting": 12, "inProgress": 0, "completed": 0, "failed": 0, "cancelled": 0, "total": 15 } } }

// POST /software/deployments/:id/cancel   (`data` is the deployment after the cancel)
{ "data": { "id": "…", "counts": { "pending": 1, "waiting": 0, "inProgress": 0, "completed": 1, "failed": 0, "cancelled": 2, "total": 4 } },
  "cancelledQueuedCommands": 1, "cancelledWaiting": 1, "cancelledQueued": 1, "alreadyHandedOver": 1 }

// POST /software/deployments/:id/retry   with { "deviceIds": ["…"] }, at most 1,000
{ "retriedDeviceIds": ["…"], "skippedDeviceIds": ["…"] }
```

`windowReason` is `none`, `opens_too_late`, `earlier_install_may_run` or `null`. The results read also takes `waiting=true`; any other value is 400. A device of a site that the caller cannot see
hides the whole deployment (404), as it always did.

- **3c (assistant):** the service is `createSoftwareDeploymentFromRequest` with `scheduleType: 'policy_window'` in the payload;
  it asks the servers itself and gives `windows`. `createDeploymentSchema` takes the type already, so the one thing that
  still refuses it is the tool's own list in `aiToolSchemasSoftware.ts` (and the enum in the definition of the tool).
  The `results` action has the new fields already, with `waiting` as a parameter of `listSoftwareDeploymentResults`.
- **5 (several organizations):** the same function per organization, with `requestId`. It asks the servers each time: ask once
  before the first organization too, so that no request ends half made. `windows` is per organization. The request's own
  schema still refuses the type.
- **4a (wizard):** the 409 is the one new answer to show. `windows` counts at the moment of the create and can differ from the
  preview.

**Callers of the create.** `createSoftwareDeployment` does not take the type: by its type, and at run time by an error.
`createPolicyWindowSoftwareDeployment` is the only way to make such rows, and only `createSoftwareDeploymentFromRequest` calls it.

| Caller | Held by |
|---|---|
| Automations, software policies | the type of `createSoftwareDeployment`, a type test, and the error at run time |
| Deployment requests for several organizations | a type test and a test of the schema |
| `POST /software/deploy` | a route test |
| Uninstall, update | schema and route tests |

**Who reads the two window columns** (`git grep` for both spellings, tests left out):

| File | What |
|---|---|
| `services/softwareDeploymentQueries.ts`, `policyWindowFieldsOf` | the one function that turns them into an answer, called for the results read only |
| `services/policyWindowStart.ts`, `windowReasonOf` | the reason, called by that function |
| `services/policyWindowStart.ts`, `jobs/policyWindowStarts.ts` | write them, and read them to end a wait |

The route and the assistant's `results` action share the results read. The list, the single deployment and the requests for
several organizations give counts and states only. No export has these rows.

## Measured

`EXPLAIN (ANALYZE, BUFFERS)` of the real read, 10,000 waiting devices in one deployment, a third of them with an earlier
command, 20,000 devices and 100,000 commands in the tables, page of 200:

- **Before:** the command table was read in full for each page, all 100,000 rows.
- **Now:** by its primary key, for the page only (58 look-ups for 200 rows). The restore point is read 200 times, for the page.
- The windows are read for the waiting rows of the page only; a test holds that. Without a waiting row nothing is read.
- **What still grows, as before this wave:** the count, and the sort by host name, which goes over the rows of the
  deployment and their devices. To take that away the page needs another order or a stored name, which changes the answer.

## What a person should look at in a browser

Needs the web of wave 4a or 4b; the API alone can be used with the body above.

1. Give a device a maintenance window in a Configuration Policy that opens in a few minutes. Create the deployment.
2. Open the deployment: the device waits, with the time in the zone of the window. Nothing is installed.
3. When the window opens, the install starts within a minute or so, and the row ends as completed.
4. Repeat with a device that is switched off during the window: afterwards it waits again and says that it missed the window.
5. Repeat with a device without a window: the row says so, and links to the Configuration Policies.
6. Cancel one that waits, and retry one that failed.

## Checks

| Check | Result |
|---|---|
| The new integration file | 20 passed |
| Nine integration files for the software deployments (status, list filters, preview, requests, cancel and retry, start, waiting, sweep, device exit) | 468 passed |
| Four more for the shared create and the other schedules (fan-out baseline, partial fan-out, dependency pinning, selection of the scheduler) | 138 passed |
| `restorePointInlineBadge` and the site scope of software deployments (integration) | passed |
| Unit tests that the changed files reach, 413 files, the named suites among them | 12,505 passed, 1 skipped |
| `src/services/softwareDeployment.test.ts`, `src/routes/software.test.ts` after the last edit | 371 passed |
| `npx vitest run contract`, 295 files | 9,704 passed, 3 skipped |
| `.github/scripts/integration-suites.test.mjs` | 26 passed |
| `pnpm pre-pr` | 63 passed, **2 failed**, both below |

The two failures of `pre-pr`:

- **Type check of the API: stopped for lack of memory**, without a type error. Then each of the nine projects of
  `tsconfig.tests.json` was built by itself with the same `tsc --build`: all nine exit 0, on the final code.
- **`golangci-lint`**: a system header (`pcap.h`) that `internal/discovery` needs is not installed here. No Go file is changed.

**Seen red.** Unit: 15 of 45 (the type, the 409 for each reason, the answer, each end of `windowReason`). Integration: 15 of 19
(type refused, fields missing). API docs: 4. The tests of the other schedules were green on the unchanged code.

**Seen red again by breaking the code**, one place at a time, each found by one test or more: `missedWindow` without `dispatched_at`;
a mark shown as a date; the old command on a waiting row; `cancelRequested` on an ended row; the servers not asked;
`waiting=true` without the first check; 34 days; the fingerprint lost; the last limit of the sweep ignored; the list of devices in
the audit. The tests added last (`/software/deploy`, the error at run time, the windows read for the page only) were written
after the code and not seen red.

## Review

Review run: in-session reviewer subagent. It found no way for an install to run outside a window, and no deployment without
waiting rows. Six findings, all low: two wrong sentences in the API docs and a missing test that the windows are read for the
page only are fixed; the reason of a closed window, the two rare reasons of a failed row and the zone without a policy are
under "Read first".

## Refused calls

None.

## Not verified

- Nothing was seen in a browser.
- No real agent: the claim and the answer go through the code of the heartbeat and of the agent's socket.
- The wait of 35 days and the windows were moved in the database, not waited for.
- `golangci-lint` did not run here (a system header is missing); no Go file is changed.
- The whole API unit suite was left to CI.

## Decisions for the owner

1. Item 2 of "Read first": should the reason `earlier_install_may_run` end with its window? Recommended: yes, in wave 2b.
2. Are the two rare reasons under item 3 good enough? The other way is to compare the stored text of the row. Kept as asked.

## Release note

API: software deployments accept `scheduleType: "policy_window"`. Each device installs in the maintenance window of its
Configuration Policy. `scheduleType: "maintenance"` with a window id stays accepted and is deprecated.

## Pull request text

feat(api): software deployments wait for the maintenance window of each device (create and reads)

````markdown
## Summary

`POST /software/deployments` accepts `scheduleType: "policy_window"`, for installs. Each device waits for the maintenance
window of its own Configuration Policy.

- **Create.** One waiting row per device, with a first check now and the end of the wait in 35 days. Nothing is queued or
  pushed. The answer has `windows`: how many of the devices have a window, and when the windows open. A window id or a start
  time with this type is refused.
- **While servers of two versions run** the create answers `409 SERVERS_UPDATING` and writes nothing.
- **Results.** Each row says whether the device waits, its window with the time zone, until when it waits, why it has no window,
  whether it missed one, and whether a cancel came too late. `waiting=true` gives only the waiting devices.
- **Audit.** A create names the schedule and how many devices have a window; a retry names numbers.
- **API docs** for all of it. `scheduleType: "maintenance"` with a window id stays accepted and is deprecated.

Automations, software policies, `POST /software/deploy` and deployment requests for several organizations do not take the type.

## Also changed

- The results read takes the page before it joins the commands. Same rows, order and total for every schedule.
- Files outside the list of the plan: `softwareDeploymentScheduleTypes.ts` (the list of types moved there),
  `policyWindowStart.ts` (the reason of a failed device), one line of `softwareDeploymentLifecycle.ts` (the audit of a retry),
  and three test files that count queries or mock modules.

## Linked Issues

Closes #15460
Refs #15447

## Merge Danger

**Door:** one-way: a schedule type and answer fields of the public API. The code itself can be reverted after the waiting
deployments are cancelled.

**Blast radius:** software deployments

## Type of Change

- [ ] Bug fix
- [x] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [x] Added new tests

- New integration file, over HTTP against Postgres and Redis: 20 passed. It runs one deployment over two windows: one device
  installs in the first, the other one misses it, waits again and installs in the second.
- Thirteen more integration files for software deployments and their other schedules: 606 passed.
- Related unit tests, 413 files: 12,505 passed, 1 skipped. Contract tests, 295 files: 9,704 passed, 3 skipped.
- Type check of the API: all nine projects pass, built one by one. ESLint passes.
- The tests of the other schedules were green before the change. The new ones were red first, except three small
  guards that were added last. Ten deliberate faults in the code were each found by a test.

## Not verified

- Not seen in a browser; no real agent took part.
- The whole API unit suite was left to CI.
- `golangci-lint` did not run here (a system header is missing); no Go file is changed.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- No setting, page or table is added.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MiwLb34F1a2gUWe7mx
````
