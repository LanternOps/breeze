---
tracking_issue: LanternOps/breeze#14640
spec: docs/superpowers/specs/vuln-patch/2026-12-19-software-inventory-remove-spec.md
issue: LanternOps/breeze#8959
---

# Remove Software From the Inventory, and Keep It Removed: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the
> global sections of this plan, and then your wave. Steps use checkbox (`- [ ]`) syntax.

**Goal:** A technician removes a discovered application from every device in scope that has it, from
the Software Inventory row, its bulk bar or its application drawer, sees per-device progress and
failure reasons, and can keep the title removed when it comes back; the automatic policy uninstall path
this relies on stops losing results, expiring early, retrying forever and sticking at `pending`.

**Architecture:** "Remove now" is a server-resolved removal run (`software_removal_runs` plus
`software_removal_run_targets`, shape 1) created from a preview the user confirms with the exact ids,
queuing one `software_uninstall` per device and installed version through `queueCommandForExecution`.
"Keep removing" is `autoRemove: true` on one blocklist rule; the compliance and remediation workers
arm per rule. The automatic path is fixed first, on its own, because keep removing runs on it.

**Tech stack:** Hono/TypeScript API, PostgreSQL + Drizzle under forced RLS, BullMQ workers, Zod in
`packages/shared`, Astro + React islands on the shared list (`ObjectList`, `DeviceListView`), Vitest
(unit, integration, jsdom), Playwright.

**Spec:** `docs/superpowers/specs/vuln-patch/2026-12-19-software-inventory-remove-spec.md` (approved;
rulings in §7, 2026-12-19). § numbers below refer to it.

**Written against:** `origin/main` at `8b9e591523` (2026-12-19). Re-check every `path:line` before
editing; lines drift. Web paths are relative to `apps/web/src/`, API paths to `apps/api/src/`.

**Evidence labels.** **verified**: the plan author re-read the code at that revision. **spec**: taken
from the spec's verified citations and not re-read. **not checked**: an assumption the wave confirms
before relying on it.

**Read before any wave:** `CLAUDE.md`, `docs/agents/tenancy-rls.md`, `apps/api/migrations/README.md`
(W1, W3a), `docs/agents/testing.md`, `docs/agents/ui-coherence.md` and `apps/web/DESIGN.md` (web
waves), the `breeze-testing` skill.

## Global Constraints

- **Rulings are fixed** (spec §7): per-rule `autoRemove` (OD-1 B); a new preview plus run endpoint,
  exact ids back, typed count at 10 (OD-2 B); the inventory writes the selected organization's Default
  Blocklist, a one-off removal may span organizations (OD-3 A); automatic uninstalls hold in
  `suppressAutomations` windows, a person's removal does not (OD-4 B); run and target tables (OD-5 A);
  people need `devices.execute` and MFA, the AI path is Tier 3 supervised with the device list pinned,
  no four-eyes (OD-6 A); 5 consecutive uninstall attempts then `gave_up`, for every armed policy (OD-7 A).
- **Caps:** removal targets per request `SOFTWARE_REMOVAL_MAX_DEVICES = 500` (the device command cap,
  `packages/shared/src/constants/deviceBulkActions.ts:87-93`, verified; owner question Q1); preview
  samples 10; keep or stop removing `KEEP_REMOVING_MAX_TITLES = 100` titles per request; stop
  `SOFTWARE_REMOVAL_STOP_MAX_RUNS = 100`; typed count at `TYPED_CONFIRM_THRESHOLD = 10`
  (`components/software/RemediateConfirmDialog.tsx:14`, verified); uninstall attempt limit 5.
- **One title per removal run.** One run per (organization, title). With all organizations selected, a
  removal writes one run per organization (required by `org_id NOT NULL`, §5); the response lists every
  run id.
- **Protected titles** (`isBreezeAgentProductName`, `routes/agents/agentSelfInventory.ts:31-39`,
  verified, plus Breeze Assist) are refused on every path: preview skip, one-device route, rule
  `autoRemove`, and the auto remediation path.
- **Request path** under `withDbAccessContext`; a caught query failure runs in `withDbTransaction`
  with the catch outside; never a savepoint helper inside `Promise.all`. Workers use
  `withSystemDbAccessContext`.
- **Command queueing:** person-initiated removals use `queueCommandForExecution` with
  `{ userId, preferHeartbeat: false }`; policy uninstalls pass an explicit `deliverBy` (W1).
- **No agent change, no agent version gate** (§4.5).
- **Web:** mutations through `runAction`; overlays are `ConfirmDialog` / `Dialog` / `Drawer`; transient
  state in the hash; dates and numbers through `lib/dateTimeFormat.ts` and `lib/i18n/format.ts`;
  every interactive element has a `data-testid`; new `en` keys in all 8 locales (`de-DE en es-419
  fr-CA fr-FR it-IT pt-BR tr-TR`, verified); new error codes in
  `packages/shared/src/constants/errorCodes.ts` and every locale's `errors.json`.
- **Copy:** "Organization", "Device", "Remove from devices", "Keep removing", "Stop removing", "Stop
  removal". Never "uninstall" as a button label for the run (the device tab keeps its own).
- **Guard baselines are shrink-only** in the PR that removes the hand-written part.
- **Public repository:** no customer names, hosts or IPs in code, tests, commits or PR bodies.
- After the last commit of every API wave, run the **whole** API unit suite
  (`cd apps/api && npx vitest run`): `orgMerge.test.ts` and other registry contracts red only there.

## Review Focus

1. **A partner-wide blocklist with `autoRemove`, a device in an organization with no Default
   Blocklist, and a second organization with its own armed list.** The flagged title is removed only on
   devices that list governs, fanned out by the device's organization; the other organization's list is
   untouched. (W4a Task 4, integration)
2. **The same uninstall reachable from two sources at once** (a removal run and the policy, or the
   device tab, for one device, name and version, with the first command still `pending` after 24 hours
   because the device is offline). Exactly one command is sent; the lookback covers the delivery window,
   not 24 hours (`IN_FLIGHT_LOOKBACK_MINUTES = 24 * 60`, `jobs/softwareRemediationWorker.ts:56`,
   verified). (W1 Task 5, W3a Task 4)
3. **A site-restricted user, an empty site allowlist, or a posted id the preview did not return.** The
   preview never counts devices outside the allowed sites; an empty allowlist previews zero; any posted
   id outside the sites is a whole-request 403; a posted id that is in scope but no longer has the title
   is dropped, never widened. (W3a Tasks 3 and 4)
4. **A rule edit between check and remediation** (the flag removed, the rule renamed, or a second rule
   with the same name and no flag). The auto job re-matches live rules and uninstalls only titles whose
   live matching rule is armed. (W4a Task 3)
5. **A result that never comes** (command expired offline, cancelled undelivered, or delivered over the
   WebSocket). The compliance row and the run target both leave `pending`/`queued` with a reason, and
   the next pass may retry. (W1 Tasks 2 and 4, W3b Task 2)

---

## Waves

Every wave is based on `main` and targets `main`; none is stacked. "Depends on" is a merge-order gate.
API waves come before web waves; no wave mixes `apps/api` and `apps/web` behaviour (a new error code's
`errors.json` entries ride with the API wave that adds it, as `translationCoverage.test.ts` requires).

| Wave | Scope | Area | Model | Depends on (merged) | Migration |
|---|---|---|---|---|---|
| W1 | Automatic uninstall path fixes: WebSocket results, delivery deadline, attempt limit and `gave_up`, stale `pending` settlement, cooldown stamped at dispatch, in-flight dedupe across sources | API | Opus | none | yes, slot A |
| W2 | Claim-time hold for automatic uninstalls in `suppressAutomations` windows (OD-4); `TypeHold` takes the row | API | Opus | none | no |
| W3a | Removal runs: tables, RLS, registrations; preview, remove, stop, list routes; refusals and skips; `software-remove` page action id; protected-title refusal on the one-device route | API + shared | Opus | none | yes, slot B |
| W3b | Removal outcomes: run targets from results (both transports), cancel and expiry, removed or still present from the next complete inventory, `softwareRemoval` projection, row summary route | API + shared | Opus | W1, W3a | no |
| W4a | Keep removing: `autoRemove` in the rule schema and its copies, arming needs `devices.execute`, per-rule arming in both workers, protected titles never auto-removed, keep and stop routes, `keepRemoving` on remove | API | Opus | W1, W3a | no |
| W5 | Web: the removal dialog (shared typed-count part), the drawer page action and Removal column, Stop in the drawer, delete `SoftwareInventoryView.tsx` | web | Sonnet (Opus review) | W3a, W3b | no |
| W4b | Web: "Keep removing it when found again" in the dialog; "Uninstall when found" toggle in `PolicyForm` | web | Sonnet (Opus review) | W4a, W5 | no |
| W6 | Web: Remove from devices, Keep removing, Stop removing on the titles row and bulk bar through #7947's registry; row status line and Stop removal | web | Sonnet (Opus review) | #7947 W2, W4a, W4b, W5 | no |
| W7 | AI and MCP: `manage_software_inventory` `remove` and `stop_removing`, guardrails, pinned per-action digest; tool description cleanup | API | Opus | W3a, W4a | no |

Branches: `feature/8959-software-inventory-remove/wave-<sub-issue#>`. PR body `Closes #<sub-issue#>`.

### Sequencing and gates

1. **W1, W2 and W3a start at once.** Their files are disjoint (file lists per wave).
2. **W3b and W4a start when W1 and W3a have merged**, in parallel with each other. They share no file
   except `routes/softwareInventoryRemoval.ts`: W3b adds routes at the end of the file, W4a adds the
   keep and stop routes in a separate block and the `keepRemoving` field to the remove schema; whichever
   merges second rebases (the shared region is the remove schema only, which W3b does not edit).
3. **W5 starts after W3b merges.** It does not depend on #7947: the drawer is already `DeviceListView`.
4. **W4b after W4a and W5. W6 after #7947 W2, W4a, W4b and W5.** If #7947 W2 has not merged when W4b
   lands, W6 waits; nothing in W1 to W5 or W7 waits on #7947.
5. **W7 after W3a and W4a.**
6. `pnpm test` runs neither RLS coverage nor integration. W1, W3a, W3b, W4a run `pnpm test-stack up`,
   the named integration files, then `pnpm test-stack down`. Integration files run one at a time on a
   fresh stack (parallel runs on a fresh stack deadlock).

### Should W1 be its own bug issue?

Yes. The four faults (§3.4: WebSocket results never update the compliance row; policy uninstalls
expire after about 30 minutes; failed uninstalls retry without end; rows stuck `pending` after expiry or
cancel) affect every armed software policy today, with or without this feature. Recommend one bug
issue, linked from #8959, that W1's PR closes along with its sub-issue, so the fix is release-noted as
a fix and is findable by people who never read #8959. The release note must say W1 changes behaviour
for existing armed policies (attempt limit, longer delivery window).

### Coordination with #7947

#7947 (spec `docs/superpowers/specs/web-ui/2026-12-19-multi-select-non-device-lists-spec.md`) ports
the titles table to `ObjectList` in its W2, owns that table's action registry, the policy-status filter
and bulk Approve, Block and Clear (Default lists only, disabled in all organizations until one is
chosen), and adds a "permitted, not required" key to allowlist rules in its W1.

- **This plan never edits** `components/software/SoftwareInventory.tsx` before #7947 W2, never adds a
  row menu to the hand-written table, and never edits `routes/softwareInventory.ts`,
  `services/softwareInventoryReads.ts` or `services/softwareInventoryPolicy.ts` (all #7947 W1
  territory). New routes live in `routes/softwareInventoryRemoval.ts`, mounted beside
  `softwareInventoryRoutes` in `index.ts` (`:1295`, verified); keep removing calls
  `denyInventorySoftware` (`services/softwareInventoryPolicy.ts:541`, verified) rather than editing it;
  the row summary is its own route rather than a field on the list response.
- **Rule key insertion points.** Both features add one key to a software rule. There is no rule
  validator in `packages/shared` (verified by grep). The rule shape lives in five places; in each, this
  plan inserts `autoRemove` on the line **directly after `vendor`**, and #7947 adds its key as the
  **last key of the object**, so at least three unchanged lines separate the two insertions and the PRs
  merge cleanly:
  1. `routes/softwarePolicies.ts:57-64`, `softwareRuleSchema` (the one schema create and update share;
     verified);
  2. `db/schema/softwarePolicies.ts:25-32`, `SoftwarePolicyRuleDefinition` (verified);
  3. `services/softwarePolicyService.ts:319-350`, `normalizeSoftwarePolicyRules`: the read after
     `const vendor = ...` and the assignment after `if (vendor) rule.vendor = vendor;` (verified);
  4. `services/aiToolSchemas.ts:2061-2068`, the `manage_software_policies` `software` item (verified);
  5. `apps/web/src/components/software/PolicyForm.tsx:9-19`, the form's `softwareRuleSchema` (verified;
     W4b).
- **W6 adds actions to #7947's registry**, by the names #7947 W2 exports (read them from `main` when
  W6 starts). If #7947 W2 is restructured, W6's brief is re-cut, not improvised.

## Migration slots

Newest committed migration at `8b9e591523`: `2027-02-23-100300-patch-version-holds.sql` (verified,
`localeCompare` order). Re-check the newest name on `origin/main` before enqueue and rename to sort
after it.

- **Slot A (W1):** `2027-02-24-100000-software-compliance-uninstall-attempts.sql`
- **Slot B (W3a):** `2027-02-24-110000-software-removal-runs.sql`

Rules: idempotent (`IF NOT EXISTS`, `DO $$` guards, `DROP POLICY IF EXISTS` before `CREATE POLICY`); no
inner `BEGIN;`/`COMMIT;`; neither writes rows, so neither needs `set_config('breeze.scope', ...)` (add
it anyway if a wave adds a backfill); `pnpm db:migrate && pnpm db:check-drift` against the test stack's
`DATABASE_URL`; `cd apps/api && npx vitest run src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts`.

## Contracts between waves

A wave's implementer sees only their own wave. These names are shared; a wave that changes one updates
it here in the same PR.

### C1. Shared (W3a, `packages/shared`)

- `packages/shared/src/constants/softwareRemoval.ts`: `SOFTWARE_REMOVAL_MAX_DEVICES = 500`,
  `SOFTWARE_REMOVAL_SAMPLE_SIZE = 10`, `KEEP_REMOVING_MAX_TITLES = 100`,
  `SOFTWARE_REMOVAL_STOP_MAX_RUNS = 100`;
  `SOFTWARE_REMOVAL_SKIP_REASONS = ['outside_sites', 'protected', 'managed', 'approved',
  'installed_by_policy', 'ambiguous', 'already_queued', 'decommissioned'] as const`;
  `SOFTWARE_REMOVAL_TARGET_STATUSES = ['skipped', 'queued', 'running', 'uninstalled', 'removed',
  'still_present', 'failed', 'expired', 'cancelled'] as const`;
  `SOFTWARE_REMOVAL_RUN_STATUSES = ['running', 'completed', 'stopped'] as const`.
- `packages/shared/src/validators/softwareRemoval.ts`: `softwareRemovalPreviewSchema`
  (`{ orgId?: uuid, name: 1..500, vendor?: 1..200 }`, strict), `softwareRemovalRunSchema` (preview
  fields plus `deviceIds: uuid[] 1..SOFTWARE_REMOVAL_MAX_DEVICES` unique; W4a adds
  `keepRemoving?: boolean`), `softwareRemovalStopSchema` (`{ runIds: uuid[] 1..100 }`),
  `keepRemovingSchema` (`{ orgId?: uuid, titles: [{ name, vendor? }] 1..KEEP_REMOVING_MAX_TITLES }`,
  W4a).
- `packages/shared/src/types/softwareRemoval.ts`:
  `SoftwareRemovalPreviewOrg = { orgId, orgName, deviceIds, versionsByDevice: Record<string, string[]>,
  totalDevices, capped, offlineCount, samples: {deviceId, hostname}[], skipped: Partial<Record<SkipReason,
  number>>, keepRemovingCoverage?: { governedByDefaultBlocklist: number, otherPolicies: {id, name,
  devices}[], autoUninstallAlreadyOn: boolean } }`; `SoftwareRemovalPreview = { orgs:
  SoftwareRemovalPreviewOrg[], totalDevices, capped }`; `SoftwareRemovalRunResult = { runs: { runId,
  orgId, queued, skipped }[] }`; `SoftwareRemovalSummary` (W3b, below).
- `deviceBulkActions.ts`: id `'software-remove'` in `DeviceBulkActionId`, in
  `DEVICE_PAGE_BULK_ACTION_IDS` (`:44`, verified), limits `command(SOFTWARE_REMOVAL_MAX_DEVICES)`.
- Error codes: `SOFTWARE_REMOVAL_PROTECTED_TITLE`, `SOFTWARE_REMOVAL_OUTSIDE_SITES`,
  `SOFTWARE_REMOVAL_NOTHING_TO_REMOVE`, `SOFTWARE_REMOVAL_RUN_NOT_FOUND` (W3a);
  `KEEP_REMOVING_WILDCARD`, `KEEP_REMOVING_APPROVED`, `AUTO_REMOVE_NOT_BLOCKLIST`,
  `ARM_REMOVE_EXECUTE_DENIED` (W4a).

### C2. Routes (`routes/softwareInventoryRemoval.ts`, mounted at `/software-inventory`)

| Route | Gate | Wave |
|---|---|---|
| `POST /remove/preview` | `devices.execute` (no MFA, read-only) | W3a |
| `POST /remove` | `devices.execute`, `requireMfa()` | W3a (W4a adds `keepRemoving`) |
| `POST /removals/stop` | `devices.execute`, `requireMfa()` | W3a |
| `GET /removals?orgId&name&vendor` | `devices.read` | W3a |
| `POST /removals/summary` `{ orgId?, titles[] 1..200 }` | `devices.read` | W3b |
| `POST /keep-removing`, `POST /stop-removing` | `devices.write`, `devices.execute`, `requireMfa()`, `canMutateOrgWideGovernance` | W4a |

Mount `softwareInventoryRemovalRoutes` before `softwareInventoryRoutes` so no catch-all there shadows
it (`index.ts:1295`, verified mount; shadowing not checked: add a mount-order test).

### C3. Commands

- Run command payload: `{ name, version, source: 'software_inventory', removalRunId }`; with
  `keepRemoving` (W4a) also `policyId` of the Default Blocklist.
- Policy command payload (worker, today, `jobs/softwareRemediationWorker.ts:623-639`, verified):
  `{ name, version, policyId, complianceStatusId, source: 'software_policy' }`; automatic jobs have no
  `created_by`, verified manual jobs carry the requester (`:632-636`, verified).
- W2's hold predicate: `type === 'software_uninstall' && payload.source === 'software_policy' &&
  createdBy == null`. A run command never matches it, with or without `policyId`.

### C4. Result handling (`routes/agents/helpers.ts`)

`handleSoftwareRemediationCommandResult(command, result)` (`:1136`, verified) is called from both
transports after W1. W3b adds a first branch: a payload with `removalRunId` settles the target, then,
if the payload also has `policyId`, falls through to the compliance update. W1 extracts no new
function; it only adds the WebSocket call (`routes/agentWs.ts:3095-3097`, beside the install
reconcile, verified).

### C5. Arming (W4a, `services/softwarePolicyService.ts`)

`evaluateRuleArming(policy, rule): { armed: boolean; reason?: SoftwarePolicyArmingReason }` beside
`evaluateSoftwarePolicyArming` (`:234-276`, spec): armed when the policy is active, not `audit`,
`enforceMode` is true, and (`remediationOptions.autoUninstall` or `rule.autoRemove`), and the rule's
name is not a protected title. `matchArmedUninstallRules(policy, violations)` returns the violations
whose **live** matching rule is armed (re-matched through `softwareRuleNameMatch`).

## CI map

| Job | Catches in this feature |
|---|---|
| Check Migrations | slots A and B: naming, replay on Postgres 16 and 18, drift |
| Test API | route tests; worker unit tests; `orgMerge.test.ts` (full suite only); `deviceBulkActions.parity.test.ts`; guardrail classification and `aiGuardrails.routeBinding.contract.test.ts`; `effectDigestCoverage.contract.test.ts`; `commandResultDispatch.contract.test.ts`; `parkedFanout.contract.test.ts` for any new `services/` file that reads `devices` |
| Integration Tests | `tenantCascade.integration.test.ts`, `orgMergeRegistry.integration.test.ts`, `tenant-export-policy.integration.test.ts`, `tenantExportErasureRoundtrip.integration.test.ts`, `orgLifecycleFoundations.integration.test.ts` (deferrable FK), `rls-coverage` (own config), and the new suites below. These never fail in Test API. |
| Test Shared | `softwareRemoval` validator caps; `deviceBulkActions` tests |
| Test Web | component tests; `no-silent-mutations.test.ts`; guard baselines; `localeParity.test.ts`; `translationCoverage.test.ts` |
| Playwright | `e2e-tests/tests/software_inventory_remove.spec.ts` (W5, W6) |

A PR opened against a sibling branch gets no CI: every wave targets `main`. If one is ever opened
otherwise, `gh workflow run CI --ref <branch>` before merge.

## Guard baselines per wave

| Wave | File | Baseline that shrinks |
|---|---|---|
| W5 | `components/software/SoftwareInventoryView.tsx` (deleted) | `lib/__tests__/baselines/no-locale-date-time.txt:51` (verified) |
| W6 | `components/software/SoftwareInventory.tsx` | none expected after #7947 W2; re-check every baseline for the file when W6 starts |

No other wave file is in a baseline (verified by grep of `lib/__tests__/baselines/`). New web files add
no hand-written table, overlay, tab strip or local formatter; the PR statement says "0" for each.

---

## W1: Automatic uninstall path fixes

**Goal:** every armed software policy's uninstall reaches an offline device within the standard
delivery window, reports its result whichever transport carries it, never sticks at `pending`, and
stops after 5 consecutive attempts with `gave_up`.

**Files:** create `apps/api/migrations/2027-02-24-100000-software-compliance-uninstall-attempts.sql`;
modify `db/schema/softwarePolicies.ts` (column), `jobs/softwareComplianceWorker.ts`,
`jobs/softwareRemediationWorker.ts`, `routes/agentWs.ts`, `routes/agents/helpers.ts`,
`services/commandCancelPropagation.ts`, `jobs/staleCommandReaper.ts`,
`services/softwarePolicyService.ts` (only `SOFTWARE_POLICY_AUDIT_ACTIONS`, add `remediationGaveUp:
'remediation_gave_up'`), `services/softwareInstallRemediationKnobs.ts` (add
`resolveUninstallRemediationMaxAttempts()`, default 5, same env pattern as the install knob at `:74`,
verified); create `__tests__/integration/softwareUninstallPathSettlement.integration.test.ts`.

### Task 1: Reproduce the cooldown race on real Postgres (red only)

- [ ] Red, `softwareUninstallPathSettlement.integration.test.ts`: `an auto job enqueued by the
  compliance pass queues its uninstall and does not defer on its own stamp` (run the compliance pass,
  then the remediation job, against real Postgres; assert one `software_uninstall` row and
  `remediation_status <> 'pending'` deferral audit absent). Record in the PR body whether it reproduced
  (spec §3.4 marks it inferred). If it does not reproduce, keep the test as a pin and note it.
- [ ] Commit `test(api): pin the uninstall cooldown stamp order (#8959 W1)`.

### Task 2: Results over the WebSocket

- [ ] Red, `routes/agentWs.softwareUninstall.test.ts`: `a software_uninstall result over the socket
  calls handleSoftwareRemediationCommandResult once with the finalized command`; `a replayed result is a
  no-op` (the handler's own guard).
- [ ] Red, integration (same file as Task 1): `a failed uninstall result over the socket sets the
  compliance row failed with the reason in remediation_errors`.
- [ ] Implement: call the handler in `routes/agentWs.ts` beside `reconcileSoftwareInstallResult`
  (`:3095-3097`, verified), inside the same transaction.
- [ ] Commit.

### Task 3: Delivery deadline and dispatch-time stamp

- [ ] Red, `jobs/softwareRemediationWorker.test.ts`: `queues each uninstall with deliverBy equal to
  deliverByFor(standard)`; `writes lastRemediationAttempt when a command is queued, not when the job is
  enqueued`; `an auto job does not read a stamp written by the pass that enqueued it`.
- [ ] Red, `jobs/softwareComplianceWorker.test.ts`: `enqueuing a remediation job sets remediation_status
  pending without touching last_remediation_attempt`.
- [ ] Implement: pass `deliverBy: deliverByFor(<standard policy>)` (`services/commandOfflinePolicy.ts:430`,
  verified) in the `queueCommand` options (`jobs/softwareRemediationWorker.ts:623-639`); move the stamp
  from `jobs/softwareComplianceWorker.ts:1293-1307` (spec) into the worker after a successful queue.
- [ ] Commit.

### Task 4: Settle `pending` on cancel and expiry

- [ ] Red, `services/commandCancelPropagation.softwareUninstall.test.ts`: `a cancelled policy uninstall
  sets its compliance row failed with "cancelled before delivery"`; `a run command without policyId is
  ignored here`.
- [ ] Red, `jobs/staleCommandReaper.softwareUninstall.test.ts`: `an expired policy uninstall sets the
  row failed with "expired before the device checked in"`; `an execution timeout sets failed with
  "timed out"`.
- [ ] Red, integration: `a cancelled undelivered policy uninstall leaves the row failed and the next
  pass re-queues it after the cooldown`.
- [ ] Implement a `type === 'software_uninstall'` branch in `propagateCancelledDeviceCommand`
  (`services/commandCancelPropagation.ts:210`, verified) and in `propagateTimedOutDeviceCommand`
  (`jobs/staleCommandReaper.ts:222`, verified), both calling one helper
  `settleSoftwareUninstallWithoutResult(executor, payload, reason)` placed in `routes/agents/helpers.ts`
  next to the result handler (append to `remediation_errors`, keep the last 25, as the handler does).
- [ ] Commit.

### Task 5: Attempt limit, `gave_up` and in-flight dedupe

- [ ] Red, `jobs/softwareComplianceWorker.test.ts`: `increments uninstall_remediation_attempts on each
  queue`; `at 5 sets remediation_status gave_up and stops queueing`; `resets to 0 when no armed
  unauthorized violation is left`; `writes remediation_gave_up once on the transition`; `a gave_up row
  is not re-queued by the cooldown`.
- [ ] Red, `jobs/softwareRemediationWorker.test.ts`: `dedupes against a pending device-tab uninstall of
  the same name and version`; `dedupes against a pending command created 30 hours ago` (the lookback
  covers the standard delivery window plus the 30-minute execution timeout, not 24 hours); `does not
  dedupe a different version`.
- [ ] Migration slot A: `ALTER TABLE software_compliance_status ADD COLUMN IF NOT EXISTS
  uninstall_remediation_attempts integer NOT NULL DEFAULT 0;`. Schema column beside
  `installRemediationAttempts` (`db/schema/softwarePolicies.ts`, verified). The table is in no org
  cascade, merge or export list (verified: 0 matches in all three), so no classification.
- [ ] Implement: counter and terminal in the compliance worker mirroring the install verb
  (`jobs/softwareComplianceWorker.ts:316-340`, `:472-493`, verified); the in-flight read drops the
  `policyId` filter (`jobs/softwareRemediationWorker.ts:243`, verified) and widens the lookback.
- [ ] `pnpm db:migrate && pnpm db:check-drift`; migration tests (Migration slots).
- [ ] Commit `fix(api): automatic software uninstalls settle, expire on the standard window and stop
  after 5 attempts (#8959 W1)`.

**Tests:**
```bash
cd apps/api && npx vitest run src/routes/agentWs.softwareUninstall.test.ts src/jobs/softwareRemediationWorker.test.ts src/jobs/softwareComplianceWorker.test.ts src/services/commandCancelPropagation.softwareUninstall.test.ts src/jobs/staleCommandReaper.softwareUninstall.test.ts
pnpm test-stack up
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/softwareUninstallPathSettlement.integration.test.ts src/__tests__/integration/softwareComplianceStatusRls.integration.test.ts
cd apps/api && npx vitest run   # whole unit suite
pnpm test-stack down
```

### Execution split and parallelism (W1)

- Task 1 first (it is the red for Task 3).
- PARALLEL GROUP A: Task 2 (`agentWs.ts`), Task 4 (`commandCancelPropagation.ts`,
  `staleCommandReaper.ts`, helper in `helpers.ts`). Task 2 touches no helper code, only the call.
- Then Task 3 and Task 5 in sequence (both edit both workers).
- **Opus:** all tasks (worker semantics, migration, concurrency). **Sonnet:** none.

**Not verified / needs a lab:** the race in Task 1 until it runs; a real offline laptop receiving a
policy uninstall after 2 days (lab VM: arm a blocklist, power the VM off for a day, power on, see the
uninstall run and the row settle).

## W2: Hold automatic uninstalls in suppression windows (OD-4)

**Goal:** an automatic policy uninstall stays `pending` while the device is in a maintenance window
with `suppressAutomations`; a person's removal, a verified manual remediation and the device-tab
uninstall are never held.

**Files:** modify `services/commandClaimEligibility.ts` (`TypeHold` type `:283`, call `:1018-1019`,
verified), `services/patchJobFinalizer.ts` (`installPatchesClaimHold` signature `:159`, verified);
create `services/softwareUninstallClaimHold.ts` (+ test); modify `services/commandResultHandlers.ts`
(one import line so the hold registers at boot, as `patchJobFinalizer` does through that module,
comment at `patchJobFinalizer.ts:164-166`, verified).

### Task 1: `TypeHold` takes the row

- [ ] Red, `services/commandClaimEligibility.test.ts`: `passes the row (id, type, deviceId, payload,
  createdBy) to the hold`; existing `install_patches` hold tests stay green.
- [ ] Implement `export type TypeHold = (row: { id: string; deviceId: string; type: string; payload:
  unknown; createdBy: string | null }) => Promise<boolean>`; update `installPatchesClaimHold` to read
  `row.deviceId`.
- [ ] Commit.

### Task 2: The uninstall hold

- [ ] Red, `softwareUninstallClaimHold.test.ts`: `holds an automatic policy uninstall in a
  suppressAutomations window`; `does not hold outside a window`; `does not hold when the window only
  suppresses patching`; `does not hold a command with createdBy` (verified manual); `does not hold
  source software_inventory, with or without policyId`; `does not hold source device_software_tab`.
- [ ] Implement `softwareUninstallClaimHold(row)` with the C3 predicate and
  `checkDeviceMaintenanceWindow(deviceId)` (as `patchJobFinalizer.ts:159-162`, verified);
  `registerTypeHold('software_uninstall', ...)` at module load.
- [ ] Commit `feat(api): automatic software uninstalls wait out suppression windows (#8959 W2)`.

**Tests:** `cd apps/api && npx vitest run src/services/commandClaimEligibility.test.ts src/services/softwareUninstallClaimHold.test.ts src/services/patchJobFinalizer`; whole unit suite.

### Execution split and parallelism (W2)

Tasks in order (Task 2 needs the new type). **Opus** (claim path). Small wave; no fan-out.

**Not verified / needs a lab:** a held row expiring at the end of its delivery window when the window
outlasts it (W1's settlement reports it as expired; check in the lab with a 7-day window).

## W3a: Removal runs (API)

**Goal:** C2's preview, remove, stop and list routes on two new shape-1 tables, refusing and skipping
by named reasons, never widening the set the user confirmed.

**Files:** create the slot B migration; `db/schema/softwareRemoval.ts` (export from
`db/schema/index.ts`); `routes/softwareInventoryRemoval.ts` (+ test);
`services/softwareRemoval/{scope,refusals,preview,run,stop}.ts` (+ tests);
`services/softwareProtectedTitles.ts` (+ test); C1 files in `packages/shared` (+ tests);
`__tests__/integration/softwareRemovalRuns.integration.test.ts`; modify `index.ts` (mount),
`routes/devices/softwareActions.ts` (protected-title refusal), `services/tenantCascade.ts`,
`services/orgMergeRegistry.ts`, `services/tenantExportPolicyRegistry.ts`,
`packages/shared/src/constants/deviceBulkActions.ts`, `apps/api/src/__tests__/deviceBulkActions.parity.test.ts`,
`packages/shared/src/constants/errorCodes.ts`, `apps/web/src/locales/*/errors.json`.

### Task 1: Tables, RLS, registrations

- [ ] Red, `softwareRemovalRuns.integration.test.ts` (as `breeze_app`): `a cross-org read returns no
  rows`; `a forged insert into another org's run fails with 42501`; `a target whose org_id differs from
  its run's fails with 23503`.
- [ ] Migration slot B: tables per spec §5 with these choices: `software_removal_runs` adds
  `UNIQUE (id, org_id)`; `software_removal_run_targets` PK `(run_id, target_device_uuid)`, composite FK
  `(run_id, org_id) REFERENCES software_removal_runs(id, org_id) ON DELETE CASCADE DEFERRABLE INITIALLY
  IMMEDIATE`; `org_id` FKs to `organizations(id) ON DELETE CASCADE`; `CHECK` on both `status` columns
  and `skip_reason` from C1; indexes `(org_id, lower(software_name), lower(coalesce(vendor,'')),
  created_at DESC)` on runs and `(target_device_uuid, status)` on targets. RLS enabled and forced, four
  policies each (`breeze_org_isolation_{select,insert,update,delete}` with `breeze_has_org_access(org_id)`,
  the fleet pattern, `migrations/2026-08-16-fleet-hygiene-findings.sql:109-130`, verified).
- [ ] Tenancy shape 1. `org_id NOT NULL` justification (partner-wide-first exception, for the PR body):
  operational records of commands sent to one organization's devices, like the fleet remediation runs,
  not configuration; a cross-organization removal is one run per organization so erasure and export
  carry only that customer's history.
- [ ] Register both: `CORE_ORG_CASCADE_DELETE_ORDER` next to the fleet entries (alphabetical;
  `software_removal_run_targets` sorts after `software_removal_runs`, but the child's FK is ON DELETE
  CASCADE, the fleet tables' exact situation at `tenantCascade.ts:741-742`, verified; confirm with the
  children-before-parents assertion); `orgMergeRegistry.ts` `repoint` for both (and the ordered list
  near `:1161`, verified); `CORE_TENANT_EXPORT_POLICY` with every column `included` except
  `result_summary` `excludedSensitive`, as the fleet precedent classifies its agent text
  (`tenantExportPolicyRegistry.ts:609`, verified). No `device_id` column, so no device cascade,
  detach or move list (the "not moved" disposition by construction).
- [ ] `pnpm db:migrate && pnpm db:check-drift`.
- [ ] Commit.

### Task 2: Shared contract and protected titles

- [ ] Red, `packages/shared/src/validators/softwareRemoval.test.ts`: `rejects 501 deviceIds`, `rejects
  duplicate deviceIds`, `rejects unknown keys`, `rejects 101 runIds`. Red,
  `deviceBulkActions.parity.test.ts`: `software-remove maxTargets equals SOFTWARE_REMOVAL_MAX_DEVICES`.
- [ ] Red, `services/softwareProtectedTitles.test.ts`: `Breeze Agent and Breeze Assist are protected,
  case-insensitively`; `"Breeze Agent Helper Tools" is not`.
- [ ] Red, `routes/devices/softwareActions.test.ts`: `the one-device uninstall of Breeze Agent is 400
  SOFTWARE_REMOVAL_PROTECTED_TITLE`.
- [ ] Implement C1, `isProtectedSoftwareTitle(name)` (wraps `isBreezeAgentProductName`, adds Breeze
  Assist's product names; read the Assist installer's display name first, not checked), the
  one-device refusal, error codes and `errors.json` in 8 locales.
- [ ] Commit.

### Task 3: Scope and preview

- [ ] Red, `services/softwareRemoval/preview.test.ts` and integration: `resolves devices with the title
  by name and vendor`; `excludes ephemeral, parked, decommissioned and non-agent rows`; `a
  site-restricted user sees only allowed sites`; `an empty allowlist previews zero devices`;
  `all organizations returns one entry per organization`; `caps deviceIds at 500 and sets capped with
  the true total`; `returns 10 samples`; `counts offline devices`; each skip reason with its count
  (`protected`, `managed` via `managedSoftwarePolicyGuard`, `approved` by the governing allowlist or the
  Default Allowlist, `installed_by_policy`, `ambiguous` for the same name from another vendor on that
  device, `already_queued` for a pending or sent uninstall of that name and version from any source,
  `outside_sites` counted only for users who have a ceiling); `keepRemovingCoverage only with one
  organization`; `a caller without devices.execute is 403`.
- [ ] Implement `scope.ts` (org condition plus site allowlist, the remediate route's helpers),
  `refusals.ts` (one function per reason, each a batched read for the candidate set, never per device),
  `preview.ts`, and the route. Coverage uses `getSoftwarePolicyCoverage` /
  `resolveSoftwarePolicyCoverage` (`services/softwarePolicyCoverage.ts:90`, verified). Classify the new
  service files in `parkedFanout.contract.test.ts` if it flags them.
- [ ] Commit.

### Task 4: Remove

- [ ] Red, route and integration: `queues one software_uninstall per device and installed version with
  the C3 payload`; `uses queueCommandForExecution with preferHeartbeat false`; `a posted id outside the
  caller's sites refuses the whole request with 403 and writes nothing`; `a posted id that no longer has
  the title is dropped and counted`; `the server never adds an id the client did not post`; `writes
  one run per organization and one target per posted device, skipped devices with their reason`;
  `requires MFA`; `writes software_inventory.remove and one device.software.uninstall.queue per command
  with the run id`; `queues in batches of 50, in sequence`; `a protected title is 400 before any
  write`.
- [ ] Implement `run.ts` and the route. Per-command audit as `routes/devices/softwareActions.ts:172-183`
  (spec). Run counters set at creation; `status = 'running'`, or `completed` when nothing queued.
- [ ] Commit.

### Task 5: Stop and list

- [ ] Red: `stop cancels only unclaimed commands of the named runs through cancelDeviceCommands and
  marks them stopped`; `a run of another organization is 404 RUN_NOT_FOUND`; `a claimed command keeps
  running`; `GET /removals returns the latest 10 runs with counters for the title`; `writes
  software_inventory.remove.stop`.
- [ ] Implement `stop.ts` with `cancelDeviceCommands` (`services/commandCancelPropagation.ts:119`,
  verified) scoped by `payload->>'removalRunId' = ANY(...)` and status pending; set
  `stopped_by_user_id`, `stopped_at`. Mount-order test for `/software-inventory/remove` against
  `softwareInventoryRoutes`.
- [ ] Commit `feat(api): remove a discovered application from devices as a recorded run (#8959 W3a)`.

**Tests:**
```bash
cd packages/shared && npx vitest run src/validators/softwareRemoval.test.ts src/constants/deviceBulkActions.test.ts
cd apps/api && npx vitest run src/routes/softwareInventoryRemoval.test.ts src/services/softwareRemoval src/services/softwareProtectedTitles.test.ts src/routes/devices/softwareActions.test.ts src/__tests__/deviceBulkActions.parity.test.ts
pnpm test-stack up
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/softwareRemovalRuns.integration.test.ts
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/tenantCascade.integration.test.ts
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/orgMergeRegistry.integration.test.ts
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/tenant-export-policy.integration.test.ts
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/tenantExportErasureRoundtrip.integration.test.ts
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/orgLifecycleFoundations.integration.test.ts
DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage
cd apps/api && npx vitest run   # whole unit suite (orgMerge.test.ts)
pnpm test-stack down
```
(`src/services/softwareRemoval` is a substring filter: check the reported file count covers all five
test files.)

### Execution split and parallelism (W3a)

- Task 1 and Task 2 in PARALLEL GROUP A (migration, schema, registries vs `packages/shared`,
  protected titles, one-device route).
- Then Task 3, then Task 4 and Task 5 in PARALLEL GROUP B (`run.ts` vs `stop.ts`; the route file is
  edited by the group's committer after both).
- **Opus:** Tasks 1, 3, 4, 5. **Sonnet:** Task 2's locale fan-out and validator tests (Opus writes
  `softwareProtectedTitles.ts` and the one-device refusal).

**Not verified / needs a lab:** Breeze Assist's installed display names on Windows and macOS; a real
preview over a 3,000-device organization (time it; the refusal reads are batched but not measured).

## W3b: Removal outcomes (API)

**Goal:** each target moves to its true state (running, uninstalled, removed, still present, failed with
the reason, expired, cancelled), the run closes when every target is terminal, and the drawer and the
row can read it.

**Files:** modify `routes/agents/helpers.ts` (C4 branch), `services/commandCancelPropagation.ts` and
`jobs/staleCommandReaper.ts` (run-command branch beside W1's), `services/softwareInventoryObservations.ts`
(after an accepted absence-eligible report, `:368` `ingestSoftwareInventoryReport`, verified), the
claim path for `running` (read `services/commandClaimEligibility.ts` for the post-claim hook first, not
checked); create `services/softwareRemoval/outcomes.ts` (+ test),
`services/deviceListQuery/projections/softwareRemoval.ts` (+ test), register it in
`projections/index.ts`; add `softwareRemoval` to the shared projection types (read
`packages/shared/src/types/deviceList.ts` for how `software` is declared, verified file exists); add
`POST /removals/summary` to `routes/softwareInventoryRemoval.ts`; create
`__tests__/integration/softwareRemovalOutcomes.integration.test.ts`.

### Task 1: Results settle targets

- [ ] Red, `services/softwareRemoval/outcomes.test.ts`: `a success sets the target uninstalled with the
  command id`; `a failure sets failed with the redacted reason and the failure hint key`; `the run's
  counters follow the targets`; `the run completes when the last target is terminal`; `a result for a
  stopped run still records the target`; `a payload with removalRunId and policyId also updates the
  compliance row`.
- [ ] Red, integration: `a result over the WebSocket settles the target` (W1 made both transports call
  the handler).
- [ ] Implement `settleRemovalTargetFromResult(...)` and the C4 branch. Redact with the device tab's
  outcome helper (`components/devices/softwareUninstallOutcome.ts` maps hints on the web; the API stores
  the agent's error text through `safeErrorMessage`-style truncation, 500 chars; read the one-device
  route's result storage first, not checked).
- [ ] Commit.

### Task 2: Cancel, expiry, running

- [ ] Red: `a cancelled run command sets cancelled`; `an expired run command sets expired`; `a claimed
  run command sets running`.
- [ ] Implement in the two propagation hooks (the `removalRunId` branch next to W1's `policyId` branch)
  and at claim.
- [ ] Commit.

### Task 3: Removed or still present

- [ ] Red, integration: `an absence-eligible report without the title moves uninstalled targets to
  removed`; `one that still lists the title moves them to still_present`; `a partial or truncated report
  changes nothing`; `targets of another device are untouched`.
- [ ] Implement one indexed `UPDATE ... WHERE target_device_uuid = $1 AND status = 'uninstalled'` per
  accepted complete report, inside the ingest transaction, comparing lowered name and vendor against
  the report. Inferred: a device that moved organization after the run is not seen under its new
  organization's context, so its targets stay `uninstalled`; record it under Not verified.
- [ ] Commit.

### Task 4: Projection and summary

- [ ] Red, `projections/softwareRemoval.test.ts`: `returns the latest target state of the title per
  device`; `filters on the state`; `reads under the request's RLS context`.
- [ ] Red, route: `POST /removals/summary returns, per title, active run counts by state, keep removing
  on (read from the rules JSON `autoRemove` key, so it is right once W4a writes it, with no W4a edit
  here), and failures in the last 24 hours`; `one grouped query for 200 titles`.
- [ ] Implement `SoftwareRemovalSummary = Record<titleKey, { activeRunIds: string[]; counts:
  Partial<Record<TargetStatus, number>>; keepRemoving: boolean; recentFailures: number }>` in C1's
  types file, the projection (model on `projections/software.ts`), the route.
- [ ] Commit `feat(api): removal progress and outcomes per device (#8959 W3b)`.

**Tests:** unit files above; `pnpm test-stack up`; integration
`softwareRemovalOutcomes.integration.test.ts` and `softwareRemovalRuns.integration.test.ts`; whole unit
suite; `pnpm test-stack down`.

### Execution split and parallelism (W3b)

- PARALLEL GROUP A: Task 1 (`helpers.ts`, `outcomes.ts`), Task 3 (`softwareInventoryObservations.ts`),
  Task 4 (projection, summary route). Task 2 after Task 1 (it reuses the settle functions).
- **Opus:** Tasks 1 to 3. **Sonnet:** Task 4's projection plumbing and shared types (Opus reviews the
  RLS read).

**Not verified / needs a lab:** an uninstall whose inventory never reports again (device offline after
success) stays "uninstalled, waiting for inventory"; the moved-device case above.

## W4a: Keep removing (API)

**Goal:** a blocklist rule with `autoRemove: true` removes that title, and only that title, from every
device the list governs; the inventory row arms it on the Default Blocklist; arming needs
`devices.execute`.

**Files:** modify the four API rule-shape places (Coordination §, items 1 to 4),
`services/softwarePolicyService.ts` (C5), `services/softwarePolicyAuthorization.ts`
(`assertMayArmRemoval`, `willBeArmedForRemoval`), `routes/softwarePolicies.ts` (call sites `:300`,
`:666`, verified), `services/aiToolsCompliance.ts` (`:418`, verified, the AI policy write),
`jobs/softwareComplianceWorker.ts`, `jobs/softwareRemediationWorker.ts`,
`routes/softwareInventoryRemoval.ts` (keep and stop routes; `keepRemoving` on remove),
`services/softwareRemoval/run.ts`, `packages/shared/src/validators/softwareRemoval.ts`; create
`services/softwareKeepRemoving.ts` (+ test),
`__tests__/integration/softwareKeepRemoving.integration.test.ts`; error codes and `errors.json` x 8.

### Task 1: The rule key

- [ ] Red, `routes/softwarePolicies.test.ts`: `autoRemove survives create and update` (it is stripped
  today, `routes/softwarePolicies.ts:91-95` comment, verified); `autoRemove on an allowlist or audit
  rule is 400 AUTO_REMOVE_NOT_BLOCKLIST`; `autoRemove on a protected title is 400`; `autoRemove on a
  name with * is accepted in the editor` (the wildcard refusal is the inventory shortcut only).
  `services/softwarePolicyService.test.ts`: `normalizeSoftwarePolicyRules keeps autoRemove true and
  drops anything else`.
- [ ] Implement in places 1 to 4, each line directly after `vendor`. Validation of mode lives in the route
  refine, not the rule object.
- [ ] Commit.

### Task 2: Arming needs `devices.execute`

- [ ] Red: `a write that turns autoRemove on for any rule without devices.execute is 403
  ARM_REMOVE_EXECUTE_DENIED`; `an unchanged autoRemove on an update needs no execute`; `the AI policy
  write refuses the same` (`aiToolsCompliance` test).
- [ ] Implement `willBeArmedForRemoval(stored, patch)` (true when the resulting rules add an
  `autoRemove` rule that the stored rules lacked) and `assertMayArmRemoval(c, stored, patch)` beside the
  install pair (`services/softwarePolicyAuthorization.ts:45-80`, verified).
- [ ] Commit.

### Task 3: Per-rule arming in both workers

- [ ] Red, compliance worker: `queues a device when only a flagged rule's title is present on a policy
  with autoUninstall off`; `does not queue for an unflagged denied title`; `enforceMode off stops
  flagged titles`; `a protected title never queues, even with autoUninstall on`.
- [ ] Red, remediation worker: `an auto job uninstalls only violations whose live matching rule is
  armed`; `re-matches live rules after the flag is removed`; `two rules with one name, one flagged:
  armed`; `a verified manual job keeps today's meaning except protected titles`.
- [ ] Implement C5 and use it at `jobs/softwareComplianceWorker.ts:918` and `:1233-1236` (spec) and
  `jobs/softwareRemediationWorker.ts:560-581` (spec).
- [ ] Commit.

### Task 4: Keep and stop routes

- [ ] Red, `services/softwareKeepRemoving.test.ts` and integration: `keep-removing creates the Default
  Blocklist when absent, adds the rule with autoRemove and the row's vendor, sets enforceMode true and
  bumps approvalGeneration`; `leaves autoUninstall untouched`; `reports autoUninstallAlreadyOn`;
  `refuses a wildcard name KEEP_REMOVING_WILDCARD`; `refuses a title on the Default Allowlist
  KEEP_REMOVING_APPROVED`; `refuses a site-restricted user` (`canMutateOrgWideGovernance`,
  `services/siteCeilingAccess.ts:67`, spec); `takes 1 to 100 titles in one transaction`;
  `stop-removing clears the flag, keeps the Deny, and cancels that title's undelivered policy uninstalls
  in the organization`; `both queue one compliance check for the policy`; `writes
  inventory_keep_removing_on/off and the audit log`; `all organizations without orgId is 400`.
- [ ] Red, integration (Review Focus 1): `a partner-wide blocklist with autoRemove fans out by the
  device's organization and leaves a second organization's armed list alone`.
- [ ] Implement `keepRemovingTitles(params)` and `stopRemovingTitles(params)`: inside one
  `withDbTransaction`, call `denyInventorySoftware` per title (it owns find-or-create, the lock, the
  placement check and the relink, `services/softwareInventoryPolicy.ts:541-663`, verified), then one
  read-modify-write of the policy's rules setting the flags. Do not edit `softwareInventoryPolicy.ts`.
- [ ] Commit.

### Task 5: `keepRemoving` on remove

- [ ] Red: `remove with keepRemoving sets the flag first and stamps policyId on each command`; `needs
  devices.write and organization-wide governance as well`; `is 400 with all organizations`.
- [ ] Red: `a person's removal of a title resets uninstall_remediation_attempts to 0 and gave_up to none
  on that device's compliance rows whose violations name the title` (spec §4.4: a person's retry resets
  the limit; needs W1's column, which is why it lands here and not in W3a).
- [ ] Implement in `run.ts` and the remove schema (C1).
- [ ] Commit `feat(api): keep removing a title through its blocklist rule (#8959 W4a)`.

**Tests:** the unit files above; `pnpm test-stack up`; integration
`softwareKeepRemoving.integration.test.ts`, `softwarePoliciesPartnerRls.integration.test.ts`,
`softwarePolicyRemediationPreview.integration.test.ts`; whole unit suite; `pnpm test-stack down`.

### Execution split and parallelism (W4a)

- Task 1 first (everything reads the key).
- PARALLEL GROUP A: Task 2 (authorization, policy routes, AI compliance), Task 3 (both workers).
- Then Task 4, then Task 5 (both edit the removal route file).
- **Opus:** all tasks (arming, permission gating, workers). **Sonnet:** locale fan-out only.

**Not verified / needs a lab:** a reinstall on a lab VM being removed on the next pass after grace; a
title the agent cannot remove silently reaching `gave_up` after 5 attempts (W1) and showing it.

## W5: Removal dialog and the drawer (web)

**Goal:** from the application drawer, select devices (or all matching), confirm in one dialog with the
server's counts and skips, see each device's removal state, and stop the run.

**Files:** create `components/software/removal/SoftwareRemovalDialog.tsx` (+ test),
`components/software/removal/useSoftwareRemovalPreview.ts` (+ test),
`components/shared/TypedCountConfirm.tsx` (+ test, the typed-count block moved out of
`RemediateConfirmDialog.tsx`), `components/software/removal/removalColumn.tsx` (+ test); modify
`components/software/RemediateConfirmDialog.tsx` (use the shared part),
`components/software/softwareDeviceList.tsx` (`SOFTWARE_APP_DEVICES_PAGE_ACTIONS`, `:29`, verified),
`components/software/ApplicationDevicesDrawer.tsx` (handler and Stop in the header), locales x 8;
delete `components/software/SoftwareInventoryView.tsx`, its test, its export in
`components/software/index.ts:6` (spec), and line 51 of `no-locale-date-time.txt`; create
`e2e-tests/tests/software_inventory_remove.spec.ts`. No edit to `DeviceListView.tsx` or
`ObjectList.tsx`: the page-action slot already exists.

### Task 1: Shared typed-count part

- [ ] Red, `TypedCountConfirm.test.tsx`: `asks for the count at 10`; `not at 9`; `enables confirm only on
  the exact count`. `RemediateConfirmDialog` tests stay green unchanged.
- [ ] Implement and switch `RemediateConfirmDialog` to it.
- [ ] Commit.

### Task 2: The dialog

- [ ] Red, `SoftwareRemovalDialog.test.tsx`: `shows title, vendor, one line per organization`; `shows
  count, ten samples, the offline note`; `lists skipped reasons with counts`; `above the cap shows total
  and cap`; `loading, error with retry, nothing to remove`; `posts exactly the preview's ids`; `confirm
  goes through runAction and toasts queued and waiting counts with a link to the drawer filtered to the
  run's devices`.
- [ ] Implement on `ConfirmDialog` with `TypedCountConfirm`; preview through
  `useSoftwareRemovalPreview` with `orgIdOverride` pinning the organization the user saw.
- [ ] Commit.

### Task 3: Drawer action, column, stop

- [ ] Red: `software-remove appears on row and bulk surfaces only with devices.execute`; `all matching
  resolves through /devices/query/targets with action software-remove`; `the Removal column shows each
  state with the hint and the raw reason in its title`; `filtering on failed then Remove retries those
  devices`; `Stop removal shows while a run has queued targets and calls /removals/stop`.
- [ ] Implement in `softwareDeviceList.tsx`, `removalColumn.tsx`, `ApplicationDevicesDrawer.tsx`.
- [ ] Commit.

### Task 4: Dead code, locales, Playwright

- [ ] Delete `SoftwareInventoryView.tsx` and its export; shrink the baseline line; red first:
  `no-locale-date-time` fails on the stale entry until removed.
- [ ] Locale keys in all 8 locales.
- [ ] Playwright (`data-testid` only): `remove from the drawer with 12 devices asks for the typed count`,
  `stop a run`, `filter the drawer to failed and retry`.
- [ ] Commit `feat(web): remove an application from the devices in its drawer (#8959 W5)`.

**Tests:** `cd apps/web && npx vitest run src/components/software/removal src/components/shared/TypedCountConfirm.test.tsx src/components/software/RemediateConfirmDialog src/components/software/ApplicationDevicesDrawer src/lib/__tests__/no-silent-mutations.test.ts src/lib/__tests__/no-locale-date-time`; locale parity tests; Playwright against a worktree stack (`worktree-stack` skill).

### Execution split and parallelism (W5)

- PARALLEL GROUP A: Task 1, Task 4's deletion and baseline.
- Then Task 2, then Task 3, then Task 4's locales and Playwright.
- **Sonnet:** all tasks, with an Opus reviewer on Task 3 (permission visibility, all-matching).

**Not verified / needs a browser:** the whole drawer flow on a seeded stack with offline devices; the
toast link opening the drawer filtered; S3 of `ui-coherence.md` §4 for the drawer.

## W4b: Keep removing in the dialog and the policy editor (web)

**Files:** modify `components/software/removal/SoftwareRemovalDialog.tsx` (checkbox),
`components/software/PolicyForm.tsx` (place 5, directly after `vendor`; toggle per blocklist rule),
locales x 8.

### Task 1: Dialog checkbox

- [ ] Red: `shown only with one organization and when the Default Blocklist governs at least one
  device`; `names the policy that governs the rest`; `says autoUninstall is already on when it is`;
  `hidden without devices.write`; `posts keepRemoving true`.
- [ ] Implement. Commit.

### Task 2: Policy editor toggle

- [ ] Red, `PolicyForm.test.tsx`: `an Uninstall when found toggle on each blocklist rule`; `absent on
  allowlist and audit rules`; `round-trips autoRemove on save`; `the 403 ARM_REMOVE_EXECUTE_DENIED
  message shows`.
- [ ] Implement. Commit `feat(web): keep removing from the removal dialog and the policy editor
  (#8959 W4b)`.

**Tests:** `cd apps/web && npx vitest run src/components/software/removal src/components/software/PolicyForm`; locale parity.

**Execution:** Task 1 and Task 2 in parallel (file-disjoint). **Sonnet**, Opus review.

**Not verified / needs a browser:** the editor saving the Default Blocklist and the flag surviving
(the API stripped undeclared keys before W4a).

## W6: Titles row and bulk bar (web)

**Goal:** from the Software Inventory titles list, start Remove from devices, Keep removing and Stop
removing on a row or on the ticked titles, and see a removal status line under the badge.

**Depends on #7947 W2.** Read its registry and preset names on `main` first; if they do not exist,
ABORT.

**Files:** create `components/software/removal/titleRemovalActions.ts` (+ test),
`components/software/removal/TitleRemovalStatus.tsx` (+ test); modify #7947's titles registry file
(one import and one spread of `titleRemovalActions`) and the titles preset (status line under the
badge, one summary request per page through `POST /removals/summary`); locales x 8; extend the
Playwright spec.

### Task 1: Actions

- [ ] Red: `Remove from devices on a row opens the removal dialog for that title`; `on the bulk bar it is
  enabled for one ticked title and disabled with "Remove one application at a time" above one`; `Keep
  removing and Stop removing act on up to 100 ticked titles`; `all three disabled with all
  organizations selected, "Choose an organization..."` (#7947's rule) except Remove, which spans
  organizations; `hidden without devices.execute`; `mutations through runAction`.
- [ ] Implement. Commit.

### Task 2: Status line

- [ ] Red: `shows "Removing: 12 queued, 3 running, 40 removed, 2 failed" from the summary`; `shows "Keep
  removing: on"`; `each count opens the drawer filtered to that state`; `Stop removal calls
  /removals/stop with the row's active run ids`.
- [ ] Implement. Commit `feat(web): remove and keep removing from the Software Inventory list (#8959
  W6)`.

**Tests:** `cd apps/web && npx vitest run src/components/software/removal src/lib/__tests__/no-silent-mutations.test.ts`; locale parity; Playwright `remove from a row`.

**Execution:** Tasks in order. **Sonnet**, Opus review of the gating.

**Not verified / needs a browser:** `ui-coherence.md` §4 S3 rerun on the titles list and the drawer;
update its "today" column in this PR.

## W7: AI and MCP

**Files:** `services/aiToolSchemasSoftware.ts` (actions `remove`, `stop_removing`),
`services/aiToolsSoftwareInventory.ts` (handlers call W3a and W4a services), `services/aiGuardrails.ts`
(`TIER3_ACTIONS` and `TIER3_SUPERVISED_ACTIONS` entries at `:684`, `:1091`; permission map `:2848-2856`,
verified: `remove` → `devices.execute`, plus `devices.write` when `keepRemoving`; `stop_removing` →
`devices.execute`), `services/actionIntents/pinnedEffectPolicy.ts` (add
`'manage_software_inventory:remove'` to `PINNED_EFFECT_DIGEST_REQUIRED_ACTIONS`, verified list),
`services/actionIntents/effectDigest.ts` (resolver keyed `manage_software_inventory:remove` in
`EFFECT_DIGEST_RESOLVERS`, `:196`, verified, pinning the organization, title, vendor, `keepRemoving` and
the frozen sorted device ids from the preview), `services/aiToolsCompliance.ts:223` (description drops
`maintenanceWindowOnly`, verified text), `services/aiToolSchemas.ts:2080`, `:2807` (the field stays
accepted for compatibility; description only), MCP coverage and golden prompt lists that enumerate
actions (`services/mcpCoverage.ts`, `services/llm/toolEval/goldenPrompts.ts`, verified to name the tool).

### Tasks

- [ ] Red: `remove is Tier 3 supervised, not four-eyes`; `the intent pins the device ids from the
  preview`; `release with a changed device set fails closed`; `release runs exactly the pinned ids`;
  `keepRemoving needs devices.write`; `stop_removing is Tier 3 supervised`;
  `an AI-origin removal carries aiOrigin on each command and the run audit`;
  `effectDigestCoverage.contract.test.ts` and `aiGuardrails.routeBinding.contract.test.ts` green with
  the new rows.
- [ ] Implement; commit `feat(api): AI removal of an application with the device list pinned (#8959
  W7)`.

**Tests:** `cd apps/api && npx vitest run src/services/aiGuardrails src/services/actionIntents/effectDigest src/services/aiToolsSoftwareInventory src/services/actionIntents/effectDigestCoverage.contract.test.ts`; whole unit suite.

**Execution:** one Opus session (authorization tier); Sonnet for the description and list updates.

**Not verified / needs a browser:** an approval in the web app showing the pinned device list, then the
run's targets matching it.

---

## Final acceptance walk (after W6, on a seeded worktree stack)

1. One organization, 12 devices with a test title, 2 offline. From the titles row: Remove from devices;
   the dialog shows 12, samples, "2 offline", asks for the typed count; confirm; toast with counts.
2. The status line counts move; the drawer's Removal column shows running, then "uninstalled, waiting
   for inventory", then removed after the next inventory; the 2 offline stay queued.
3. Stop removal: the 2 offline become cancelled; nothing else changes.
4. Keep removing on, from the dialog: the Default Blocklist rule shows "Uninstall when found" in the
   policy editor; reinstall on one lab VM; after grace and the next pass it is removed again.
5. A title the agent cannot remove silently: after 5 attempts the row shows "Gave up after 5 attempts"
   with the reason; a retry from the drawer resets it.
6. A maintenance window with suppressAutomations on a device: the automatic uninstall waits; a person's
   Remove from devices runs.
7. All organizations selected: Remove spans organizations, one line per organization; Keep removing is
   disabled with its reason.
8. A site-restricted user sees only their sites' devices and cannot see Keep removing.
9. The AI proposes a removal; the approval shows the device list; approve; the run's targets match.
10. Breeze Agent cannot be removed by any of the paths above.
11. Rerun `ui-coherence.md` §4 S3 and update its "today" column.

## Spec deviations

1. **Run and target tables use four policies each** (`breeze_org_isolation_{select,insert,update,delete}`),
   the fleet precedent, rather than "one policy" (§5). Same predicate.
2. **`result_summary` is `excludedSensitive`** in the export policy, as `fleet_remediation_run_targets`
   classifies its agent text (`tenantExportPolicyRegistry.ts:609`, verified), not `included` (§5).
3. **Composite FK `(run_id, org_id)`, `DEFERRABLE INITIALLY IMMEDIATE`**, chosen to pin a target's
   organization (§5 left it optional).
4. **Stop takes `{ runIds }`** (`POST /removals/stop`) rather than `/removals/:runId/stop`, so a row in
   the all-organizations view stops its one run per organization in one request.
5. **The row summary is `POST /removals/summary`**, not a field on the inventory list response, so this
   feature does not edit `services/softwareInventoryReads.ts`, which #7947 W1 rewrites.
6. **Keep and stop removing take `titles[]`** (1 to 100) for the bulk bar (§4.3 named one title).
7. **New skip reason `already_queued`**: a device with a pending or sent uninstall of that name and
   version from any source is skipped rather than sent twice.
8. **The row menu is not moved to `ActionMenu` here** (§4.2): #7947 W2 ports the table and owns the
   registry.
9. **Spec waves renumbered:** spec W3 (automatic path) is plan W1 and W2, first; spec W1 is W3a and W3b;
   spec W4 is W4a and W4b; spec W2 is W5 and W6; spec W5 is W7.

## Owner questions

**Rulings at plan approval (owner, 2026-12-20).** The plan is approved. The questions below are settled:

- Q1: A, taken as recommended. 500 devices per removal request across all organizations, the same cap as other device commands.
- Q2: A. Clear ends keep removing and cancels that title's automatic uninstalls that have not been delivered; the confirmation says so. Nothing is reinstalled.
- Q3: A. Remove acts on one title. Bulk Keep removing and Stop removing take up to 100 titles. Multi-title removal is a follow-up if asked for.
- Product rules confirmed for the waves: W3a refuses removal of the Breeze agent and Breeze Assist. W4a requires the execute permission to arm automatic uninstall on a software policy, as install arming already does.


**Q1. What is the cap on devices per removal request?**
- A. 500 per request, across all organizations in it (the device command cap and the remediate
  preview cap). Pro: one number everywhere; matches what people already see. Con: a 2,000-device title
  takes four filtered runs, or keep removing reaches the rest.
- B. 500 per organization in one request. Pro: a partner can clear a title from several customers at
  once. Con: one click can queue thousands of uninstalls.
- C. 200 per request. Pro: smaller blast radius per confirm. Con: differs from every other device bulk
  action.
- **Recommend A:** the same cap as every other device command, and keep removing exists for the rest.

**Q2. What does Clear do to a title that has keep removing on?**
- A. Clear ends keep removing (the rule goes, and the flag with it) and cancels that title's undelivered
  automatic uninstalls in the organization; its confirmation says so. Pro: Clear means "no decision"
  everywhere. Con: one click stops removal.
- B. Clear is refused while keep removing is on; the user must Stop removing first. Pro: stopping removal
  is always explicit. Con: two clicks and a refusal to explain.
- C. Clear ends keep removing but leaves queued uninstalls to run. Pro: simplest. Con: uninstalls run
  after the user cleared the title.
- **Recommend A:** it is what the spec already says, plus the cancel so nothing runs after the user
  undid the decision.

**Q3. Can one request remove several titles?**
- A. No: Remove from devices acts on one ticked title; the bulk bar disables it above one with a reason.
  Bulk Keep removing and Stop removing take up to 100 titles. Pro: one dialog, one preview, one cap.
  Con: removing five titles is five confirmations.
- B. Yes, up to 25 titles per request, one run per organization and title, the device cap counted over
  all commands. Pro: one confirmation. Con: a larger preview, and a new multi-title dialog.
- **Recommend A for this feature**, with B as a follow-up issue if people ask.

## Not verified by this plan

- The cooldown race (W1 Task 1) until reproduced.
- Breeze Assist's installed display names (W3a Task 2).
- Where a claim marks a command claimed, for the `running` target state (W3b Task 2).
- How the one-device route stores the agent's error text, for redaction parity (W3b Task 1).
- Mount-order shadowing between the two `/software-inventory` routers (W3a Task 5 adds a test).
- #7947 W2's registry and preset names (W6 reads them when it starts).
- Facts marked **spec** come from the spec's verified citations at `0f2244aa67` and were not re-read.
