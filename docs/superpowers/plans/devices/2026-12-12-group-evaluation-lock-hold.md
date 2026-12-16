# Group evaluation: hold the organization lock only for the writes — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A per-device group re-evaluation job evaluates every candidate group for the device before it takes the organization's partner-export lock, then applies the result in a few set-based statements, so jobs of one organization stop queuing behind each other's filter evaluations.

**Architecture:** `evaluateDeviceGroupMemberships` splits into a read phase (candidate discovery, every filter evaluation, one membership read; no export lock, no write), a short recheck under the lock (device org, site and partner eligibility; each candidate group's owner, type, site and revision), and a set-based apply of the **complete desired state** for the candidate set (one `DELETE … RETURNING`, one `INSERT … ON CONFLICT DO NOTHING RETURNING`, one log insert, one after-commit peripheral enqueue). Groups whose rule references another candidate group that changed are evaluated after it, under the lock. Jobs for the same device take a per-device advisory lock first, so a newer job never applies its result before an older one. The lock protocol (`breeze_partner_export_lock_orgs_exclusive`) is unchanged.

**Tech Stack:** Hono/TypeScript API, Drizzle (queries only), postgres.js, BullMQ, Vitest (unit + `vitest.integration.config.ts`).

**Spec:** issue #13870 and its diagnosis comment (https://github.com/LanternOps/breeze/issues/13870#issuecomment-7656398134), option 1, approved by the owner. The benchmark targets come from the issue body.

## Global Constraints

- No migration, no schema change, no change to any `breeze_partner_export_*` function or trigger.
- The export lock is still taken through `acquireMembershipExportOrgLock` (`apps/api/src/services/deviceGroupOwnership.ts:211-216`), before the first membership row is written, and only for the device's own organization.
- No new group row lock and no new group/org membership advisory key after the export lock (`apps/api/src/services/partnerGroupEvaluation.ts:1-21`, rule 4).
- Membership semantics are unchanged: same keep/add/remove rule as `writeDeviceMembership` (`apps/api/src/services/groupMembership.ts:361-368`), same `added_by = 'dynamic_rule'`, same log actions and reasons (`added`/`filter_match`, `removed`/`filter_unmatch`), same `GROUP_FILTER_SCOPE` (`groupMembership.ts:101`). Candidate selection SQL (`groupMembership.ts:668-677`) is unchanged.
- Scoped test runs: `cd apps/api && npx vitest run <path>` (unit) and `cd apps/api && npx vitest run --config vitest.integration.config.ts <path>` with `pnpm test-stack up` (integration). Never `pnpm --filter … test -- --run`. Tear the stack down after (`pnpm test-stack down`).
- Public wording (PR titles, bodies, commits, issue comments): performance and correctness only.
- Rigor: high. One independent code review round on the Wave 1 PR.

## Review Focus

1. **A rule that references another group** (`groupId` equals/in/notEquals/notIn, `filterEngine.ts:527-545`) whose referenced group's membership for this device changes in the same job. Expected: the referencing group follows the referenced group's new membership. Today this holds only when the referenced group's id sorts first. Test: Task 4 (unit) and Task 5 (integration, "group reference").
2. **A device that moves organization while its job waits for the lock.** Expected: the job writes nothing and does not request the new organization's lock; the move's own `device.created` job evaluates the device in the new org. Test: Task 4 (unit) and Task 5 (integration).
3. **A group whose filter is saved while a job waits for the lock.** Expected: the job does not apply a result computed from the old filter; it re-evaluates that group under the lock. Test: Task 4 (unit) and Task 5 (integration).
4. **A membership row added, pinned or unpinned by another writer between the read phase and the lock.** Expected: a pinned in-site row survives; a row the filter does not match is removed unless pinned; logs and counts name only rows this job changed. Test: Task 3 (unit) and Task 5 (integration).
5. **Two jobs for the same device at once** (a follow-up job is added while the first is active, `apps/api/src/jobs/deviceGroupJobs.ts:175-188`). Expected: the second starts its read phase only after the first commits. Test: Task 5 (integration).

---

## What the lock protects, and the invariants that must still hold

The lock is `breeze_partner_export_lock_orgs_exclusive` (advisory class `1000201`, one key per organization). It first takes the partner's shared lock (`1000202`).

| # | Invariant | Where |
|---|---|---|
| I1 | An export reader picks `snapshot_at` while it holds the organization lock in shared mode; a writer of exported data holds it exclusively, so every material commit lands after any open reader's snapshot. | `migrations/2026-10-28-100000-partner-export-child-update-lock-on-change.sql:14-18`; reader: `migrations/2026-07-25-partner-export-canonical-configuration.sql:9-38` |
| I2 | Membership rows are exported. The statement-level touch triggers take the exclusive org lock, then bump the device's export watermark. | `migrations/2026-07-18-partner-export-org-locks.sql:397-425`; `migrations/2026-10-09-000200-device-group-memberships-composite-tenant-fks.sql:198-201` |
| I3 | Organization locks are taken in ascending UUID order in one transaction; a lower UUID after a higher one raises P0001. | `migrations/2026-07-22-partner-export-lock-upgrade-hardening.sql:99-121` |
| I4 | No new partner lock after any organization lock (P0001 "hierarchy violation"). | `migrations/2026-07-22-z-partner-export-lock-key-collision-hardening.sql:32-38` |
| I5 | Every membership writer takes the export lock **before** its first membership row, the order org merge and device moves use. | `groupMembership.ts:447-456` (comment); `orgMerge.ts:1432-1491`; `deviceOrgMove/moveDeviceOrgInTransaction.ts:335-345`, then `:505-515` |
| I6 | The per-device evaluator never requests another organization's export lock. | `groupMembership.ts:337` |
| I7 | Partner group rows (KEY SHARE, id order) and shared (group, org) advisory keys are taken before any write; no group or advisory lock follows a membership write. | `groupMembership.ts:645-654,679-694`; `partnerGroupEvaluation.ts:1-21` |
| I8 | After the lock wait, a device that moved organization gets no membership stamped with the old organization. | `groupMembership.ts:345-350` |
| I9 | The peripheral reconciliation enqueue runs only after the job's transaction commits, and is dropped on rollback. | `groupMembership.ts:33-49` → `db/index.ts:884-901`, `:654-692` (`commitOnly`) |

**Correction to the diagnosis (verified, and confirmed by the second opinion):** the peripheral enqueue does **not** run under the lock today. `schedulePeripheralMembershipChanges` registers a `runAfterDbContextCommit` task (`groupMembership.ts:38`); the job runs in a top-level `withSystemDbAccessContext` transaction (`deviceGroupJobs.ts:73-83,460`) whose pending list is drained only after it settles (`db/index.ts:667-692`). What runs under the lock per changed group today is the registration, the filter query (about five round trips through `withFilterStatementTimeout`, `filterEngine.ts:883-921,1087-1104`), the membership read, the write and the log insert. This plan keeps I9 and makes the registration once per job.

## New job shape

```
job transaction (withSystemDbAccessContext, unchanged)
  0. per-device advisory lock      pg_advisory_xact_lock(1000401, hashtext(device_id))      [new]
  1. read device (org, site, partner, org type)                                             [unchanged]
  2. candidate groups (unchanged SQL, groupMembership.ts:668-677)
  3. partner groups: KEY SHARE rows, shared (group, org) keys, refresh                       [unchanged, :679-694]
  ── READ PHASE (no export lock, no write) ──
  4. order candidates so a group comes after the candidate groups its rule references
  5. ONE membership read for all candidates (was one per group)
  6. evaluate each candidate's filter for the device → desired: match | miss | outside-site
     a candidate that references (transitively) a candidate whose desired state differs from
     its current row is DEFERRED (its read-phase result is not used)
  7. no candidate differs from its current row → return, no lock                            [as today]
  ── WRITE PHASE ──
  8. acquireMembershipExportOrgLock(device.orgId)
  9. recheck: device row (exists, org_id, site_id, partner_id, org type);
             candidate groups (exists, org_id, partner_id, type, site_id, filter_revision)
       device gone, org changed, or partner eligibility changed → write nothing, return      (I6, I8)
       site changed, or a group changed → re-evaluate the affected groups ONCE under the lock,
             over the already-locked candidate set only; a deleted or re-owned group drops out (I7)
 10. apply the complete desired state for every non-deferred candidate:
       DELETE … WHERE device, org, ((group ∈ miss AND NOT is_pinned) OR group ∈ outside-site) RETURNING group_id
       INSERT … SELECT unnest(match) … ON CONFLICT DO NOTHING RETURNING group_id
 11. deferred groups, in reference order, under the lock: evaluate, then apply as in 10
 12. ONE group_membership_log insert from all RETURNING rows
 13. ONE schedulePeripheralMembershipChanges([deviceId]) if any row was returned           (after commit, I9)
```

Step 10 writes the whole desired state, not only the groups that differed at read time. A row another writer added or unpinned between the phases is therefore still handled, and `RETURNING` keeps logs, counts and fan-out exact. Its cost is the same two statements. (Second-opinion finding; see below.)

### When data changes between the phases

| Change between read and lock grant | Handling | Why |
|---|---|---|
| Device deleted, moved org, or its org's partner/type changed | Write nothing. | Today's rule (I8). The move deletes old memberships and enqueues `device.created` for the new org. Requesting the new org's lock would break I3/I6. |
| Device site changed | Re-evaluate the candidate set under the lock. | Site scoping is computed in JS from the device row. The site move's own job (`changedFields: ['siteId']` selects every group) covers groups outside this candidate set. |
| Group filter, type, site or owner changed (`filter_revision` bumps on all of these, `deviceGroupSave.ts:395,861-868`), or group deleted | Re-evaluate that group under the lock; a deleted or re-owned group drops out. | Today the per-device path applies the discovery snapshot's filter even under the lock, so this is stricter than today. A deleted group would otherwise fail the insert with 23503. |
| Membership row added, pinned, unpinned or removed by another writer | No read; step 10's conditional statements absorb it. | `ON CONFLICT DO NOTHING` skips an existing row; `NOT is_pinned` keeps a pinned in-site row; logs come only from `RETURNING`. |
| A filter input (device column, software, custom fields, hardware, metrics) changed by a writer that committed after the read | No recheck. The result is as fresh as its read. A producer that requests a re-evaluation after commit (`deviceGroupJobs.ts:270-317`) gets a job that, by step 0, reads only after this job commits. | The whole-group writers already compute their diff before the lock under the same rule (`groupMembership.ts:424-462`, `partnerGroupEvaluation.ts:101-121`). Today a write between the job's first evaluation and its lock leaves the same stale result. Producer coverage is not complete: the hardware report path writes filterable `hardware.*` rows and requests no re-evaluation (`routes/agents/inventory.ts:88-90`). That gap exists today and is not widened; owner question 3. |

Re-evaluate, not retry: a thrown job rolls back and waits for BullMQ backoff (`deviceGroupJobs.ts:237-245`), while re-evaluating a few groups under the lock costs at most what every job costs today. It happens once; the second pass is not rechecked.

**Residual race (pre-existing, narrowed, not closed):** an org-group save whose own whole-group diff is empty takes no export lock (`groupMembership.ts:447-456`, `deviceGroupSave.ts:520-535`), so it can commit a new filter between step 9 and step 10. The job then applies a result from the old filter until the device's next job. Today the same save can commit at any point during the job, and the job never rechecks. Closing it needs a lock that a save takes and the job also takes; owner question 2.

## Lock order and deadlock analysis

Full order inside one job transaction: **device key (1000401) → partner group rows KEY SHARE (id order) → shared (group, org) keys (sorted) → [read phase] → partner shared (1000202) → org exclusive (1000201) → membership rows → device row (touch trigger UPDATE)**.

| Against | Their order | Cycle? |
|---|---|---|
| Another job, other device, same org | Same order, different device key. | No. Both wait only on the export lock, now held for a few statements. |
| Another job, same device | Same device key, taken first while holding nothing. | No. Each transaction holds at most one 1000401 key and takes it first. No other path takes it. |
| Export reader (shared snapshot) | Partner shared → org shared; plain reads. | No. Readers hold no row locks. Shorter exclusive holds also shorten reader waits. |
| Org merge Phase B | Partner group rows KEY SHARE → both orgs' export locks (ascending) → org rows → source devices FOR NO KEY UPDATE (`orgMerge.ts:1432-1491`). | No new edge. KEY SHARE is compatible with KEY SHARE; the job requests one org lock and takes the device row only after it, as merge does. |
| Device org move | Orgs FOR SHARE → both export locks (`moveDeviceOrgInTransaction.ts:335-345`) → device FOR UPDATE (`:505-515`). | No. Export before device row on both sides. |
| Whole-group evaluators | Org group: group row lock (save, `deviceGroupRowLocks.ts`) → export lock (`groupMembership.ts:456`). Partner group: KEY SHARE → exclusive (group, org) key → export lock (`partnerGroupEvaluation.ts:71-121`). | No. The job takes no org-group row lock; its shared keys come before its export lock; the re-evaluation under the lock adds no group or key (I7). |
| Pin, manual add/remove, site prune, `removeDeviceFromAllGroups` | Export lock → membership rows. | No. Same order. |
| A `devices` UPDATE of an exported column (hostname, os_version, tags, site_id…): row lock, then the AFTER STATEMENT trigger takes the export lock (`2026-07-18-partner-export-org-locks.sql:310-345`) | Device row → export lock. | **Pre-existing (verified edge, inferred frequency).** The job's order is export → device row through the touch trigger, so an exported-column update of the same device while the job holds the lock can deadlock with it; Postgres aborts one side and a failed job retries (`deviceGroupJobs.ts:237-245`). A `last_seen`-only heartbeat skips that trigger's lock. Today the job holds the lock across K evaluations; after this change, for about six statements, so the window shrinks. Not fixed here; the benchmark's `0 deadlocks` criterion measures it. |

`1000401` is a new fixed class id, starting a new block. Fixed class ids in use (`git grep -E "advisory_(xact_)?lock(_shared)?\(\s*[0-9]{4,}"`, 2026-12-12): `118001`, `1000200` (audit chain), `1000201` and `1000202` (export), `1000257`, `1000301` (assignment integrity), `1000302` (policy references). Task 4 re-runs that grep and a unit test pins the constant. Some call sites use `hashtext(<namespace>)` as the class id; a chance collision with one of those costs only extra waiting, because each job holds a single `1000401` key and takes it first. Two-integer and single-bigint keys are separate lock spaces, so it cannot collide with the `hashtextextended` (group, org) keys (`deviceGroupOwnership.ts:178-202`).

## Fan-out (peripheral reconciliation)

Already after commit (I9). After the change: one `schedulePeripheralMembershipChanges([deviceId], 'dynamic_membership_changed')` per job, registered after the log insert, only when a statement returned a row. Guarantee: the registration is made inside the job's transaction; `runAfterDbContextCommit` starts it when that transaction commits (`db/index.ts:677-692`); on rollback it is dropped and BullMQ retries the job, which finds the same work undone and registers again. Redis delivery stays best-effort, and a process crash between commit and enqueue loses it, as today. `schedulePeripheralPolicyDevice` takes only the device id (`groupMembership.ts:42`), so one call per device loses nothing.

## File structure

- **Create** `apps/api/src/services/deviceMembershipDiff.ts` (~300 lines): read phase, recheck, apply, per-device lock, reference ordering. Move `GROUP_FILTER_SCOPE`, `EvaluationDevice`, `readEvaluationDevice`, `canJoinPartnerGroups` and `ownsDevice` here from `groupMembership.ts:101,295-313`; `groupMembership.ts` imports them back. The new module must not import `groupMembership.ts` (no cycle); it imports `schedulePeripheralMembershipChanges` from there only if that function moves too — move it with the rest and re-export it from `groupMembership.ts` for its other callers.
- **Modify** `apps/api/src/services/groupMembership.ts`: `evaluateDeviceGroupMemberships` (`:645-713`) becomes the orchestrator; `evaluateDeviceMembershipForGroup` (`:316-335`) routes through the same plan/apply; delete `membershipWriteGuard` and `writeDeviceMembership` (`:337-386`); rewrite the lock-order comment (`:645-654`).
- **Modify** `apps/api/src/services/partnerGroupEvaluation.ts:1-21`: the header names the per-device writer's new step order.
- **Create** `apps/api/scripts/group-reeval-lock-probe.ts`: the developer probe.
- **Tests:** `apps/api/src/services/deviceMembershipDiff.test.ts` (new, unit); `groupMembership.partnerEvaluation.test.ts`, `groupMembership.siteScope.test.ts`, `groupMembership.discovery.test.ts` (existing mocked select sequences change); `apps/api/src/__tests__/integration/deviceGroupReevaluationLockHold.integration.test.ts` (new).

---

## Wave 1 — hold the lock only for the writes (one API PR)

Branch `fix/13870-group-evaluation-lock-hold` from `origin/main`. PR body: `Refs #13870` (the issue closes only after the benchmark result is posted).

### Task 1: Developer probe and baseline

**Files:**
- Create: `apps/api/scripts/group-reeval-lock-probe.ts`

**Interfaces:**
- Produces: `GROUP_REEVAL_PROBE_CONFIRM=1 PROBE_GROUPS=50 PROBE_DEVICES=300 PROBE_C=1,4 npx tsx scripts/group-reeval-lock-probe.ts`, printing per concurrency: drain seconds, jobs/s, job p50/p95 ms, and the average backend count per state (`wait_export_org_lock`, `wait_device_reeval_lock`, `wait_other_lock:<event>`, `running`, `idle_in_transaction`).

- [ ] **Step 1:** Port the diagnosis harness (on the diagnosing machine at `/tmp/diag-13870/zz-lockprobe.tmp.ts`; if gone, rebuild it from the setup in the diagnosis comment): one org, `PROBE_DEVICES` devices, `PROBE_GROUPS` dynamic groups over `status`, `siteId`+`status`, `osType`, `osVersion`, `tags`; each round changes all four fields on every device; drains through `runDeviceGroupReevaluationJob` at each concurrency; a 10 ms `pg_stat_activity` sampler on a separate connection; a tagged fixture removed with `cascadeDeletePartner` in `finally`. Refuses to run without `GROUP_REEVAL_PROBE_CONFIRM=1`. Classifies a wait as `wait_device_reeval_lock` when the query text contains `1000401`.
- [ ] **Step 2:** `pnpm test-stack up`, run with `PROBE_C=1,4,4`. Expected: within ±30 % of the diagnosis table (c=4: about 2.9 backends on `wait_export_org_lock`). Keep the output for the PR body.
- [ ] **Step 3:** Commit: `chore(api): add the group re-evaluation lock probe (#13870)`.

### Task 2: Read phase — the desired state for every candidate, without the lock

**Files:**
- Create: `apps/api/src/services/deviceMembershipDiff.ts`
- Test: `apps/api/src/services/deviceMembershipDiff.test.ts`, `apps/api/src/__tests__/integration/deviceGroupReevaluationLockHold.integration.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type CandidateGroup = Pick<typeof deviceGroups.$inferSelect,
    'id' | 'orgId' | 'partnerId' | 'type' | 'siteId' | 'filterConditions' | 'filterRevision'>;
  export type DesiredMembership = 'match' | 'miss' | 'outside_site';
  export interface DeviceMembershipPlan {
    device: EvaluationDevice;
    groups: CandidateGroup[];                    // in reference order; the recheck's fingerprint source
    desired: Map<string, DesiredMembership>;     // non-deferred groups only
    deferred: string[];                          // group ids, in reference order
    changed: boolean;                            // some non-deferred group's desired state differs from its row
    evaluatedGroups: number;
  }
  export function orderByGroupReferences(groups: readonly CandidateGroup[]): CandidateGroup[];
  export async function planDeviceMembershipChanges(
    device: EvaluationDevice, groups: readonly CandidateGroup[], opts: { collectFailures: boolean },
  ): Promise<DeviceMembershipPlan>;
  ```
  `orderByGroupReferences` uses `collectGroupRefs` (`groupFilterRefs.ts:16`) restricted to the candidate set: a group after every candidate it references; ties and stored cycles in id order. `planDeviceMembershipChanges` throws the first filter error when `collectFailures` is false; otherwise evaluates every group and throws one `AggregateError` (message format of `groupMembership.ts:710-711`) after the last. "Differs from its row": `match` with no row; `miss` with an unpinned row; `outside_site` with any row.

- [ ] **Step 1: Write the failing unit tests** in `deviceMembershipDiff.test.ts` (mock `db.select` and `deviceMatchesFilter` as `groupMembership.siteScope.test.ts` does):
  - `reads every candidate's membership in one query` — 3 groups → one membership `select`; `deviceMatchesFilter` called 3 times with `{ excludeDecommissioned: true }`.
  - `desired state follows the add/keep/remove rule` — g1 match/no row, g2 miss/unpinned row, g3 miss/pinned row → `desired` `{g1: 'match', g2: 'miss', g3: 'miss'}`, `changed: true`.
  - `outside the group's site is outside_site without evaluating the filter` — `deviceMatchesFilter` not called for that group.
  - `nothing differs → changed is false` — every group already in its desired state.
  - `a group referencing a changed candidate is deferred` — g2's filter is `groupId notIn [g1]`, g1 flips to `match` → `deferred: ['g2']`, `desired` has no g2. When g1 does not flip, g2 is not deferred.
  - `orders a referencing group after the group it references, whatever the ids` — ids chosen so the referencing group sorts first.
  - `issues no write and takes no lock` — `db.insert`, `db.delete`, `db.update`, `db.execute` never called.
  - `collects every failure in created mode and throws one AggregateError` — g2 throws → AggregateError with 1 error; g3 still evaluated.
- [ ] **Step 2:** `cd apps/api && npx vitest run src/services/deviceMembershipDiff.test.ts` → FAIL (module not found).
- [ ] **Step 3:** Implement; move the helpers listed under File structure.
- [ ] **Step 4:** Re-run → PASS. Typecheck clean.
- [ ] **Step 5: Contract test (integration, real Postgres)** in `deviceGroupReevaluationLockHold.integration.test.ts`, `it('the read phase runs in a READ ONLY transaction and takes no export lock')`: seed one org, one device, 5 dynamic org groups that all change for it (at least one add and one remove); inside `withSystemDbAccessContext`, read `pg_current_xact_id_if_assigned()`, run `SET TRANSACTION READ ONLY`, call `planDeviceMembershipChanges` → resolves with `changed: true` (a write would raise SQLSTATE 25006); then `SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND classid = 1000201 AND objsubid = 2 AND pid = pg_backend_pid()` → `0`, and `pg_current_xact_id_if_assigned()` is unchanged (expected `NULL`). Mutation check: add a throwaway `db.insert(groupMembershipLog)` to the function, see 25006, remove it.
- [ ] **Step 6:** `pnpm test-stack up && cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceGroupReevaluationLockHold.integration.test.ts` → PASS.
- [ ] **Step 7:** Commit: `refactor(api): plan a device's group memberships before writing (#13870)`.

### Task 3: Set-based apply of the desired state

**Files:**
- Modify: `apps/api/src/services/deviceMembershipDiff.ts`
- Test: `apps/api/src/services/deviceMembershipDiff.test.ts`

**Interfaces:**
- Consumes: `DeviceMembershipPlan`, `DesiredMembership` (Task 2).
- Produces:
  ```ts
  export interface AppliedMembership { added: string[]; removed: string[] }   // group ids from RETURNING
  export async function applyDesiredMemberships(
    device: EvaluationDevice, desired: ReadonlyMap<string, DesiredMembership>,
  ): Promise<AppliedMembership>;
  export async function logAndScheduleMembershipChanges(
    device: EvaluationDevice, applied: AppliedMembership,
  ): Promise<void>;   // one group_membership_log insert; one schedulePeripheralMembershipChanges([device.id]) when non-empty
  ```
  The caller holds the export lock. `applyDesiredMemberships` skips a statement whose id list is empty.

- [ ] **Step 1: Failing unit tests:**
  - `applies every candidate in one delete and one insert` — desired with 2 `match`, 1 `miss`, 1 `outside_site` → `db.delete` ×1, `db.insert(deviceGroupMemberships)` ×1 with both `match` ids, `dynamic_rule`, `device.orgId`.
  - `the delete keeps a pinned in-site row and removes an outside-site row` — rendered SQL (`PgDialect.sqlToQuery` on the `where` argument) has `is_pinned = false` bound to the `miss` ids only, and no pin clause for the `outside_site` ids; scoped by `device_id` and `org_id`.
  - `results come only from RETURNING` — insert returns 1 of 2, delete returns 0 → `{ added: ['g1'], removed: [] }`.
  - `logs once and schedules once` — `logAndScheduleMembershipChanges` with 2 added and 1 removed → one log insert of 3 rows (`added`/`filter_match` ×2, `removed`/`filter_unmatch` ×1); `schedulePeripheralMembershipChanges` called once with `['device-1']`; with empty lists, neither is called.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. Delete: `device_id = $d AND org_id = $org AND ((group_id = ANY($miss) AND is_pinned = false) OR group_id = ANY($outsideSite)) RETURNING group_id`. Insert: `INSERT … SELECT unnest($match) … ON CONFLICT DO NOTHING RETURNING group_id`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit: `refactor(api): apply a device's group memberships set-based (#13870)`.

### Task 4: Per-device lock, recheck under the lock, and the new orchestrator

**Files:**
- Modify: `apps/api/src/services/deviceMembershipDiff.ts`, `apps/api/src/services/groupMembership.ts:316-386,645-713`, `apps/api/src/services/partnerGroupEvaluation.ts:1-21` (comment)
- Test: `deviceMembershipDiff.test.ts`, `groupMembership.partnerEvaluation.test.ts`, `groupMembership.siteScope.test.ts`, `groupMembership.discovery.test.ts`

**Interfaces:**
- Consumes: Tasks 2-3.
- Produces:
  ```ts
  export const DEVICE_REEVALUATION_LOCK_CLASS = 1000401;
  export async function acquireDeviceReevaluationLock(deviceId: string): Promise<void>;   // pg_advisory_xact_lock(1000401, hashtext(id::text))
  export type PlanCheck =
    | { status: 'current' }
    | { status: 'ineligible' }                                             // device gone, org or partner eligibility changed
    | { status: 'stale'; device: EvaluationDevice; changedGroups: string[]; groups: CandidateGroup[] };
                                                                           // fresh rows of the locked set; site change ⇒ every group
  export async function checkPlanUnderLock(plan: DeviceMembershipPlan): Promise<PlanCheck>;
  ```
  `evaluateDeviceGroupMemberships(deviceId, options)` keeps its signature and `MembershipUpdateSummary` result (`added`/`removed` counted from `RETURNING`).

- [ ] **Step 1: Failing unit tests:**
  - `takes the device lock first and the export lock only after every filter evaluation` — 3 changing org groups; call order across `acquireDeviceReevaluationLock`, `deviceMatchesFilter`, `acquireMembershipExportOrgLock` → `[deviceLock, match, match, match, exportLock]`. (Today the export lock follows the first changed match: red.)
  - `takes no export lock when nothing differs`.
  - `writes nothing when the device moved org during the wait` — recheck sees another org → no insert/delete; `acquireMembershipExportOrgLock` called once, with the old org.
  - `re-evaluates a group whose revision changed during the wait, once` — g1 returns `filterRevision + 1` and a new filter → `deviceMatchesFilter` called with the new filter; `checkPlanUnderLock` called once.
  - `drops a group deleted during the wait` — no row for g2 → g2 absent from both statements.
  - `evaluates a deferred group after its referenced group's write` — g2 references g1; g1 flips → order `[insert(g1), deviceMatchesFilter(g2), insert or delete(g2)]`.
  - `the work under the lock takes no group or membership lock` — `acquirePartnerGroupRowLocks` and `acquireGroupOrgMembershipLocks` are never called after `acquireMembershipExportOrgLock`.
  - `throws the created-mode AggregateError before the export lock` — one failing group, `all: true` → rejects; `acquireMembershipExportOrgLock` never called.
  - `schedules one peripheral enqueue for a job that changes three groups`.
  - `the device lock class is 1000401` — pins the constant.
- [ ] **Step 2:** Run the four test files → the new tests FAIL; list the existing sequence-mocked tests that also fail (they encode the old per-group read order).
- [ ] **Step 3:** Re-run the class-id grep from "Lock order"; stop if `1000401` appears. Implement `acquireDeviceReevaluationLock`, `checkPlanUnderLock` (one device SELECT joined to `organizations`, one `device_groups` SELECT for the plan's ids), and rewrite `evaluateDeviceGroupMemberships` to "New job shape". Route `evaluateDeviceMembershipForGroup` through the same path with a one-group candidate list (device key, then its partner pre-locks at `:323-331`, then the plan). Delete `membershipWriteGuard` and `writeDeviceMembership`. Rewrite the comment at `:645-654` and the header of `partnerGroupEvaluation.ts:1-21` to the new order.
- [ ] **Step 4:** Update the existing mocked select sequences to the new query order without weakening any assertion; each test keeps its original claim.
- [ ] **Step 5:** `cd apps/api && npx vitest run src/services/deviceMembershipDiff.test.ts src/services/groupMembership src/jobs/deviceGroupJobs src/events` → PASS. Typecheck clean.
- [ ] **Step 6:** Commit: `perf(api): a device's group evaluation holds the org lock only for its writes (#13870)`.

### Task 5: Integration — concurrency and interleavings on real Postgres

**Files:**
- Modify: `apps/api/src/__tests__/integration/deviceGroupReevaluationLockHold.integration.test.ts`

**Interfaces:**
- Consumes: `gate`, `waitForBlock`, `backendPid` (`partnerDeviceGroupEvaluation.helpers.ts`); the spy-and-gate pattern of `groupMembershipWriteOrder.integration.test.ts`.

- [ ] **Step 1: Write the tests** (each drives `runDeviceGroupReevaluationJob`, the real worker path):
  - `two jobs of one organization: the second finishes its read phase while the first holds the export lock` — one org, 10 dynamic groups, devices A and B both changing in all 10. Gate A right after `acquireMembershipExportOrgLock` resolves; start B; assert B makes 10 `deviceMatchesFilter` calls for device B and then blocks on A (`waitForBlock(pidB, pidA)`); release A; both resolve; final memberships equal a fresh `evaluateGroupMembership` of each group; no 40P01. Against the old code B blocks after 1 evaluation: red.
  - `the read phase holds no export lock, then the apply waits for a reader` — gate the job after its read phase; assert its pid has no `pg_locks` row with `classid = 1000201 AND objsubid = 2`; from a second connection take `breeze_partner_export_lock_orgs_shared_snapshot(ARRAY[org])` in an open transaction; release the gate; assert the job waits on that key; end the reader; the job commits.
  - `same-device follow-up runs its read phase after the first job commits` — gate job 1 after its read phase; start job 2 for the same device; assert job 2 is waiting on a `classid = 1000401` key and has made 0 `deviceMatchesFilter` calls; commit an `osType` change from the test; release job 1; final membership follows the new `osType`.
  - `group reference` — g_ref's rule is `groupId notIn [g_base]` and g_ref's id sorts before g_base's; a device change makes it join g_base → after one job, the device is in g_base and not in g_ref. Red on today's code (id order).
  - `move during the wait` — gate after the read phase; commit a device org move (the `moveDeviceOrgInTransaction` path); release; the job resolves, writes no membership or log row.
  - `filter saved during the wait` — gate after the read phase; save g1 through `deviceGroupSave` so the device no longer matches; release; the device is not a member of g1.
  - `pin during the wait` — gate after the read phase; `pinDeviceToGroup` on a group the job would remove; release; the pinned row survives and no `removed` log row exists.
  - `peripheral enqueue starts after commit, once` — spy `schedulePeripheralPolicyDevice`; a job changing 5 groups → called once with the device id, and at call time a separate connection sees the new memberships.
- [ ] **Step 2: Prove red.** `git checkout <Task-3 SHA> -- apps/api/src/services/groupMembership.ts`, run → the first, third and fourth tests FAIL. `git checkout HEAD -- apps/api/src/services/groupMembership.ts`, run → all PASS. (No `git stash`: the stash stack is shared across worktrees.)
- [ ] **Step 3:** Run the neighbouring suites: `dynamicGroupReevaluation`, `groupMembershipWriteOrder`, `partnerApiMembershipTouch`, `groupMembership.parity`, `decommissionedGroupMembershipReconcile`, `deviceGroupsPartnerLifecycle`, `deviceGroupSaveLockOrder`, `orgLifecycleFoundations` (merge contract) → PASS.
- [ ] **Step 4:** Commit: `test(api): group re-evaluation jobs of one org overlap their read phases (#13870)`.

### Task 6: Developer check, full suites, PR

- [ ] **Step 1:** Probe with `PROBE_C=1,4,4`. Expected at c=4: `wait_export_org_lock` average < 0.5 backends (was 2.94); jobs/s ≥ 2.5 × the c=1 rate; 0 failed jobs. Put before/after in the PR body.
- [ ] **Step 2:** `pnpm pre-pr`; the full API unit suite; the full integration suite (membership writers changed, so contract suites included). `pnpm test-stack down`.
- [ ] **Step 3:** One independent code review (`superpowers:requesting-code-review`) against the Review Focus list and the lock-order table. No second round unless a fix touches lock order.
- [ ] **Step 4:** Open the PR (`Refs #13870`) with the probe numbers and "Benchmark: owner run pending".

## Acceptance — the benchmark (operator run)

`PARTNER_GROUP_BENCHMARK_CONFIRM=1 pnpm --filter @breeze/api partner-group-eval:benchmark --org-groups=10,50,200` on the isolated production-class environment the script requires (`apps/api/scripts/partner-group-eval-benchmark.ts:1-18`), on the commit before Wave 1 and on Wave 1. Targets (issue #13870; `partner-group-eval-benchmark.lib.ts`): churn drain ≤ 900 s; job p95 ≤ 200 ms at 10, 50 and 200 groups; 0 failures; 0 deadlocks. Post before/after on #13870.

- All met → close #13870; Wave 2 is not built.
- Lock wait gone but job p95 or drain missed → Wave 2. Expected at 200 groups: the read phase alone is about 200 filter statements of about five round trips each. Both reviewers expect this.
- Deadlocks > 0 → stop and attribute them (first suspect: the device-row edge in the lock-order table) before Wave 2.

## Wave 2 (conditional) — one statement evaluates many of a device's filters

Only if the benchmark misses after Wave 1. One API PR.

**Files:** `apps/api/src/services/filterEngine.ts` (new `deviceMatchesFilters`), `deviceMembershipDiff.ts` (read phase calls it), tests in the filterEngine unit tests and `groupMembership.parity.integration.test.ts`.

**Interface:** `export async function deviceMatchesFilters(deviceId: string, filters: ReadonlyArray<{ key: string; filter: FilterConditionGroup }>, options?: DeviceMatchesFilterOptions): Promise<Set<string>>` — chunks of 25, one `withFilterStatementTimeout` per chunk, `SELECT array_remove(ARRAY[CASE WHEN (<filter_i>) THEN <key_i> END, …], NULL) FROM devices WHERE id = $1 AND <status scope>`. A chunk that errors or times out falls back to `deviceMatchesFilter` per filter, so a failure is still attributed to one group. Groups in one reference tier share chunks; a referencing group is never in the same chunk as a group it references.

- [ ] Red-first parity test: for every filter shape in `groupMembership.parity.integration.test.ts`, `deviceMatchesFilters` returns exactly the keys whose `deviceMatchesFilter` is true; a chunk with one invalid filter still returns the other keys and reports the invalid one.
- [ ] Re-run probe and benchmark; post numbers.

If Wave 2 still misses at 200 groups, the next step is the diagnosis comment's option 2 (per-organization batching), which needs its own plan.

## Rollback

Both waves are code only: no migration, no data shape change, no flag. Revert the PR. Jobs in flight across a deploy are retried by whichever code runs them; both versions write the same rows and logs, and the device's next job corrects any membership. The per-device key disappears with the revert. The probe script can stay.

## Second opinion (advisor quorum)

`codex exec -s read-only -m gpt-6.2-astra -c 'model_reasoning_effort="xhigh"'`, 2026-12-12, given the code paths and seven proposed decisions (D1–D7). Its claims below were checked against the code before adoption.

| Decision | Second opinion | Outcome |
|---|---|---|
| D1 Recheck device (org, site) and groups (owner, type, site, revision) under the lock; org change → write nothing; site/group change → re-evaluate once | Disagree as written: also recheck partner eligibility and candidate drift; a zero-diff group save can still commit between recheck and apply; stabilize definitions (`FOR SHARE NOWAIT`) and retry when new locks would be needed. | **Adopted in part.** Partner eligibility added (the device read joins `organizations`). Re-evaluation stays restricted to the already-locked set, so no new lock is ever needed under the export lock. The zero-diff-save race is real (verified: `groupMembership.ts:447-456`) and pre-existing; it is narrowed, not closed → owner question 2. |
| D2 Apply only read-time flips with conditional DML + `RETURNING` | Disagree: a row added or unpinned between the phases would be missed; apply the complete desired state instead. Also (new finding) a rule can reference another group's membership (`filterEngine.ts:527-545`), which the same job may be changing. | **Adopted.** Step 10 applies the whole desired state at the same statement count. Group references: dependency ordering plus deferred evaluation under the lock (step 6/11). Verified that today's per-device path gets references right only when ids happen to sort in reference order. |
| D3 Per-device xact advisory lock, taken first | Agree: FIFO on the export lock cannot order two reads; no cycle if each transaction takes one device key first. | Adopted. |
| D4 No recheck for non-device-row inputs; every writer enqueues after commit | Disagree: producer coverage is incomplete (hardware report requests no re-evaluation, `routes/agents/inventory.ts:88-90`, verified) and enqueue failures are swallowed. | **Restated, not changed.** The result is as fresh as its read, the same rule the whole-group writers use; today's job is stale in the same case. The hardware gap is pre-existing → owner question 3. |
| D5 One peripheral registration per job | Agree; register after the log insert, only when rows changed. | Adopted. |
| D6 Wave 1 alone; Wave 2 chunked evaluation if the benchmark misses | Agree; 200 ms p95 at 200 groups is unlikely without chunking. | Adopted. |
| D7 Export → membership rows → device row; one org per job | Agree; also confirms the pre-existing device-row/export edge with exported-column updates; keep 40P01 retry. | Adopted; edge documented in the lock-order table. |

Test advice adopted: the read-phase contract checks `objsubid = 2` (two-integer keys), and a separate test shows the apply waiting on a held shared export lock.

## Owner questions

1. **Run the benchmark before and after Wave 1 on the isolated production-class environment?** The script refuses anything else and takes about 48 minutes per run. **Recommend yes**, after Wave 1 merges, before Wave 2 is started: Wave 2 is built only if this run misses.
2. **Close the zero-diff group-save race now or later?** Options: (a) a follow-up issue where org-group saves take an exclusive (group, org) advisory key before reading their diff and per-device jobs take the shared key for org groups too, the scheme partner groups already use (`partnerGroupEvaluation.ts:1-21`); (b) row locks (`FOR SHARE NOWAIT` + retry), which add a multixact write per group row per job and make saves wait on jobs; (c) accept. **Recommend (a) as a separate issue**: the race is pre-existing, Wave 1 narrows it, and (a) changes the save path, which is outside this plan's scope.
3. **File the hardware-report re-evaluation gap?** The hardware report writes filterable `hardware.*` rows and requests no re-evaluation, so `hardware.*` groups follow only the device's next other change. **Recommend a separate issue**, independent of this plan.
4. **Groups that reference a changed group but are not candidates** (their field list does not overlap the job's changed fields) are not re-evaluated by the job, today or after Wave 1. **Recommend a separate issue**; Wave 1 fixes only the order within the candidate set.
