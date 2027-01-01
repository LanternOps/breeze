# Wave 5 (#15464), step 1: several organizations, the API

Branch `feature/15447-deployment-policy-windows/wave-15464-api`, from `feature/15447-deployment-policy-windows/wave-15460`.
**No pull request was opened**, as asked; its text is below. Nothing was aborted: the design fits the code.

## Read first

No name, type or text of "The contract" was changed. What the other waves should know:

1. **Two reuse texts, one code.** A request id that was used with another schedule type gets `409 DEPLOYMENT_REQUEST_ID_REUSED` with the
   text `This request id was already used with another schedule type. Start a new request.` Another package, type or sender keeps the text
   of today. This is also new between `immediate` and `scheduled`, as the brief asks.
2. **The preview has `asOf`** beside `windows`, like the preview of a single deployment. Only with `policy_window`.
3. **`counts` in the list of requests is there only for a `policy_window` request**, so that the other rows stay as they are.
   In `GET /:requestId` the counts are per deployment, as today; there is no sum for the request.
4. **Ids in capital letters are the same ids.** The create now reads `requestId`, `softwareVersionId` and `catalogId` in small letters, so
   the same request in both spellings at the same time installs once. This holds for every schedule; the answer has the id in small letters.

One private note for the orchestrator: `apps/api/src/services/maintenanceWindowBatch.ts`.

## What was asked for, and where it stands

| Asked | State |
|---|---|
| The other schedules keep everything; tests first | Done: 2 integration tests, green before the change and after it |
| The schema takes `policy_window`, refuses `scheduledAt` with it; `maintenance` stays refused | Done; the refusal names `policy_window` now |
| The servers are asked once before the first organization; 409 as for a single create; the lock is given back | Done |
| A server of another version in the middle | Done: that organization is `not_created` with the text, the same request makes only the missing ones |
| The same request id with another schedule type | Done, also for a split into two deployments and a request that failed in some organizations |
| The preview: `windows` per organization and one sum, in batches, one moment | Done; 30 organizations take one read and the same statements as 2 |
| The create: `windows` per organization, numbers in the audit | Done |
| The reads: `counts.waiting` | Done |
| Cancel and retry for a whole request | No such endpoint exists, and none was added. Each deployment is cancelled and retried by itself |
| Limits measured | Done, below |
| API docs | Done. No route of deployment requests was in the OpenAPI document, so all four are described now |
| A request over three organizations runs to its end | Done |

**`scheduled` with another time and the same id** keeps the answer of today: `201`, each organization `existing`, and the first time stays. The
new time is ignored without a word. One test holds it.

**The status of a request while some wait for weeks:** `pending` while every device still waits for its first start, then `in_progress` until every
device of every organization has ended, also when whole organizations are done. At the end `completed`, `completed_with_errors`, `failed` or
`cancelled`. A device that no window reached in 35 days ends as failed. Each deployment has its own status beside it. One test holds it.

## For the web half

**Body**, `POST /software/deployment-requests`; the preview takes the same without `requestId`:

```json
{ "requestId": "…", "name": "Reader for everyone", "softwareVersionId": "…", "deploymentType": "install",
  "partnerGroupIds": ["…"], "scheduleType": "policy_window" }
```

Instead of `softwareVersionId`: `catalogId`, with `versionMode` and `requestedVersion` as today. Leave `scheduledAt` out.

**`POST /preview`, `200`** (the types are `PolicyWindowCounts` of `@breeze/shared`):

```json
{ "deviceCount": 3, "warnings": [], "asOf": "2027-01-01T10:00:00.000Z",
  "windows": { "devices": 3, "withWindow": 2, "openNow": 1, "withoutWindow": { "none": 1, "opensTooLate": 0 }, "suppressPatching": 0,
    "nextOpening": { "at": "2027-01-08T10:00:00.000Z", "timezone": "UTC" }, "lastDeviceOpening": { "at": "2027-01-08T10:00:00.000Z", "timezone": "UTC" } },
  "organizations": [{ "orgId": "…", "orgName": "…", "deviceCount": 1, "windows": { "devices": 1, "withWindow": 1, "openNow": 1,
    "withoutWindow": { "none": 0, "opensTooLate": 0 }, "suppressPatching": 0, "nextOpening": null, "lastDeviceOpening": null } }] }
```

The preview does not ask the servers, as the one of a single deployment does not.

**`POST /`, `201`**, organizations by name:

```json
{ "requestId": "…", "warnings": [], "organizations": [
  { "orgId": "…", "orgName": "A", "deviceCount": 1, "outcome": "created", "deploymentIds": ["…"], "windows": { "devices": 1, "…": "as above" } },
  { "orgId": "…", "orgName": "B", "deviceCount": 1, "outcome": "existing", "deploymentIds": ["…"] },
  { "orgId": "…", "orgName": "C", "deviceCount": 1, "outcome": "not_created", "deploymentIds": [],
    "message": "The servers are being updated. Try again in a few minutes." }] }
```

`windows` is there only for `created`. `failed` has `deploymentIds` and may have `message`, as today.

**What the page must say when one organization was not made.** The `201` does not mean that all were made: read each `outcome`. For `not_created` show the
organization and its `message`, say that the other deployments stay and go on, and offer to send **the same body with the same `requestId`** again.
That makes only what is missing; the others come back as `existing`, without `windows`. While servers are updated that second send can get the 409 for the whole request:
then nothing new was made, and what was made before still stays. So do not write "nothing was deployed" for a 409 after a first `201`.

**Refusals of the create**, in this order:

| Status | `code` | When |
|---|---|---|
| 401, 403 | as today | no token; no `devices:execute`; no second factor |
| 400 | none | `scheduledAt` or an unknown field such as `maintenanceWindowId` with `policy_window`; another wrong field |
| 400 | `FLEET_DEPLOYMENT_SCHEDULE_UNSUPPORTED` | `maintenance` |
| 403 | `FLEET_DEPLOYMENT_FULL_ACCESS_REQUIRED`, `FLEET_DEPLOYMENT_SITE_RESTRICTED` | as today |
| 409 | `DEPLOYMENT_REQUEST_IN_PROGRESS` | the same request is being processed |
| 503 | none | the lock of the request cannot be taken |
| 404, 400 | `NOT_FOUND`, `FLEET_DEPLOYMENT_PACKAGE_NOT_PARTNER_OWNED` | the package |
| 409 | `DEPLOYMENT_REQUEST_ID_REUSED` | another package, type, **schedule type** or sender |
| 404, 400 | `DEVICE_GROUP_NOT_FOUND`, `NO_TARGETS`, `FLEET_DEPLOYMENT_TOO_MANY_DEVICES` | the groups |
| **409** | **`SERVERS_UPDATING`**, text `The servers are being updated. Try again in a few minutes.` | this send made nothing |
| 200 | `FLEET_DEPLOYMENT_NOT_CREATED`, `success: false` | every organization is `not_created`; `organizations` has the reasons |

After a change of the schedule in the wizard, use a new `requestId`. An older server answers the new type with 400.

**The reads:**

```json
// GET /software/deployment-requests   (`counts` only for policy_window)
{ "data": [{ "requestId": "…", "name": "…", "createdAt": "…", "createdBy": "…", "organizationCount": 3, "deviceCount": 8, "status": "in_progress",
    "counts": { "pending": 4, "waiting": 3, "inProgress": 0, "completed": 2, "failed": 1, "cancelled": 1, "total": 8 } }],
  "pagination": { "page": 1, "limit": 25, "total": 1 } }

// GET /software/deployment-requests/:requestId
{ "requestId": "…", "name": "…", "organizations": [{ "orgId": "…", "orgName": "…", "deployments": [
    { "id": "…", "scheduleType": "policy_window", "status": "pending",
      "counts": { "pending": 2, "waiting": 2, "inProgress": 0, "completed": 0, "failed": 0, "cancelled": 0, "total": 2 } }] }] }
```

## Deviations

- `asOf` in the preview, and the ids in small letters (items 2 and 4 above).
- `softwareDeploymentOps.policyWindow.test.ts`: one test held that requests refuse the type. It now holds that they take it.
- `listQuerySchema` of the route is exported, so that a test can compare it with the API docs.

## Measured

500 devices, the most that a request may have, in 1, 50 and 500 organizations. A partner-wide policy, and an own policy for up to 50 of the organizations.

| | 1 | 50 | 500 | The same with another schedule |
|---|---|---|---|---|
| Statements of the preview | 16 | 16 | 16 | 14 to 15 |
| Statements of the create | 30 | 765 | 7,515 | 27, 615, 6,015 (`scheduled`) |

- **Preview:** the windows are two statements: the devices, and the policies with their settings. They stay two with any number of organizations; rules of device groups can add statements
  per level. The size of the answer grows with the number of organizations.
- **Create:** 15 statements per organization and 15 for the request; `scheduled` has 12 per organization. The three more are the time and the two reads of the windows. With a split into Windows and macOS an organization has more.
  The create of an organization is not changed by this wave, and asks the servers once each time; that is not in these numbers.
- **`EXPLAIN (ANALYZE, BUFFERS)` of the window read:** assignments, feature links, settings and group members are found by index. Devices, sites and organizations are read in full at this size, because nearly all
  rows of the test database belong to the request. The small policy table is read in full only for one organization.

## What a person should look at in a browser

Nothing yet: the web half is not built. With the API alone:

1. Three organizations with a device each, all in one partner-wide group: one with a window that is open, one with a window next week, one without a policy.
2. Send the preview, then the create, with the bodies above. Compare the numbers.
3. Only the first device installs, within a minute or so. The request is **In progress** and says that two wait.
4. Send the same create again: three times `existing`, and no second install.

## Checks

All on the final code.

- Integration tests: 8 files, 156 passed. They are the files about deployment requests, the single create with the windows, the start and the status of it, the window preview, the list filters and the paging.
- Contract tests: 295 files, 9,704 passed, 3 skipped.
- Unit tests: `openapi*`, `policyWindowPreview`, `softwareDeploymentOps.policyWindow`, `fleetDeployment*` and the route: 13 files, 165 passed.
- The full API unit suite was not run. CI runs it.
- API typecheck: source and all eight test projects, no errors.
- `pnpm pre-pr`: 64 passed, 1 failed. The failure is `golangci-lint`: the system header `pcap.h` is not installed here, so one Go package does not compile. This branch changes no Go file.

**Seen red.** 14 of 17 integration tests before any change, because the type was refused. Then 12 of 17 with only the schema changed, each for its own reason: no `windows`, no 409,
two organizations made where one should be, a reused id accepted, no `counts`. OpenAPI: 3, and 1 for the page size. Capital letters: both sends answered 201.
The unit tests of the service and the preview were written after the code and not seen red.

## Review

Review run: in-session reviewer subagent. No defect in the new behaviour. Fixed: the page size of the list in the API docs, ids in capital letters, and a test that counted
statements only for devices without a policy. Not changed: the create of each organization asks the servers inside its own transaction. When Redis stops answering in the middle,
each further organization waits for the time limit of that question, and ends as `not_created`. See decision 1.

## Refused calls

None.

## Not verified

- No browser, no real agent: the claim and the answer go through the code of the heartbeat and of the agent's socket.
- The windows and the 35 days were moved in the database, not waited for.
- The check of the servers is a stand-in in the new tests; the real one is tested through the single create.
- The whole API unit suite and the other integration suites were left to CI.

## Decisions for the owner

1. After the first organization that is refused because of an update, should the rest be `not_created` without asking again? Kept as asked: each one asks.
2. A second send gets the 409 also when every organization already has its deployment. Kept as asked; the page should word it as above.
3. Should `scheduled` with another time and the same id be refused too? Kept as today.

## Release note

API: a deployment request for several organizations accepts `scheduleType: "policy_window"`. Each device installs in its own maintenance window.

## Pull request text

feat(api): a deployment to several organizations can wait for the maintenance windows (API)

````markdown
## Summary

`POST /software/deployment-requests` accepts `scheduleType: "policy_window"`. The request makes one deployment per organization, and each device waits for the maintenance window of its own
Configuration Policy.

- **Preview.** `windows` for each organization and for the whole request, and `asOf`. The windows of all organizations come from one read in batches of 500 devices.
- **Create.** `windows` for each organization that was created. While servers of two versions run, the whole request answers `409 SERVERS_UPDATING` and writes nothing. When such a server appears in the
  middle, the remaining organizations are `not_created` with that text, and the same request makes only those.
- **One request id, one schedule type.** The same id with another schedule type is refused with `DEPLOYMENT_REQUEST_ID_REUSED`. Ids in capital letters count as the same ids.
- **List.** A `policy_window` request has `counts`, with `waiting` as a part of `pending`.
- **API docs** for the four routes of deployment requests.

`maintenance` stays refused with its code; the text names `policy_window`. Preview and reads of the other schedules are unchanged.

## Also changed

- `policyWindowPreview.ts`: one function that counts per group of devices. `countPolicyWindows` answers as before.
- `softwareDeploymentOps.policyWindow.test.ts`: one test held that requests refuse the type.

## Linked Issues

Refs #15464
Refs #15447

## Merge Danger

**Door:** one-way: a schedule type and answer fields of the public API. The code itself can be reverted after the waiting deployments are cancelled.

**Blast radius:** software deployments to several organizations

## Type of Change

- [ ] Bug fix
- [x] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [x] Added new tests

- Integration tests for deployment requests, the single create with the windows, its start and status, the preview and the lists: 156 passed.
- Contract tests: 9,704 passed, 3 skipped.
- Unit tests of the changed services, the route and the OpenAPI document: 165 passed.
- API typecheck, source and tests: no errors.
- `pnpm pre-pr`: 64 passed, 1 failed. `golangci-lint` could not compile one package because `pcap.h` is not installed where it ran. No Go file is changed.

## Not verified

- Not seen in a browser; no real agent took part.
- The whole API unit suite and the other integration suites were left to CI.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- No setting, page or table is added.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MjAz81ewrx66jkkUfH
````

## Round 2

Work branch tip: `790588e5b2`. This section corrects what is above it. It is a second commit on this handoff branch, whose other files are still those of round 1: take the code from the work branch.

### What changed

1. **One request id, one request, also when the request lock in Redis is lost** (`fleetDeploymentRequests.ts`). The transaction of each organization starts with an advisory lock on the request id alone.
   Then the check of the request id runs again, over the rows of all organizations: package, type, schedule type and sender. After that comes the lock on (request id, organization), as it was.
   - Nothing was made by this call: `409 DEPLOYMENT_REQUEST_ID_REUSED` for the whole request, with the same texts as the first check.
   - An organization was made (`created` or `failed`): this one and all remaining ones are `not_created` with that text, and each has its audit entry. An organization that is `existing` was not made by this call.
   - Two calls with the same body can take turns. Each organization is made once, and both answers name the same deployments: `created` in one and `existing` in the other.
   - The first check and the second one are now one function.
2. **The texts.** `policy_window` in the OpenAPI document and in `reference/api.mdx` now says: "An install is handed over while the window of the device is open. Once handed over, it runs to its end, also after the window has closed."
   The single create had no such words, and made the same promise. Its text has them now too.
3. **Two deployments.** `deploymentIds` and `reference/api.mdx` say that with `catalogId` an organization with both Windows and macOS devices gets two deployments, and two ids.
4. Not asked for, one half sentence: the text of `not_created` adds "or a new request when `message` says so", because of item 1.

**For the web half:** a `not_created` with the text of a used request id is not solved by sending the same request again. The page needs a new `requestId` there. The `message` says "Start a new request."; there is no code per organization.

**Numbers above that changed:** the create has two more statements per organization, in every schedule: 17 instead of 15, and 14 instead of 12 for `scheduled`. For 1, 50 and 500 organizations that gives 32, 865 and 8,515
(`scheduled`: 29, 715 and 7,015). This is counted from the code, not measured again. The preview is unchanged.

### Seen red

- Integration, 4 of 5 new tests, on the code of round 1: `immediate` after `policy_window` and `policy_window` after `immediate`, each with the first call held before its first commit and its key deleted (the second call got `201`);
  another schedule type that appears before the first organization; and one that appears after an organization was made.
- The fifth, two calls with the same body, was green before the change too. It is a guard.
- Two of the four first failed for a mistake in the test itself. They were corrected and seen red again on the code of round 1.
- Unit: 9 new tests of the second check, and the test that holds the order of the locks. OpenAPI: 2 new tests.

### Checks, on the final code

- Integration: 8 files, 161 passed (deployment requests, the single create with the windows, its start and status, the window preview, the list filters, the paging).
- Unit: `fleetDeployment*`, the route and `openapi*`: 11 files, 138 passed.
- API type checks, source and all eight test projects: no errors.
- `pnpm pre-pr`: 64 passed, 1 failed: `golangci-lint`, again only for the missing system header `pcap.h`. No Go file is changed.
- Not run again: the contract tests, `policyWindowPreview` and `softwareDeploymentOps.policyWindow`. Their code did not change in this round.

### Corrected sentences of the pull request text

Under "Summary", these three replace the ones with the same beginning:

````markdown
- **One request id, one request.** The same id with another schedule type is refused with `DEPLOYMENT_REQUEST_ID_REUSED`. The check runs again in the transaction of each organization, under a lock on the request id, so it holds also when the
  request lock in Redis is lost. When an organization was already made by this call, the remaining ones are `not_created` with the same text. Ids in capital letters count as the same ids.
- **Create.** `windows` for each organization that was created. While servers of two versions run, the whole request answers `409 SERVERS_UPDATING` and writes nothing. When such a server appears in the
  middle, the remaining organizations are `not_created` with that text, and the same request makes only those.
- **API docs** for the four routes of deployment requests. The text of `policy_window`, also for a single deployment, says that an install is handed over while the window is open and then runs to its end, also after the window has closed.
````

Under "Testing", instead of the list:

````markdown
- Integration tests for deployment requests, the single create with the windows, its start and status, the preview and the lists: 161 passed. Two calls with one request id side by side, without the request lock, are among them.
- Unit tests of the request service, the route and the OpenAPI document: 138 passed.
- Contract tests, before the last commit: 9,704 passed, 3 skipped.
- API typecheck, source and tests: no errors.
- `pnpm pre-pr`: 64 passed, 1 failed. `golangci-lint` could not compile one package because `pcap.h` is not installed where it ran. No Go file is changed.
````
