# Software Deployments Use the Windows of Configuration Policies — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the global sections
> here, then your wave. In every task the failing test is written and seen red first.

**Problem.** A technician wants an install to run in each customer's maintenance window. The windows live in
Configuration Policies. The deployment wizard knows only another kind of window, which no page creates.

**Goal.** The wizard offers **In each device's maintenance window**. Each device gets the install when its own policy
window opens. A device that missed its window waits for the next one, for 35 days at most.

**Spec.** `docs/superpowers/specs/vuln-patch/2026-12-27-deployment-policy-windows-spec.md`, approved 2026-12-27 with
option a on D1, D2 and D3. The rulings are final. "§" below means that spec.

**Written against.** `main` at `380d885afe47`. API paths are relative to `apps/api/src/`, web paths to
`apps/web/src/`, unless they start with `apps/`, `packages/`, `docs/`, `agent/` or `e2e-tests/`. "Integration test"
means a file in `apps/api/src/__tests__/integration/`. Lines drift: find each symbol again before you edit.

**Evidence.** **verified**: the author read the code at that commit. **inferred**: a conclusion that the wave confirms
first. A name or a line with no label is verified. Nothing was run: the lock order was checked by reading.

**Tracking.** This plan has more than one wave. Before the first wave, `register_feature` makes the parent issue and
one sub-issue per wave, and its number goes into a `tracking_issue:` line at the top of this file.

## What exists

| Part | Today |
|---|---|
| The scheduler | `jobs/softwareDeploymentScheduler.ts`: `runSoftwareDeploymentSchedulerTick` every minute, one worker job at a time; `admitDueDeployment` claims a whole deployment and queues in one transaction, `deliver()` pushes after the commit |
| The fan-out | `buildAndDispatchSoftwareInstalls` (`services/softwareDeployment.ts:701`) takes `scopeToDeviceIds`, `deviceRetryCounts` and `deferDelivery`. `dispatchSoftwareInstallToDevice` (`:210`) gives every install the standard delivery length |
| The deadline | `OfflinePolicy` (`services/commandOfflinePolicy.ts:9`) is `reject` or `queue` with a length; `deliverByFor` (`:442`) makes the time |
| Handover | `services/commandDispatch.ts`: `claimInSavepoint` (push), `claimPendingCommandsForDevice` (heartbeat), `releaseClaimedCommandDelivery`, `expireRefusedClaimedCommandDelivery` |
| The answer | `routes/agentWs.ts` and `routes/agents/commands.ts` close the command, then call `reconcileSoftwareInstallResult` (`services/softwareDeploymentResult.ts:175`). The payload of a closed command keeps `deploymentId` and `retryCount` |
| The reaper | `jobs/staleCommandReaper.ts`, every 2 minutes. `reapStaleDeviceCommands` and `reapStaleSoftwareDeploymentResults` each run in one transaction of their own |
| Cancel and retry | `services/softwareDeploymentLifecycle.ts` |
| Status | `computeSoftwareDeploymentAggregateStatus` (JS) and `softwareDeploymentAggregateStatusSql` (SQL) in `services/softwareDeploymentQueries.ts`; an integration test compares them |
| Windows | `checkDeviceMaintenanceWindows` (`services/maintenanceWindowBatch.ts:107`), `projectNextConfigPolicyWindow` (`services/maintenanceWindowProjection.ts:121`), `isInMaintenanceWindow` (`services/featureConfigResolver.ts:3622`) |
| Running servers | Nothing asks them yet. Wave A1 of another plan builds the shared check before this plan needs it (see The contract) |
| Lock helpers for tests | `helpers/lockWaiters.ts` (`waitForLockWaiter`), and `retryOnTransientLockError` (`utils/pgErrors.ts:78`) for code |

## Global constraints

- **Only `policy_window` gets new behaviour.** `immediate`, `scheduled`, `maintenance` and `maintenance_window` keep
  their outcomes, texts and deadlines. The order of locks changes for all of them, and nothing else. Every wave runs
  the existing suites of its files without editing an assertion. A changed assertion is named in the PR with its
  reason.
- **A row waits** when it is `pending` and `window_next_check_at` is set. No code uses another test for it.
- **One order of locks** (§2.8): deployment, device, result rows, commands; several rows of one table by id. A path
  can leave steps out and never goes back. `SKIP LOCKED` can stand anywhere, because it never waits.
- **Every write from a command to its row names the command and the attempt** (from wave 1b-5 on).
- **Times of a handover are compared by the database** with `clock_timestamp()`, not by a JavaScript date.
- **No rule reads a message text.** Kinds and reasons are fields.
- **Nothing waits for the start's own transaction.** The start calls no settling of automation actions and nothing
  else that writes a deployment row or a result row on a second connection.
- **Background work has system access,** so it checks the organization of each device itself, under a lock (§2.3).
- **Nothing creates a waiting row before wave 3b.** Tests make them with the shared fixture of wave 1a.
- **No new table, setting, permission, environment variable or flag.** A wave that finds it needs one stops and amends
  this plan.
- Mutations in the web go through `runAction`. A list of devices is a `DeviceListView`. Every new control has a
  `data-testid`. A new, changed or removed English text changes in all eight locales
  (`de-DE en es-419 fr-CA fr-FR it-IT pt-BR tr-TR`).
- **A possible security gap is never described** in a PR, an issue or a file here. Hand it to the maintainers
  privately.
- Public repository: no customer or person names, hosts or environment details.
- **Every PR** targets `main` and closes only its own wave issue. A web PR carries the `docs/agents/ui-coherence.md`
  §6 statement.

## The contract

### Storage (wave 1a)

`software_deployments.schedule_type` gets the value `policy_window`; `maintenance_window_id` stays empty. Six
columns on `deployment_results`, all nullable, no default. `timestamp` with a time zone, because they are compared
with `clock_timestamp()`:

| Column | Type | Drizzle |
|---|---|---|
| `window_next_check_at` | `timestamptz` | `windowNextCheckAt` |
| `window_opens_at` | `timestamptz` | `windowOpensAt` |
| `window_closes_at` | `timestamptz` | `windowClosesAt` |
| `window_wait_until` | `timestamptz` | `windowWaitUntil` |
| `dispatched_at` | `timestamptz` | `dispatchedAt` |
| `cancel_requested_at` | `timestamptz` | `cancelRequestedAt` |

Index `deployment_results_window_next_check_idx` on `(window_next_check_at)
WHERE status = 'pending' AND window_next_check_at IS NOT NULL`.

`device_commands.executed_at` has no zone; `software_deployments.dispatched_at` and `device_commands.deliver_by` are
`timestamptz`. Compare the two kinds only with an explicit `AT TIME ZONE 'UTC'` on the one without a zone in SQL, or
in JS as instants. On `software_deployments.dispatched_at` that conversion is wrong.

### The shared check of the running servers (wave A1 of another plan)

**This plan builds nothing of it.** Wave A1 of
`docs/superpowers/plans/vuln-patch/2026-12-27-approve-and-deny-side-by-side.md` (branch
`spec/software-approve-and-deny`) builds it, alone and first, in release N. A1 names no feature and registers the
queues of both features. Wave 2b adds the name `policy_window`; wave 3b asks. Both plans hold this one contract,
word for word:

```ts
// apps/api/src/services/serverFeatureNames.ts (imports nothing; serverFeatures.ts exports all of it again)
export const SERVER_FEATURES: readonly ServerFeature[];              // what every process of this version can do
export type ServerFeature = 'policy_window' | 'software_list_answers'; // each feature adds its own name in its own wave
export const FEATURE_QUEUES: Record<ServerFeature, { atLeastOne: readonly string[]; ifAny: readonly string[] }>;
/** BullMQ worker `name`: `features:a,b`, no spaces; undefined with no feature. */
export function featureWorkerName(): string | undefined;

// apps/api/src/services/serverFeatures.ts
export type FeatureSupport = { ok: true } | { ok: false; reason: 'old_process' | 'no_process' | 'no_worker' | 'unreadable' };
/** Asks the running processes now. Never throws. */
export function readFeatureSupport(feature: ServerFeature): Promise<FeatureSupport>;
/** The software deployment scheduler's tick, once a minute, first, in its own try. Never throws. */
export function noteFeatureSupport(): Promise<void>;
/** The note has been true for 120 s or more, was checked at most 180 s ago, and readFeatureSupport is ok now. Never throws. */
export function serverFeatureReady(feature: ServerFeature): Promise<FeatureSupport | { ok: false; reason: 'too_soon' }>;
```

- **Clock:** every time in the note and every comparison uses the Redis command `TIME`, so clocks of different
  machines do not matter. No function takes a time.
- **API processes:** the instance record gets `features: [...]`; an older record or a bare token reads as none. At
  least one live record, and each one names the feature.
- **Job processes:** the name is read from `rawname` of `Queue.getWorkers()`, after `:w:`. A client without a name
  is an older process. A Redis that refuses `CLIENT LIST` is `unreadable`. An entry of another Redis database
  number than our own is ignored; one without a readable `db` counts.
- **Queues:** `policy_window`: at least one worker on each of `stale-command-reaper` and
  `software-deployment-scheduler`. The second one because a process whose `staleCommandReaper` fails to start
  closes that worker and reaps on a timer: an old process with `BREEZE_ROLE=worker` in that state would be in
  neither list. `software_list_answers`: at least one worker on each of `software-compliance`,
  `software-remediation`, `action-intents`; if there are any, `flow-runs` and `ai-agent`. All of these workers have
  `placement: 'global'` in `services/workerRegistry.ts`, so the same processes start them. Every worker on a listed
  queue must name the feature. A source test holds that every queue in `FEATURE_QUEUES` has a worker that passes
  `featureWorkerName()`, and that every name fits a Redis client name (`^[a-z][a-z0-9_]{0,40}$`).
- **Note:** one Redis hash per feature, `server-feature:<name>`, with `since` and `checkedAt`, expiring after 10
  minutes. Deleted when a check fails. A gap of more than 180 s between two checks starts `since` again. The note
  is written when a tick starts, and one tick can handle up to 200 deployments one after another. With one worker
  process, a tick longer than 180 s makes the feature `too_soon`. So the wave that names the first feature also
  writes the note between two deployments of a tick, at most once a minute.
- **Deadline:** every read ends after 3 seconds and is then `unreadable`.
- With an empty `SERVER_FEATURES` nothing is read from Redis. Tests use an invented name, passed to inner functions
  that take a plain string. Two tests expect the empty list and change with the first feature: `with an empty
  SERVER_FEATURES nothing is read from Redis` in `serverFeatures.test.ts`, and `reads a record that names features`
  in `agentCommandRelayPermit.integration.test.ts`.

### The row of an install, locked first (wave 1b-1)

```ts
// services/softwareInstallRowLock.ts
export type InstallRowLock =
  | { kind: 'none' }                               // not a software_install, or no deployment in the payload, or no row
  | { kind: 'busy' }                               // only with skipLocked
  | { kind: 'locked'; row: { id: string; status: string; retryCount: number; deviceCommandId: string | null;
      windowNextCheckAt: Date | null; windowWaitUntil: Date | null; cancelRequestedAt: Date | null } };
/** A row of a `policy_window` deployment: `window_wait_until` is set when the row is made and never emptied. */
export function isPolicyWindowRow(row: { windowWaitUntil: Date | null }): boolean;
/** Reads the command without a lock, finds the row by the payload's deployment and the command's device, locks the row. */
export function lockInstallRowOfCommand(tx: DbExecutor, commandId: string, opts?: { skipLocked?: boolean }): Promise<InstallRowLock>;
/** The same for many commands: one statement, `ORDER BY deployment_results.id`. */
export function lockInstallRowsOfCommands(tx: DbExecutor, commandIds: readonly string[], opts?: { skipLocked?: boolean }): Promise<Map<string, InstallRowLock>>;
```

It reads and locks `deployment_results` only. It does not join the deployment: a device can answer after it moved to
another organization, and the deployment stays in the old one. So every path of a command asks `isPolicyWindowRow`,
not the schedule type.

### The deadline (wave 1b-4)

```ts
// services/commandOfflinePolicy.ts
export type OfflinePolicy =
  | { kind: 'reject' }
  | { kind: 'queue'; deliverWithinMs: number }
  | { kind: 'queue'; deliverBy: Date };            // stored unchanged
```

`BuildAndDispatchSoftwareInstallsInput` gets `deliverByForDevice?: Record<string, Date>`. Without it, today's length.

**Fields on the command.** `result.sentOnce = true` on a `pending` command that was given back after a try to send it.
`result.deliveryDeferred` and `result.deliveryRefusal` stay, and a release merges its field into `result` instead of
replacing the whole value. The end of a command reaches its owner as
`endKind: 'refused' | 'deferred' | 'never_handed_over' | 'no_answer'`.

### The window of a device (wave 2a)

```ts
// services/deviceWindows.ts
export interface DeviceWindow {
  /** The open part now, or null. `closesAt` is the end of this part (§2.4). */
  open: { opensAt: Date; closesAt: Date } | null;
  /** The next opening after now, up to 366 days ahead, or null. */
  next: { opensAt: Date; closesAt: Date } | null;
  timezone: string;
  suppressPatching: boolean;
}
/** Null: no policy gives the device a window, or its "once" window is over. A device that is not visible is absent. */
export function readDeviceWindows(deviceIds: readonly string[], now: Date): Promise<Map<string, DeviceWindow | null>>;
```

### The preview (wave 3a) and the create (wave 3b)

```ts
// packages/shared/src/types/policyWindowDeployment.ts
export interface PolicyWindowCounts {
  devices: number;
  withWindow: number;                     // a window opens within 35 days, the open ones included
  openNow: number;                        // a part of withWindow
  withoutWindow: { none: number; opensTooLate: number };
  suppressPatching: number;               // devices whose window suppresses patching (D3)
  nextOpening: { at: string; timezone: string } | null;
  lastDeviceOpening: { at: string; timezone: string } | null;
}
```

- `POST /software/deployments/window-preview`: the target fields of a create, answer
  `{ asOf, organizations: [{ orgId, counts }] }`. Until wave 5 it names one organization.
- `POST /devices/query` with `include: [{ name: 'policyWindow', args }]` lists the devices behind a count. `args`
  are the organization and the target fields of the preview. Filter field `policyWindow.state`: `open`, `later`,
  `none`, `too_late`.
- `POST /software/deployments` with `scheduleType: 'policy_window'` answers as today plus `windows:
  PolicyWindowCounts`. `maintenanceWindowId` or `scheduledAt` with it is a 400. Not ready: 409 `{ code:
  'SERVERS_UPDATING', error: 'The servers are being updated. Try again in a few minutes.' }`.
- Results read, per device: `waiting`, `windowOpensAt`, `windowClosesAt`, `waitUntil`, `windowReason` (`none`,
  `opens_too_late`, `earlier_install_may_run` or null), `missedWindow`, `cancelRequested`. `GET .../results` takes
  `waiting=true`. Counts get `waiting`, a part of `pending`.

### Corrections to the spec, found while planning

These are in the spec too, as of the commit of this plan.

| # | The spec said | Today | This plan |
|---|---|---|---|
| K1 | A failed push locks the row first | The answer to a heartbeat can give a command back **in the transaction that claimed it**, and that one holds the command already | Such a release touches the command only (1b-2). Nobody else saw it as handed over |
| K2 | A push fails, the command goes back | It also goes back when the relay to an API process that ended is withdrawn | The note "sent once" is written for that too (1b-4) |
| K3 | `markCommandsSent` has no caller | Two test files call it | They change with it (1b-4) |
| K4 | A second, paged read returns the devices behind a count | The shared device list reads only `POST /devices/query`; its projections can compute their answer first (`resolveArgs`) | A projection (3a) |
| K5 | The preview needs what the target step needs | The preview for several organizations asks for `devices:execute` and MFA | The same two |
| K6 | The server takes `window_passed` in the wave of the agent | A server that does not know the answer would end the row as failed | The server learns it in 1b-5, one release before any server asks an agent for it |
| K7 | Wave 1b is one pull request | Seventeen paths | Seven waves, each reviewable by itself |
| K8 | A rule for `policy_window` reads the schedule type | A device can answer after it moved, and its deployment stays in the old organization | The row says it itself: `window_wait_until` is never emptied |
| K9 | The reaper takes the row first | It closes all types of commands in one transaction, and those updates wait | Installs get their own domain (1b-1) |
| K10 | Nothing on a person who loses the permission while devices wait | Each command is checked again for the person who queued it when it is handed over | The same holds for a wait of 35 days. The device ends as cancelled with that reason (2b, 4b) |

## Releases and compatibility

**Release N** holds 1a to 1b-4, 1c and 2a, and A1 of the other plan before them: storage that nothing fills, the
lock order and the deadline check. These touch every install, so they run for one release before anything depends on
them. **Release N+1** holds 1b-5 to 5, the whole feature. **Release N+2 or later** holds 6. A wave can slip to a
later release. Four rules never bend: **2b is never in a release without A1**, **1b-2 and 1b-3 ship in the same
release**, **4a and 4b ship in the same release**, so that the page can show what the wizard makes, and **6 is never
in the same release as 1b-5**.

| Case | What happens |
|---|---|
| Any server of N beside N−1 | Both read the same tables; the columns are empty. The two take row and command in different orders for the length of the update. When they meet, Postgres ends one transaction and nothing is half done: a claim keeps the command queued, the reaper finds the row in its next run, a person's action answers with an error and can be repeated. For an answer of the agent see wave 1b-2, task 1 |
| A server of N+1 beside N or older | `policy_window` is refused with 409 until every process has named the feature for 120 seconds, and still does at the moment of the create. So no waiting row exists while an old reaper runs |
| Old scheduler, new deployment | It leaves an unknown schedule type alone. It writes no note for `policy_window`, so there is none or it gets old, and the create is refused |
| Old page, server N+1 | It offers the old windows and sends `maintenance`, which stays accepted. It shows a `policy_window` deployment that someone else made as pending, with its raw schedule word |
| New page, server N or older | The preview is a 404 and the create a 400. The step says "This server cannot use maintenance windows of policies yet." and keeps the entries |
| Agent without wave 6, server N+2 | It ignores `startWithinSeconds`. The promise of §2.4 holds as written |
| Agent with wave 6, server N+1 or older | No field arrives, so it never answers `window_passed` |
| Agent with wave 6, answer reaches a server of N+1 while N+2 rolls out | The row goes back to waiting: 1b-5 is in N+1 |
| Rollback from N+1 | Cancel the waiting deployments first. Else an old reaper ends their devices as failed. Nothing starts outside a window. The columns stay; no migration is undone |
| One process started without Redis | It runs the reaper by a timer and nothing lists it. The upgrade notes of N+1 say to restart such a process before the update is finished |

## Waves

| Wave | Release | Content | Needs | Size |
|---|---|---|---|---|
| 1a | N | Columns, index, status, counts, the test fixture | — | M |
| 1b-1 | N | Row before command, part 1: the paths that never wait (claim, reaper), and the shared lock function | 1a | S |
| 1b-2 | N | Row before command, part 2: the paths that wait (answers, failed push, a person's action) | 1b-1 | M |
| 1b-3 | N | Row before command, part 3: the paths of a device (move, delete, decommission, new agent) | 1b-2 | M |
| 1b-4 | N | The deadline as a time, checked where the command is handed over; "sent once"; the kind of an end | 1b-2 | M |
| 1c | N | The fan-out for a part of the devices | 1b-4 | S |
| 2a | N | The windows of many devices in one read | — | M |
| 1b-5 | N+1 | Back to waiting; which answer counts | 1b-3, 1b-4 | M |
| 1b-6 | N+1 | Every wait ends: clocks, sweep, last limit | 1b-5 | M |
| 1b-7 | N+1 | Cancel and retry | 1b-5 | M |
| 2b | N+1 | The scheduler's step and the start | 1b-6, 1b-7, 1c, 2a, **A1 of the other plan merged** | M |
| 3a | N+1 | The preview and the device projection | 2a | M |
| 3b | N+1 | The create, the reads, the API docs | 2b, 3a | M |
| 3c | N+1 | The assistant | 3b | S |
| 4a | N+1 | Web: the wizard | 3b | M |
| 4b | N+1 | Web: list, deployment page, cancel, product docs | 3b | M |
| 5 | N+1 | Several organizations, API and web | 3b, 4a | M |
| 6 | N+2 | The agent looks at the time before its first change | 1b-5 released, 2b | S |

Sizes: S up to about 300 changed lines with tests, M up to about 800. The API waves are 1a to 3c, the web waves 4a
and 4b. Wave 5 has one part of each, as two commits. A1 is not a wave of this plan: it is wave A1 of
`docs/superpowers/plans/vuln-patch/2026-12-27-approve-and-deny-side-by-side.md`.

```text
Release N     A1 (other plan, alone and first) ─────────► needed by 2b
              1a ─► 1b-1 ─► 1b-2 ─┬─► 1b-3
                                  └─► 1b-4 ─► 1c
              2a (any time)
── tag N ─────────────────────────────────────────────────────────
Release N+1   1b-5 ─┬─► 1b-6 ─┬─► 2b ─┐
                    └─► 1b-7 ─┘       ├─► 3b ─┬─► 3c
              3a ─────────────────────┘       ├─► 4a ─► 5
                                              └─► 4b
── tag N+1 ───────────────────────────────────────────────────────
Release N+2   6
```

### What may run together, and why it does not meet in a file

| Together | Why |
|---|---|
| 2a, any of 1a to 1c | 2a creates `services/deviceWindows.ts` and touches `maintenanceWindowBatch.ts` and `maintenanceWindowProjection.ts` only |
| 1b-3, 1b-4 | Device services against `commandDispatch.ts`, `commandOfflinePolicy.ts`, `softwareDeployment.ts` and the reaper |
| 1c, any of 1b-5 to 1b-7 | The fan-out against what happens to a queued command |
| 1b-6, 1b-7 | The reaper against `softwareDeploymentLifecycle.ts` and the release in `commandDispatch.ts` |
| 3a, any of 1b-5 to 2b | A new preview service and a projection against the queue and the scheduler |
| 3c, 4a, 4b | Assistant files; the wizard; the list and the page |

| Must not run together | They meet in |
|---|---|
| A1 of the other plan, 1b-1, 1b-4, 1b-5, 1b-6 | `jobs/staleCommandReaper.ts`: A1 touches the options of the worker only |
| 1b-1, 1b-2, 1b-4, 1b-7 | `services/commandDispatch.ts` |
| 1b-2, 1b-5 | `services/commandCancelPropagation.ts` |
| 1b-3, 1b-5 | `services/deviceInstallBoundary/handlers/commands.ts` |
| 1b-1, 1b-4 | `services/commandReconcile.ts` |
| 1b-2, 1b-4 | `routes/devices/commands.ts` |
| 1b-1, 1b-5 | `services/commandClaimEligibility.ts` |
| 1b-2, 1b-5 | `routes/agentWs.ts`, `routes/agents/commands.ts` |
| A1 of the other plan, 2b | `jobs/softwareDeploymentScheduler.ts`, `services/serverFeatureNames.ts` |
| 2b, the wave of the other plan that names `software_list_answers` | `SERVER_FEATURES` in `services/serverFeatureNames.ts`: one line each, the second one rebases |
| 1b-4, 1c, 3b | `services/softwareDeployment.ts` |
| 1a, 3b | `services/softwareDeploymentQueries.ts` |
| 3a, 3b | `routes/software.ts` |
| 4a, 5 | `DeploymentWizard.tsx` |
| 4b, 5 | `apps/docs/src/content/docs/features/software-inventory.mdx`, `apps/api/src/data/docsIndex.json`: 5 rebases on 4b |

**Locale files.** Each web wave adds its keys to `policies.json` as one block under its own prefix, so a rebase is a
plain text merge: 4a `software.deploymentWizard.policyWindow.*`, 4b `software.deploymentProgress.policyWindow.*`,
`software.deploymentList.policyWindow.*` and `software.cancelDeployment.policyWindow.*`, 5
`software.fleetDeployment.policyWindow.*`.

### Registrations and reviews

| Wave | Migration | Export or tenancy registration | Security review |
|---|---|---|---|
| 1a | **yes**, two files | none, see below | no |
| 1b-1, 1b-2 | none | none | no: order only. A second reviewer reads the lock order |
| 1b-3 | none | none | **yes**: what leaves an organization with a device |
| 1b-4 | none | none | no: the deadline check moves into the update |
| 1c | none | none | no: today's callers pass nothing new |
| 1b-5, 1b-6 | none | none | no. A second reviewer reads the lock order |
| 1b-7 | none | none | **yes**: two actions of a person; the gates stay |
| 2a | none | none | no: a read under the caller's context |
| 2b | none | none | **yes**: a background job with system access that starts installs |
| 3a, 3b | none | none | **yes**: a new route, a new projection, a new input |
| 3c | none | none | **yes**: a new action of the assistant's tool |
| 4a, 4b | none | none | no |
| 5 | none | none | **yes**: one request over several organizations |
| 6 | none | none | no. It ships to devices: full agent suite with `-race` |

**Why 1a registers nothing.** `deployment_results` has no `org_id`. It is already in `orgMergeRegistry.ts`,
`tenantCascade.ts`, `deviceCascadeTables.ts` and `deviceInstallBoundary/classification.ts`, and it is not in
`CORE_TENANT_EXPORT_POLICY`, which classifies columns of org-cascade tables. None of the four lists columns. Its row
security stays as it is, by device. 1a runs the contract suites to prove it.

### How each wave proves that rows stay inside the organization and the caller's sites

| Wave | Proof |
|---|---|
| 1a | `softwareDeploymentPolicyWindowStatus.integration.test.ts` (`deploymentsListCounts.integration.test.ts` tests `/deployments`, another table) has waiting rows in two organizations and two sites: `waiting` counts only devices of the caller's organization, and a person limited to one site sees neither the deployment nor its counts when it holds a device of the other site, as today |
| 1b-1, 1b-2 | `lockInstallRowOfCommand` finds the row by the device of the command, never by the payload alone: `a command whose payload names a deployment of another device locks nothing` |
| 1b-3 | `a device that leaves its organization takes no waiting row with it`: after the move the old organization reads no row, the new one reads one cancelled row, and no command exists |
| 1b-4, 1c | No new read. 1c writes only rows of the deployment it was called for, and with `scopeToDeviceIds` only those devices |
| 1b-5 | `an answer from a device never touches the row of another device of the same deployment` |
| 1b-6 | The sweep changes only rows of `policy_window` deployments, found by their own id; the test holds rows of two organizations and checks both |
| 1b-7 | `softwareDeploymentSiteScope.integration.test.ts` runs cancel and retry of a `policy_window` deployment for a person of the other site and of the other organization: 404, nothing changed |
| 2a | `windows of two organizations in one batch do not mix`: same group and policy names, two organizations, one partner-wide policy |
| 2b | `a device that changed its organization between the read and the start gets no command`, with a real move in between; `the start queues only for devices of the deployment's organization` |
| 3a | `deviceListPolicyWindowProjection.integration.test.ts` and `softwareDeploymentWindowPreview.integration.test.ts`: a person limited to site A targets site A and B; counts and list hold only A for groups, filter and all, and the answer is 403 for named devices of B, exactly as the create answers. An organization that the caller cannot open gives the create's own refusal |
| 3b | The same fixture through the create: the rows made are the devices the preview counted |
| 3c | `aiToolsSoftwareDeployWritesScope.integration.test.ts` with the new action and the new schedule type |
| 4a, 4b | The page sends the same organization and target fields to the preview, the list and the create: one test compares the three bodies |
| 5 | `softwareDeploymentRequest.integration.test.ts`: counts per organization hold only organizations and sites of the caller; an excluded organization is named as it is today |
| 6 | The field is added to the frame of the one claimed command |

## Test commands

```bash
cd apps/api && npx vitest run src/services/softwareDeployment src/jobs/staleCommandReaper    # paths are substrings, not globs
cd apps/api && npx vitest run contract                                                       # every contract test
cd apps/api && npx vitest run src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts    # wave 1a
pnpm test-stack up                                                                           # real Postgres and Redis
cd apps/api && npx vitest run -c vitest.integration.config.ts src/__tests__/integration/softwareInstallLockOrder
pnpm db:migrate && pnpm db:check-drift                                                       # wave 1a
pnpm test-stack down
cd apps/web && npx vitest run src/components/software src/lib/__tests__ src/locales src/lib/i18n
cd agent && go test -race ./...                                                              # wave 6
pnpm pre-pr                                                                                  # directly, last, before every PR
```

- Never `pnpm --filter <pkg> test -- --run <path>`: it runs the whole suite. Check the file count that Vitest prints
  (`docs/agents/testing.md`).
- CI: API unit tests in **Test API**, web in **Test Web**, agent in **Test Agent**, integration suites only in
  **Integration Tests**. All block the PR.
- The name of an integration file decides its suite in `.github/scripts/integration-suites.txt`: `software*` goes to
  `software` and `device*` to `device`. A file of a suite imports directly only sources of its suite or sources that
  no suite owns. For any other one, the wave adds a `suite <name> sources <file>` line; expect that in 1b-1 to 1b-3
  and 3a. `integration-suites.test.mjs` says which.

### How a lock test is written

A race that happens to pass proves nothing. Every test of wave 1b uses two real connections and one of two shapes,
both without a guessed sleep:

- **Order.** Connection A locks the **row** and holds it. The path runs on connection B. `waitForLockWaiter` returns
  when B waits. Then A asks for the **command** with `FOR UPDATE NOWAIT` and must get it: the path holds no command
  while it waits for the row. This is red on code that takes the command first. A path with "skip" does not wait: it
  returns, and the test checks that the command is unchanged.
- **Both arrivals.** Two paths on the same row, once with the first one held at its first lock and once with the
  second. Both finish, neither raises `40P01`, and the end state is one of the two serial results.

The helper `expectRowLockedBeforeCommand({ resultId, commandIds }, path)` for the first shape is in the fixture file
of 1a. `commandIds` holds every command that the path touches.

---

## 1a — Storage and status

**Files.** Create `apps/api/migrations/2027-03-02-140000-deployment-results-window.sql` and
`2027-03-02-140100-deployment-results-window-next-check-idx.sql`; both names must sort after the newest file on
`main`, so check again. Create the integration test `softwareDeploymentPolicyWindowStatus.integration.test.ts` and
the fixture `policyWindowDeployment.fixtures.ts`. Change `db/schema/software.ts`,
`services/softwareDeploymentScheduleTypes.ts`, `services/softwareDeploymentQueries.ts`,
`services/fleetDeploymentRequests.ts`.

1. **Migration.** File one: six `ADD COLUMN IF NOT EXISTS`, nothing else, no rewrite of the table. File two: `--
   @no-transaction` as in `2027-02-28-220000-alerts-open-critical-device-idx.sql`, with the same handling of an
   invalid index left by a run that was stopped. No row is written, so no system scope. Red: the
   integration file of this wave on a database without the columns. `pnpm db:check-drift` compares the files with the
   migration ledger only, so it is not red after a schema change without a file.
2. **The schedule word.** `POLICY_WINDOW_SCHEDULE_TYPE = 'policy_window'` and `isPolicyWindowScheduleType`. Red,
   `softwareDeploymentScheduleTypes.test.ts`: `policy_window is not a maintenance schedule type`, so that the old
   window step never takes it.
3. **Status.** Both functions take the schedule type and whether the deployment has started. Red,
   `softwareDeploymentQueries.test.ts`, one test per line of the table in §2.10, among them `a policy window
   deployment with a failed and a waiting device is in progress`; `with no rows it is cancelled`; `the other
   schedules keep every result` over the full mix. Red, `softwareDeploymentPolicyWindowStatus.integration.test.ts`:
   `JS and SQL agree for every mix of waiting, sent, failed, cancelled and completed rows, started and not started`,
   in the same way as `softwareDeploymentListFilters.integration.test.ts`.
4. **Counts and summary.** Red: `waiting is a part of pending`; `the summary counts a started policy window
   deployment as active and a finished one as completed or failed, also when no device ever started`. A request over
   several organizations takes the same rule: `a request is in progress while one of its deployments waits`. One
   call gives all its deployments one schedule type, and a test holds that. Until wave 5 a repeated request id is
   matched on package, type and sender only, so a second call can add another schedule type; wave 5 refuses that.
   When one of the deployments is `policy_window`, that rule counts for the request.
5. **The fixture.** `policyWindowDeployment.fixtures.ts`: a `policy_window` deployment with rows in every state
   (waiting; queued; handed over; sent once and queued again; ended), devices in two organizations and two sites,
   policies with windows, and `expectRowLockedBeforeCommand`.

**May not touch.** The scheduler, the reaper, any route, `services/serverFeatures.ts`.

**Run.** The migration, contract and queries commands, the new integration file, `softwareDeploymentListFilters`,
`deploymentsListCounts`. **Done when** drift is clean, the migration runs twice without an error, and no contract
list changed. **Release note:** none.

## 1b-1 — Row before command: the paths that never wait

First, because a transaction that never waits cannot be part of a deadlock with a path that is not changed yet. The
claim never waits for a result row. The reaper gets a transaction of its own for installs, in which it waits for
nothing.

**Files.** Create `services/softwareInstallRowLock.ts` with a unit test, and
`softwareInstallLockOrder.integration.test.ts`. Change `services/commandClaimEligibility.ts` (`partitionClaimable`,
the part that cancels), `services/commandDispatch.ts` (its three calls), `services/commandReconcile.ts` (its one
call), `jobs/staleCommandReaper.ts` (`REAPER_DOMAINS`, `reapStaleDeviceCommands`,
`reapStaleSoftwareDeploymentResults`).

1. **The shared function.** Red, integration: `locks the row of the install and not its deployment`; `a command of
   another type locks nothing`; `a command whose payload names a deployment of another device locks nothing`; `a
   closed command still finds its row`; `many commands lock their rows in the order of the row ids`.
2. **Claim.** The claim holds the command and may not wait for the row. When it is about to cancel an install, it
   asks for the row with skip. Busy: the command is **held** with the reason `install_row_busy`, stays `pending`,
   and is judged again at the next claim. Red: `a refused install whose row is busy stays queued`, for the push and
   for the heartbeat; `the same install is cancelled at the next claim`; `other commands of the same heartbeat are
   delivered`; `a busy install of a parked device stays queued` (that call does not read the held list).
3. **Reaper, commands.** Today one transaction closes the commands of all types, and its updates wait. Installs move
   into a domain of their own in `REAPER_DOMAINS`, `softwareInstallCommands`; `reapStaleDeviceCommands` leaves the
   type out, and both share the code that closes a command. For each install: row with skip, then the command with
   skip, then today's update with its guard. Busy: next run. Red: `a timed-out install whose row is busy is left for
   the next run`; `a busy command is left too`; `installs and other commands are closed in two transactions`; `each
   command is closed by one domain only`.
4. **Reaper, rows.** The update of one row gets the row with skip first. Red: `a busy row does not hold up the run`.

**May not touch.** Answers, releases, `cancelDeviceCommands`, device paths; any text or status.

**Proven with a real database:** the claim and the reaper, each against a held row and against a held command; claim
and reaper on the same install in both arrivals; the reaper with installs and scripts that ran out of time beside
the cancel of all commands of a tenant.

**Run.** The new file, `commandPushClaimEligibility`, `commandClaimCancelAudit`, `commandClaimHoldFault`,
`offboardingEntryDeadlock`, `src/jobs/staleCommandReaper`, `src/services/commandClaimEligibility`,
`src/services/commandDispatch`, contract. **Done when** neither path can wait for a result row, and the existing
tests pass unchanged. **Release note:** none.

## 1b-2 — Row before command: the paths that wait

**Files.** Change `routes/agentWs.ts` (`agentWs.commandResult.finalize`), `routes/agents/commands.ts` (the result
route), `services/commandResultProcessingFailure.ts`, `services/commandDispatch.ts` (the two releases), their
callers that need the new argument, `services/commandCancelPropagation.ts` (`cancelDeviceCommands`),
`routes/devices/commands.ts` (mark as failed).

1. **The two answers.** Both lock the row as the first statement of the transaction that closes the command. Red,
   through both transports: `an answer waits for the row and holds no command` (the order shape). A lost lock race
   must not lose the answer while servers of two versions run: first confirm how each transport treats an error of
   this transaction (**inferred**: the command is parked as `result_processing_failed` or stays open, and the agent
   sends the answer again). Then wrap the transaction in `retryOnTransientLockError` for `software_install` only:
   all types share it, and only the install's own steps are shown here to be safe to run twice. Red: `an answer that
   loses a deadlock is stored`, with the method of `deadlockRetry.integration.test.ts`.
2. **An answer that cannot be processed.** Row, then command.
3. **Release.** Both functions get a required argument `context: 'same_transaction' | 'later'`. `later` (the push:
   `dispatchDeviceCommand.ts:515`, `commandQueue.ts:483` and `:2066`, and the other callers) locks the row first.
   `same_transaction` (the answer to a heartbeat and to a poll: `prepareClaimedCommandsForDelivery` and
   `recordClaimedDeliveries`) touches the command only. On the push path the release sits in
   `refreshClaimedPayloadForPush`, which `refreshPayloadForDelivery` wraps and `commandQueue.ts` calls directly.
   Being required, the argument makes the compiler find every caller. Red: `a failed push waits for the row and
   holds no command`; and, green from the start as a guard, `a heartbeat that gives a command back never asks for
   the row`; `a cancel that waits for the claimed command finds it queued after the heartbeat commits`.
4. **`cancelDeviceCommands`.** Three steps: read the matching installs without a lock; lock their rows in one
   statement by row id; then lock and cancel the commands with today's condition. An install that was queued between
   step one and three gets its row with skip; if that is busy, its command stays as it is and the function does not
   return it. Red: `one cancelled install waits for its row and holds no command`; `cancelling all commands of a
   tenant and an agent's answer finish in both arrivals`; `an install queued meanwhile never makes the function wait
   for a row while it holds a command`. A guard, green from the start: `other types take no row lock`.
5. **Mark as failed.** Row, command, then the propagation. Red: `mark as failed waits for the row and holds no
   command`.

**May not touch.** Device paths, `softwareDeploymentLifecycle.ts`, any outcome.

**Proven with a real database:** each of the seven paths in the order shape, and these pairs in both arrivals:
answer and answer over the other transport; answer and reaper; answer and mark as failed; answer and tenant cancel;
failed push and claim; failed push and answer.

**Run.** `softwareInstallLockOrder`, `commandLateResultAcceptance`, `lateCommandResultRecovery`,
`agentCommandRelayWithdraw`, `offboardingEntryDeadlock`, the unit suites of the changed files, contract. **Done
when** the order test covers all seven paths and every other suite passes unchanged. **Release note:** none.

## 1b-3 — Row before command: the paths of a device

**Files.** Create `services/softwareDeploymentDeviceExit.ts` with tests, and
`softwareDeploymentDeviceExit.integration.test.ts`. Change `services/deviceOrgMove/moveDeviceOrgInTransaction.ts`,
`services/deviceDeletion.ts`, `services/deviceDecommission.ts`, `services/deviceInstallBoundary/handlers/commands.ts`.

```ts
/** Locks every pending row of the device by id, then ends the waiting ones. Call after the device lock, before any command. */
export function endWaitingRowsOfDevice(tx, input: { deviceId: string; reason: 'moved_org' | 'decommissioned' }): Promise<number>;
/** The same locks without an end. */
export function lockPendingRowsOfDevice(tx, deviceId: string): Promise<InstallRow[]>;
```

1. **Move.** After the device lock and before the organization changes, `endWaitingRowsOfDevice`; the commands
   follow as today. Red: `a waiting device that moves is cancelled with the reason of the spec`; `a queued install
   is cancelled as today`; `a completed row is not touched`; the order shape. Also read again which child tables the
   move touches before this point: a result row may not be locked by them in another order.
2. **Decommission.** `SELECT … FOR UPDATE` on the device becomes the first statement, before
   `assertNoUnresolvedIsolation`. Then rows, then commands. Red: `a waiting device that is decommissioned is
   cancelled`; `two decommissions of one device finish`; the order shape.
3. **Deletion.** `lockPendingRowsOfDevice` runs after the device lock. Red: the order shape; `deleting the last
   device leaves the deployment cancelled`.
4. **New install of the agent.** Rows before commands. Every outcome stays as today; what becomes of `policy_window`
   rows needs the return of 1b-5 and comes there. Red: the order shape; `a new install and an answer of the old
   agent finish in both arrivals`.
5. **What ends a device without these functions.** Three other places set a device to decommissioned
   (`jobs/offlineDetector.ts`, `services/quickSupportEnd.ts`, `routes/agents/mtls.ts`). They stay as they are; the
   scheduler ends such a row (2b). A test in 2b covers one of them.

**May not touch.** The order in which these paths treat other tables; `commandDispatch.ts`; the reaper.

**Proven with a real database:** each of the four paths in the order shape; each against an answer, a cancel of the
deployment and a claim in both arrivals; a heartbeat update of the same device is not held up longer than by the
device lock of today.

**Run.** The new file, `commandDispatchOrgMove`, `installIncarnationCommands`, `installBoundary`,
`offboardingEntryDeadlock`, the decommission and deletion suites, contract. **Done when** the four paths hold the
order and no other table's outcome changed. **Release note:** none.

## 1b-4 — The deadline as a time

**Files.** Create `softwareInstallDeadline.integration.test.ts`. Change `services/commandOfflinePolicy.ts`,
`services/dispatchDeviceCommand.ts`, `services/softwareDeployment.ts`, `services/commandDispatch.ts`,
`services/commandReconcile.ts` (`takeRedelivery`, the kind), `services/commandDelivery.ts`, `services/commandQueue.ts`
(`markCommandsSent` goes, with its cases in `commandQueue.test.ts` and `commandQueueTransitions.test.ts`),
`jobs/staleCommandReaper.ts` and `routes/devices/commands.ts` (the kind).

1. **A time goes through unchanged.** Red: `a deliverBy is stored to the millisecond`, also when the fan-out takes
   long (the test's clock moves 10 minutes between two devices); `a deliverBy in the past queues a command that no
   claim takes`; `every other caller gets the deadline of today`. A type test holds that a policy has a length or a
   time, never both.
2. **The handover asks the database.** The update that marks a command as handed over gets `deliver_by IS NULL OR
   deliver_by > clock_timestamp()`, in the push, in the heartbeat and in `takeRedelivery`. Red: `a deadline that
   passes between the read and the update hands over nothing`, for each of the three, with the transaction held open
   past the deadline.
3. **Never sent twice.** Green from the start, it stays as a guard, `commandReconcilePolicy.contract.test.ts`:
   `software_install is never sent again by the reconcile step`.
4. **Sent once.** `later` releases after a try to send write `result.sentOnce`; a withdrawn relay does too; a
   release because the preparation failed does not. A release merges into `result`. Red: `a failed push notes that
   it was sent once`; `a withdrawn relay notes it`; `a failed preparation notes nothing`; `a second release keeps
   the first note and the deferral`; `an answer replaces the notes`.
5. **The kind of the end.** `propagateTimedOutDeviceCommand` gets a required `endKind`. "Mark as failed" and the
   reconcile step pass `no_answer`. Nothing uses it yet. Red: one test per kind, each with a changed message text to
   prove that the text plays no part.

**May not touch.** `commandClaimEligibility.ts`, the answers, device paths, the delivery length of any type.

**Proven with a real database:** tasks 1, 2 and 4; a claim that starts before the deadline and ends after it.

**Run.** The new file, `commandReconcileResend`, `commandPushClaimEligibility`, `agentCommandRelayWithdraw`,
`src/services/commandOfflinePolicy`, `src/services/dispatchDeviceCommand`, `src/services/oemUpdates`,
`src/jobs/patchJobExecutor`, contract. **Done when** no handover compares with a JS time and no caller's deadline
changed. **Release note:** none.

## 1b-5 — Back to waiting, and which answer counts

**Files.** Create `services/softwareDeploymentWaiting.ts` with tests, and
`softwareDeploymentWaiting.integration.test.ts`. Change `services/softwareDeploymentResult.ts`,
`services/commandCancelPropagation.ts` (its update of the row, `cancelDeviceCommands`),
`services/commandClaimEligibility.ts` (the cancel at the claim), `jobs/staleCommandReaper.ts`
(`propagateTimedOutDeviceCommand`), `routes/agentWs.ts`, `routes/agents/commands.ts` (pass on `errorCode`),
`routes/agents/schemas.ts` and `agent/internal/wire/errorcodes.go` (the code `window_passed`, in both lists; no
agent code uses it), `services/deviceInstallBoundary/handlers/commands.ts`.

```ts
/** The row is locked and names this command and attempt. Waiting again, or cancelled when a cancel was asked for. */
export function returnRowToWaiting(tx, input: { row: LockedInstallRow; commandId: string; now: Date }): Promise<'waiting' | 'cancelled' | 'ended' | 'not_current'>;
```

1. **The return.** Next check now, attempt plus one, `dispatched_at` stays, `window_wait_until` stays. After
   `window_wait_until` it ends the row with the first text of §4. Red: `a never handed over install waits again with
   the next attempt number`; `after the 35 days it ends`; `with a cancel request it is cancelled`; `a refused one
   ends with its reason`; `a deferred one waits again`; `no answer until the timeout fails and does not wait`.
2. **The guard.** Every write from a command to its row has `device_command_id`, `retry_count` and "not waiting" for
   `policy_window`. Red: `a timeout, a refusal and a cancel of command 1 leave a row alone that waits or has command
   2`, three commands times two states. For the other schedules the condition stays as it is.
3. **Which answer counts.** §2.5 for `policy_window`. Red, one test per line: a success of the current or an earlier
   attempt on a pending, waiting, failed and cancelled row; a second success; a failure of an earlier attempt; a
   failure of a row that has ended. Then `a success of attempt 1 while attempt 2 waits, is queued or is handed over
   completes the row once`, and in the queued case command 2 is closed. With `sentOnce` it is closed as a server
   timeout, else as cancelled.
4. **`window_passed`.** Status failed with `errorCode: 'window_passed'`, current attempt: `returnRowToWaiting`. The
   command itself is closed with the answer. For another schedule it is an ordinary failure. Red: both transports.
5. **The return in the reaper** runs in `withDbTransaction` inside the `catch` that is there, so that an error
   undoes one command only. Red: `a return that fails does not undo the other commands of the run`.
6. **A cancel of one command.** `cancelDeviceCommands` and the claim's own cancel close an install with `sentOnce`
   as a server timeout and not as cancelled (§2.5); the row reads as cancelled. A move, a decommission and a
   deletion close it as today: the device leaves the deployment. Red: `a late success after such a cancel completes
   the row`; `without the note the command is cancelled as today`.
7. **No settling of automation actions** for `policy_window` in the answer, the reaper and the propagation. Red: `a
   policy window row calls no settling`; `the others still do`.
8. **A new install of the agent** for `policy_window` (§2.8): a waiting row stays; one whose command was queued and
   never sent goes back to waiting; one whose command was handed over or sent once is failed with the text of the
   spec. Red: one test per outcome; `a scheduled deployment ends as today`.

**May not touch.** The sweep of rows (1b-6), cancel and retry (1b-7), the scheduler.

**Proven with a real database:** tasks 1 to 3; return and answer, return and cancel, success of attempt 1 and claim of
command 2, each in both arrivals.

**Run.** The new file, `commandLateResultAcceptance`, `src/services/softwareDeploymentResult`,
`src/routes/agents/schemas`, `cd agent && go test ./internal/wire/...`, contract. **Done when** no write of a
command can reach a row of another attempt. **Release note:** none.

## 1b-6 — Every wait ends

**Files.** Create `jobs/policyWindowRowSweep.ts` with tests, and `softwareDeploymentSweep.integration.test.ts`. Change
`jobs/staleCommandReaper.ts` (`reapStaleSoftwareDeploymentResults` and one new domain in `REAPER_DOMAINS`).

1. **The rows' timeout.** Waiting rows are left out in the SQL. The clock is the handover, else the row's
   `dispatched_at`, else the deployment's. Red: `a deployment that started 3 weeks ago does not end its waiting
   devices`; `a device that started now is not measured by the first start of the deployment`; `the other schedules
   use the clock of today`.
2. **The sweep.** One test per line of the second table of §2.9: `the command was never handed over` (waits again);
   `refused or cancelled` (ends); `an answer that could not be processed` (one timeout long it waits, then the text
   of the spec); `an answer without a row update` (the row takes it); `the command is missing` (fails after the
   timeout). Each row in its own savepoint, row and command with skip, by id. Red too: `a row whose end fails does
   not stop the others`.
3. **The last limit.** One day after `window_wait_until`: a queued command is closed first, then the row fails as
   "outcome unknown". One counter and one log line without a device name. Red: one test per state.
4. **A cancel that came too late.** No answer until the timeout with `cancel_requested_at`: the text of §2.6. The
   fixture sets the column; 1b-7 writes it.

**May not touch.** `commandDispatch.ts`, the lifecycle service, other domains of the reaper.

**Proven with a real database:** tasks 1 to 4; the sweep beside an answer, a cancel and a start in both arrivals.

**Run.** The new file, `src/jobs/staleCommandReaper`, `src/jobs/policyWindowRowSweep`, contract. **Done when** the
fixture's rows in every state, with the clock moved 37 days, have all ended after two runs. **Release note:** none.

## 1b-7 — Cancel and retry

**Files.** Create `softwareDeploymentCancelRetry.integration.test.ts`. Change
`services/softwareDeploymentLifecycle.ts`, `services/commandDispatch.ts` (`releaseClaimedCommandDelivery` with
`later`), and the tests of both.

1. **Cancel.** For `policy_window` always lock the deployment, then the pending rows by id, then their commands,
   then decide by the table of §2.6. The answer gets `cancelledWaiting`, `cancelledQueued` and `alreadyHandedOver`.
   Red: one test per line; `a second cancel changes nothing`; `a policy window cancel calls no settling of
   automation actions` (it would use a second connection while the deployment is locked); `the other schedules
   cancel as today`.
2. **A failed push after a cancel.** The release reads `cancel_requested_at` under the row lock. Set: the row is
   cancelled, the command closed as a server timeout with `reason: 'cancelled_after_sending'`, in one transaction.
   Red: `after a failed push no claim finds the command again`; `a push that arrived all the same and succeeds later
   completes the row`.
3. **Retry.** For `policy_window`: lock the deployment, no check of `dispatched_at` on the deployment, failed rows
   in the caller's sites only. New values: §2.7. It queues nothing. Red: `a retry installs nothing itself`; `a
   device that waits or is on its way is skipped`; `possible before any device started`; `cancelled devices stay
   cancelled`.
4. **The earlier installer.** `earliestSafeStart(row, command)` (§2.7): now, when the last command was never handed
   over, was given back, or was answered; else the handover plus twice `SOFTWARE_INSTALL_SERVER_TIMEOUT_MS`. "Mark
   as failed" and the server's timeout are not answers. The function is here with its tests; 2b calls it. Red: one
   test per case.

**May not touch.** The gates of the routes, the reaper, `aiToolsSoftwareDeployments.ts`.

**Proven with a real database:** cancel during a push with each outcome of §2.6; cancel and retry, cancel and
answer, retry and answer, two retries, two cancels, each in both arrivals: the result is that of one after the
other. Pairs with the start are in 2b.

**Run.** The new file, `softwareDeploymentSiteScope`, `src/services/softwareDeploymentLifecycle`,
`src/routes/software`, contract. **Done when** a cancelled row can never lead to a handover. **Release note:** none.

## 1c — The fan-out for a part of the devices

**Files.** Change `services/softwareDeployment.ts` (`buildAndDispatchSoftwareInstalls` and the builder for package
managers that it shares its loop with), its unit tests; create
`softwareDeploymentPartialFanOut.integration.test.ts`.

1. **A deadline per device.** `deliverByForDevice` reaches the policy of 1b-4. Red: `each device gets its own
   deadline`; `without the field the deadline is the one of today`.
2. **An error of one device.** `onDeviceError: 'fail' | 'return_to_caller'`, `fail` when absent. With the second one
   each device has its own savepoint, and an error that is not a refusal is reported to the caller and not written.
   Red: `one device whose command cannot be queued does not stop the others`; `its savepoint leaves no command and
   no restore point`.
3. **Failures before the loop** are written only for `scopeToDeviceIds`, when that is given. Red: `a failure before
   the loop leaves the other devices of the deployment alone`.

**May not touch.** The scheduler, the callers of the function.

**Run.** The new file, every `softwareDeployment*` integration file, `src/services/softwareDeployment`,
`src/jobs/softwareDeploymentScheduler`, contract. **Done when** no caller of today passes a new field and none of
their tests changed. **Release note:** none.

## 2a — The windows of many devices in one read

**Files.** Create `services/deviceWindows.ts`, `services/deviceWindows.test.ts`,
`deviceWindows.integration.test.ts`. Change `services/maintenanceWindowBatch.ts` and
`services/maintenanceWindowProjection.ts` only to share what they have.

1. **Open now** comes from `isInMaintenanceWindow`. Red: `agrees with the one-device check`, over a table of once,
   daily, weekly and monthly windows, both clock changes, a zone east and one west of UTC, every 5 minutes across
   the change.
2. **The end of the open part.** The first moment from now at which `isInMaintenanceWindow` says no, up to the end
   of the occurrence. Red: `the example of the spec`: 05:31 UTC gives 06:00; 06:10 is closed with the next opening
   06:30; 06:31 gives 07:30. `a daily window of 24 and of 72 hours has an end`; `a window whose start hour is
   skipped opens at the jump`.
3. **The next opening** lies after now, up to 366 days ahead, and counts the second part of an hour that comes
   twice. The projection gives the first one only (`wallClockToInstant`), so this function adds the other. Red: `the
   next opening is always later than now`, over the same table; `a once window that is over is no window`; `the 31st
   in a short month`.
4. **Many devices.** Statements per 500 devices stay a fixed number, and a window is computed once per distinct set
   of settings. Red, integration: `1,000 devices take the statements of two batches`; `windows of two organizations
   in one batch do not mix`; `a partner-wide policy reaches the devices of both`; `a device that is not visible is
   absent`.

**May not touch.** `isInMaintenanceWindow` and every caller of `checkDeviceMaintenanceWindows` or
`projectNextConfigPolicyWindow`: their answers stay the same.

**Run.** The new files, `src/services/maintenanceWindow`, `maintenanceWindowBatch` integration tests if any, contract.
**Done when** the four tables are green. **Release note:** none.

## 2b — The scheduler's step and the start

**Files.** Create `jobs/policyWindowStarts.ts` (the step), `services/policyWindowStart.ts` (one start transaction),
tests, and `softwareDeploymentPolicyWindowStart.integration.test.ts`. Change `jobs/softwareDeploymentScheduler.ts`
(one call after the existing step, in its own `try`), `services/serverFeatureNames.ts` (only the
name `policy_window`), one case in `serverFeatures.test.ts`, and, if this is the first feature, the two tests of the
contract that expect the empty list.

1. **The step** (§2.2). At most 500 rows, at most four rounds. Times go back to the guard as text, in microseconds.
   Red: `reads the oldest first`; `a row that was retried in between keeps its new check time`; `the next check is
   the earliest of opening, 10 to 15 minutes and the end of the wait, and never in the past`; `less than 15 minutes
   left counts as over`; `a read error moves the batch 5 minutes and sends nothing`; `an error of the old step does
   not stop the new one, nor the other way round`.
   **No opening in reach.** `readDeviceWindows` answers `{ open: null, next: null }` for a device whose window opens
   more than 366 days ahead, or whose settings cannot be calculated. It has a policy, so it is "opens too late", not
   "none", and there is no date to store. The rule, the same in 3a: the opening counts as `window_wait_until` plus one
   day. The guarded update writes `window_opens_at = window_wait_until + interval '1 day'` in SQL and leaves
   `window_closes_at` empty. So "later than `window_wait_until`" (§2.1) stays the only test for "opens too late", and
   an empty `window_opens_at` still means "no window", which only the answer `null` gives. An opening without an end
   is a mark: it is never shown as a date and never used for the next check, which is then the earlier of 10 to 15
   minutes and the end of the wait. Red: `no opening in reach is stored as too late, not as none`; `the mark is never
   a next check`.
   **Between batches the step gives way.** Each distinct window costs about 1 ms of computing in one go, so a batch of
   500 rows can hold the process for about half a second. After each batch, and outside a transaction, the step awaits
   `setImmediate` before the next one. Red: `other work runs between two batches`.
2. **Ends.** `window_wait_until` passed: the text by the first line of §4 that fits. Decommissioned or in another
   organization: cancelled. Red: one test per text; `a device decommissioned by the offline detector is cancelled at
   its next check`.
3. **The start** (§2.3), eight steps in this order. The organization's status is read in step 2: while it is
   `merging`, all rows get a next check in 5 minutes. Step 4 reads the windows again; step 5 calls
   `earliestSafeStart`. Red: `two runs at the same time start each device once`; `a window that closed after the
   batch read gives no command and a new check`; `a start needs 15 minutes, in the window and until the end of the
   wait`; `the deadline is 5 minutes before the end of the open part`; `the retry after mark as failed waits twice
   the timeout`; `the page's reason is kept` for that row.
4. **Errors and refusals in the start.** Uses 1c: a device that comes back with an error gets a next check in 5
   minutes. Red: `a refusal ends the row with its reason`; `when the package changed, the started and the waiting
   devices end and an install on its way goes on`.
5. **Nothing waits for the start.** Before the code, list every write that the fan-out makes on a second connection
   (**inferred**: audit log and restore-point rows, whose foreign keys take a key-share lock). Red: `a start
   finishes with a pool of its own connection plus one`; `a heartbeat of the device is not held up by an open
   start`; `a merge of the organization beside a start: neither is aborted`.
6. **The person who started it.** The start queues each command for the person who made the deployment, as today.
   When that person is no longer active or lost the permission, the claim cancels the command, and the row ends as
   cancelled with a reason that the page can show. Red: `each later device ends as cancelled, and says why`; `no
   install runs`. A person with the permission deploys again; a retry does not take cancelled devices.
7. **The feature name.** `SERVER_FEATURES` in `services/serverFeatureNames.ts` gets `policy_window` in the last commit of
   this wave, and nothing else in that file changes. Red, `serverFeatures.test.ts`: `this build names policy_window`. If
   it is the first feature, the two tests of the contract that expect the empty list change in the same commit. If A1 is
   not merged, this wave stops before this step and does not build the check itself.
8. **Measure.** 10,000 waiting rows, and 2,000 windows that open at the same minute, on the test stack. The PR says
   the number of statements and rows per run. If a run takes longer than its minute, lower the rows per round, not
   the rules.

**May not touch.** `findDueCandidates`, `admitDueDeployment` and the old windows; routes; the reaper.

**Proven with a real database:** tasks 1 to 5; start against cancel, retry, move, delete, decommission, the reaper's
return and the sweep, each in both arrivals.

**Run.** The new file, every `softwareDeployment*` integration file, `softwareInstallLockOrder`, `orgMerge`,
`src/jobs/software`, `src/services/softwareDeployment`, contract. **Done when** a deployment written by the fixture
runs from waiting to finished over two windows with a device that is offline in the first. **Release note:** none.

## 3a — The preview and the device projection

**Files.** Create `packages/shared/src/types/policyWindowDeployment.ts`, `services/policyWindowPreview.ts`,
`services/deviceListQuery/projections/policyWindow.ts`, tests, `softwareDeploymentWindowPreview.integration.test.ts`,
`deviceListPolicyWindowProjection.integration.test.ts`. Change `routes/software.ts` (one route),
`services/deviceListQuery/projections/index.ts`, `packages/shared/src/types/deviceList.ts`, `openapi.ts`.

1. **The counts.** `previewPolicyWindows({ auth, permissions, orgId, target, now })` resolves the targets with
   `resolveSoftwareTargetDeviceIds`, the function of the create, and reads the windows with `readDeviceWindows`.
   Red: `with a window plus without a window is every device`; `open now is a part of with a window`; `an opening
   after 35 days is too late`; `counts the windows that suppress patching`; `no device has a window`; `writes
   nothing`.
   **No opening in reach.** The rule of 2b, task 1, with `asOf` plus 35 days as the end of the wait: for `{ open:
   null, next: null }` the opening counts as that end plus one day. So the device is in `opensTooLate` and has the
   state `too_late`, never `none`; only the answer `null` is `none`. The mark is no date: `nextOpening` and
   `lastDeviceOpening` leave it out. Red: `no opening in reach is too late, not none`.
2. **The route.** `requireScope`, `requireSoftwareExecute`, `requireMfa()`, the organization as the create resolves
   it. Static route before `/deployments/:id`. Red: permission, MFA, scope, and a wrong target field, as for the
   create.
3. **The projection.** `resolveArgs` calls the same function and hands the state per device to the SQL, as
   `admission` does with its rule. The list's own condition on organization and sites stays around it. Not allowed
   to read the target: the empty value. Red: `each state lists the devices the preview counted`; `a device outside
   the caller's sites is never listed`; `args of another organization give an empty value`; `at most the statements
   of the preview and the list`. The device list has 1.5 seconds for a request and 0.5 for a statement, and
   `resolveArgs` counts. So the windows are computed once per distinct set of window settings, not once per device.
   Red: `10,000 devices on 50 policies compute 50 windows`. Measure it on the test stack with 10,000 targeted
   devices, and put the number of statements in the PR. Over the limit, the list answers with its own timeout; the
   dialog then offers **Retry** and the start stays possible (4a). If 10,000 devices do not fit, stop and amend this
   plan; do not raise the limits of the list.
   **Measure before the list is built.** In 2a, 1,000 devices on 60 windows took 347 to 416 ms, so 10,000 would take
   about 3.5 to 4 seconds against the 1.5 seconds of the list. So the first step of this task is to measure
   `readDeviceWindows` with 10,000 devices. If it does not fit, the list reads the windows only for the rows it shows.
   That serves the values of a row, not the filter `policyWindow.state`, which needs the state of every targeted
   device: if the filter cannot be answered in time either, the wave stops and asks before it builds the list.

**May not touch.** The create, `resolveSoftwareTargetDeviceIds`, other projections.

**Run.** Both integration files, `src/services/deviceListQuery`, `src/routes/software`, `packages/shared` types,
contract. **Done when** counts and lists agree for a mixed fleet and a person with one site. **Release note:** none.

## 3b — The create and the reads

**Files.** Change `services/softwareDeploymentOps.ts` (`createDeploymentSchema`,
`createSoftwareDeploymentFromRequest`, `createManagerDeployments`), `services/softwareDeployment.ts`
(`createSoftwareDeployment`: the waiting values of the rows), `services/softwareDeploymentQueries.ts`
(`SOFTWARE_DEPLOYMENT_SCHEDULE_TYPES`, the results read), `routes/software.ts`, `openapi.ts`,
`apps/docs/src/content/docs/reference/api.mdx`, tests, `softwareDeploymentPolicyWindowCreate.integration.test.ts`.

1. **The create.** Red: `refuses a window id or a start time with policy_window`; `is for installs only`, as the
   scheduler starts installs only; `makes one waiting row per device with a first check now and the end in 35 days`;
   `queues no command`; `Windows and macOS give two deployments, both waiting`; `keeps the fingerprint of the
   package`. Automation and software policies cannot pass the type: a type test on their callers.
2. **The check.** `serverFeatureReady('policy_window')` before anything is written. Red: `409 SERVERS_UPDATING and
   no row`, once for each reason (`old_process`, `no_process`, `no_worker`, `unreadable`, `too_soon`); `an old
   maintenance create is not asked`. The reason goes to the log and not into the answer. The check itself has its
   tests in A1; one integration test on real Redis goes through the create: refused with one unnamed worker on
   `stale-command-reaper`, accepted when each worker and record names the feature and the note is old enough.
3. **The reads.** The fields of the contract; `waiting=true`. Red: `a waiting device is not queued offline`; `missed
   window is true after a return and false after a retry`; each `windowReason`.
4. **Cancel and retry through the routes.** Red: the new numbers are in the answer; the audit names waiting, queued
   and handed over counts.

**May not touch.** `POST /software/deploy` (immediate only), deployment requests (wave 5), old windows.

**Run.** The new file, `src/services/softwareDeployment`, `src/routes/software`, `src/openapi`, contract. **Done
when** a deployment made through the API runs through two windows on the test stack. **Release note:** "API:
software deployments accept `scheduleType: "policy_window"`. Each device installs in the maintenance window of its
Configuration Policy. `scheduleType: "maintenance"` with a window id stays accepted and is deprecated."

## 3c — The assistant

**Files.** Change `services/aiToolsSoftwareDeployments.ts`, `aiToolSchemasSoftware.ts`, `aiGuardrails.ts`,
`aiToolStandingVerbs.ts`, `aiToolMfaGate.ts`, `aiAgentSdkTools.ts`, `mcpCoverage.ts`, `aiToolRateLimits.ts`,
`aiToolOutput.ts`, `actionIntents/effectDigest.ts`, `actionIntents/intentTargetOrg.ts`,
`aiAgents/agentToolCatalog.ts`, `wisp/toolSubjects.ts` (find every list with `grep -rn
"manage_software_deployments"`), the web's `components/ai-risk/tierConfig.ts`, and the contract tests that name the
tool.

1. **`preview_windows`.** Permission of its route (`devices:execute`), tier of a read, standing verb `none`. Red:
   the contract tests fail until every list has it; `gives the numbers of the route`; `names at most 20 devices
   without a window and says how many more`.
2. **Create.** `policy_window` in the schema; the description offers it in place of `maintenance`, which is still
   accepted. Red, `aiToolSchemas.software.test.ts` and `aiToolsSoftware.handlers.test.ts`.
3. **The approval.** The words "in each device's maintenance window, for up to 35 days" and the counts with their
   time. The digest pins the package as today and leaves the windows out. Red: `a policy change after the approval
   does not end it`; `a package change does`.
4. **Not ready.** The tool returns the text of the 409.

**May not touch.** Other tools; the tier or permission of an existing action.

**Run.** `aiToolsSoftwareDeployWritesScope`, `src/services/aiTool`, `src/services/actionIntents`, contract. **Done
when** the registry contracts are green. **Release note:** "Wisp can plan a software deployment in each device's
maintenance window and shows first how many devices have one."

## 4a — Web: the wizard

**Files.** Create `components/software/deploymentWizard/PolicyWindowReview.tsx`, `usePolicyWindowPreview.ts`,
`PolicyWindowDevices.tsx` (a `DeviceListView`), tests. Change `DeploymentWizard.tsx`. Delete
`deploymentWizard/MaintenanceWindowPicker.tsx`, `useDeploymentWindows.ts` and
`DeploymentWizard.maintenance.test.tsx`; its cases that are not about old windows move. Locales.

1. **The choice.** Red: `offers the third choice always, with a link to Configuration Policies`; `reads no old
   windows`; `with several organizations the choice is off and says that it works for one organization` (wave 5
   removes this).
2. **The review.** The lines of §5.1. Red: `no device has a window comes first, as a warning`; `the line about
   latest only for package managers with latest`; `the line about suppressed patching only when there are some`
   (D3); `the time zone of the window, and the viewer's when it differs`; `a failed read offers Retry and does not
   block the start`; `says as of now`; `an answer for old targets is dropped`.
3. **The devices behind a number.** A dialog with `DeviceListView`, the projection of 3a, no actions, no row
   selection, its own hash prefix. The Devices page cannot read this filter, so the list has no "Open in Devices"
   link. Red: `each number opens its devices`; `no-new-device-tables.test.ts` stays green.
4. **Send.** Red: `sends policy_window without a window id or a start time`; `409 shows the server's text and keeps
   the entries`; `an older server's 404 or 400 shows that it cannot do this yet`.

**May not touch.** `DeploymentList.tsx`, `DeploymentProgress.tsx`, `fleetDeployment/`.

**Run.** The web command. **Done when** the wizard works by keyboard, in both themes and at phone width, checked in
a browser. **Release note:** "Software deployments can start in each device's own maintenance window. Before you
start, the wizard shows how many devices have a window and when the next one opens. The old list of maintenance
windows is gone from the wizard."

## 4b — Web: list, deployment page, cancel, docs

**Files.** Change `DeploymentList.tsx`, `DeploymentProgress.tsx`, `CancelDeploymentDialog.tsx`,
`cancelDeployment.ts`, `deploymentInFlight.ts`, `DeploymentSummaryCards.tsx`, their tests, locales,
`docs/agents/ui-coherence.md` (glossary row), `docs/testing/ui-coherence/patches-software/software.md`,
`apps/docs/src/content/docs/features/{software-inventory, deployments,maintenance-windows,ai,mcp-server}.mdx`,
`apps/api/src/data/docsIndex.json`. If the page grows past review, new parts go into
`components/software/deploymentProgress/`.

1. **List.** Red: both texts of §5.2; the type filter has the new type; `a type this page does not know shows its
   word`.
2. **Page.** The tile **To start** and the filter for waiting rows; the device states of §5.2, each with its reason.
   Red: one test per state; `the wait's end is shown for a device without a window, with a link to Configuration
   Policies`; `a device that ended because the person who started the deployment lost the permission says so`.
3. **Polling.** 5 seconds while an install is on its way, once a minute while devices only wait; the text says
   which. Red: with a test clock, both ways across the change.
4. **Cancel and retry.** The numbers of §5.2; **Cancelled too late** until the outcome is known; the retry dialog
   says for devices that never answered that the installer may run again. **Retry** is offered as soon as a device
   failed. No Cancel for a deployment without devices. Red: one test each.
5. **Docs.** The new choice, "handed over in the window", 35 days, no window, suppressed patching, `latest`, the old
   field as deprecated, the glossary row of §5.2.

**May not touch.** `DeploymentWizard.tsx`, `deploymentWizard/`, the hand-drawn result rows of the page beyond their
new states: they are results of a deployment, not a device list, and the guard knows them.

**Run.** The web command, `pnpm --filter @breeze/docs check` and `build`, `pnpm test:docs-automation`. **Done when**
each state was seen in a browser with rows of the fixture. **Release note:** "The deployment page shows which
devices still wait for their maintenance window, when it opens, and which have none."

## 5 — Several organizations

**Files.** API: `services/fleetDeploymentTargets.ts` (schema), `services/fleetDeploymentRequests.ts`,
`routes/softwareDeploymentRequests.ts`, `openapi.ts`. Web: `DeploymentWizard.tsx` (the choice), `fleetDeployment/
{FleetDeploymentReview,FleetDeploymentOutcome,FleetRequestView}.tsx`, `lib/api/softwareDeploymentRequests.ts`,
locales. Docs: `software-inventory.mdx`.

1. **API.** `policy_window` is accepted; `maintenance` stays refused with `FLEET_DEPLOYMENT_SCHEDULE_UNSUPPORTED`;
   the preview returns `PolicyWindowCounts` per organization. A repeated request id with another schedule type is
   refused, as one with another package, type or sender is today. `serverFeatureReady` is asked once, before the first
   organization. Red: each of these; `the second send of the same request makes no second deployment`; `an
   organization that is refused does not stop the others`; `the windows of all organizations are read in batches of
   500 devices, not one read per organization`.
2. **Web.** The choice is open for several organizations; one line of counts per organization; the outcome and the
   request page show waiting devices. Red: one test each; `a request with the old schedules is unchanged`.

**May not touch.** The rules on which organizations a request may name; the wave's single-organization review.

**Run.** `softwareDeploymentRequest`, `src/services/fleetDeployment`, the web command, contract. **Done when** one
request over three organizations with different windows ends as finished on the test stack. **Release note:** "A
deployment to several organizations can use the maintenance windows too. Each device follows its own."

## 6 — The agent looks at the time

**Files.** API: `services/commandDelivery.ts` (the `software_install` refresher). Agent:
`agent/internal/remote/tools/software_install.go`, `software_install_manager.go`,
`agent/internal/heartbeat/{heartbeat,handlers_software_install}.go` and the place that stamps `receivedAt`, tests.

1. **The server** adds `startWithinSeconds` to the frame of a `policy_window` install: the whole seconds from now to
   the end of the open part, which is `deliver_by` plus 5 minutes, or `window_wait_until` if that is earlier. The
   value is not stored. The refresher needs the command's deadline and the schedule type; both come from one read by
   command id. Red: `policy_window only`; `never negative`; `the stored payload does not change`; `the push and the
   heartbeat add it`.
2. **The agent** notes the monotonic time when the command arrives, before its own queue (`Command.receivedAt` in
   `agent/internal/heartbeat/heartbeat.go` does this for backup verification: stamp installs in the same two
   places). Red, Go: `after the time no script, restore point, package manager or installer runs`, one test for
   each; `a changed wall clock plays no part`; `without the field nothing changes`; `an install that has begun runs
   to its end`; `the answer has errorCode window_passed` on both transports.
3. **Together.** Red, integration: the answer brings the row back to waiting (written in 1b-5; here with the real
   frame).

**May not touch.** Time limits of the installer, the order of scripts and restore point, `errorcodes.go` (done in
1b-5).

**Run.** `cd agent && go test -race ./...`, `src/services/commandDelivery`, contract. **Done when** 1b-5 is in a
tagged release and all three platforms build. **Release note:** "Agent: an install that is meant for a maintenance
window no longer begins when the window closed while the agent was still busy or downloading. The device takes its
next window."

## Decisions made after the spec

None is open.

**Decided by the owner (2026-12-27).** When the person who started a deployment is no longer active or lost the
permission, each device that still waits is cancelled as its window opens, and the page says why (2b, task 6; 4b,
task 2).

The defaults that this plan chose, each easy to change in its wave:

| Default | Why |
|---|---|
| The lock order ships one release before the feature | It touches every install. If it needs a fix, nothing waits for it |
| The preview asks for `devices:execute` and MFA | The same as the preview for several organizations, and as the create that follows |
| The preview's device lists have no "Open in Devices" link | The Devices page does not read this projection |
