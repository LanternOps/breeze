# HANDOFF: cloud-15427-preparation-followup

**Result:** all four changes are on PR #15427, https://github.com/LanternOps/breeze/pull/15427 (branch `fix/15416-script-run-transaction`, head `21a26c3d00`). `origin/main` was merged in, with no rebase and no force push. **The branch now contains one small migration**, which it did not before.

"Measured" = seen in a run. "Read" = read in the code.

## 1. What changed

1. **Actor binding.** The facts store `createdBy` and `triggeredBy` (null when missing), and `preparedFactsFor` compares them with the dispatch input. A mismatch throws a plain `Error`, checked before the device comparison, so a flow run never retries it.
2. **Second tenant status read.** With a preparation, `dispatchScriptToDevice` reads the status again after the restore-point record and just before `queueCommand`, on the held transaction, in a savepoint (`services/heldTenantStatus.ts`). If the tenant is no longer active, the execution and restore-point rows are discarded and the result is the existing `tenant_inactive` refusal. Without a preparation the status is still read once.
3. **Comments.** The `probeScriptActor` sentence is replaced as written in the brief. `prepareScriptDispatches` and `ScriptDispatchPreparation` now say that dispatch rethrows a failed read: a flow run then fails that device only, a manual run ends as a whole.
4. **Tests.** See section 3.

## 2. Does the second read give the right answer in a tenant scope?

Not as a plain join. Row level security hides `partners` from an organization-scoped context, so the join answered "not active" for active and trial tenants (measured, 2 cases red).

It therefore follows the trust read: `breeze_org_tenant_status`, a read-only `SECURITY DEFINER` function in `2027-03-02-130200-org-tenant-status-resolver.sql`. It checks the caller's access to the organization first, returns only the two statuses and deletion times, and restores the scope. No access or no row counts as not active. The rule for which statuses are active stays in `tenantStatus.ts`.

The read uses the organization the command is dispatched for, as the trust read does. The first read finds the organization through the device.

## 3. Seen red

- **Before the change, unit: 9 cases.** Four actor mismatches, the stored facts, the dispatch for another actor, and three for the second read (order, refusal, failed read).
- **Before the change, Postgres 16: 8 cases.** Manual run, partner-level manual run and flow run, each with the organization or the partner suspended after the first insert (6); and the plain join (2).
- **By removing the behaviour, because they passed from the start: 5 cases.** Prepared facts with an inactive tenant; prepared facts with a refused requester; the device whose site changes before a flow run locks it; missing and null actor ids; one read without a preparation.
- **Execute permission of the new function:** red when it was granted to everyone.
- **Not seen red:** the held-connection case, the two "out of scope or missing" checks and the inactive statuses of the new read. They also passed with the plain join.

## 4. Checks

| Check | Result |
|---|---|
| Hold test and tenant status read, Postgres 16 | 2 files, 56 tests pass; the 30 existing hold cases are green and no held wait was found |
| 138 integration files that touch script dispatch, script execution, flows or the command queue | 137 files, 1865 tests pass; one of the 138 names was not run by this config, and I did not check which |
| Unit files of the same areas, plus migrations | 152 files: 6615 tests pass, 1 fails (below) |
| `npx vitest run contract` | 290 files, 9585 tests pass, 3 skipped |
| Migration ledger check (`pnpm db:check-drift`) and migration naming | pass |
| API source typecheck (`tsconfig.src.json`) | passes |
| The 5 changed test files, against that output | pass |
| `pnpm pre-pr` | 57 checks pass, 1 fails: the full API typecheck was killed for memory; it reported no type error |

- **The one unit failure:** `partnerTrust.test.ts`, "affects zero rows when expectedFrom no longer matches the stored trust_state". It reaches its 5 s limit on `origin/main` too in this setup, and passes with a longer limit.
- **After these runs** I merged `origin/main` again. That merge changed only web, docs and end-to-end test files, so I did not repeat the API checks.
- The whole API and web unit suites are left to CI.

## 5. Review

Review run: in-session reviewer subagent. No blocker, nothing marked "should fix", six nits.

- **Fixed:** the new function's execute permission had no test.
- **Not changed, because the brief says to change nothing else:**
  1. No test covers the retry for a device that joins the run's organization after the first read (`scriptFleetDispatch.ts`).
  2. `orgTrustSnapshot.ts` names the wrong migration for `breeze_org_partner_trust_state`; it is `2026-12-06-100100`.
  3. Two comments in `scriptDispatch.ts` (the `preparation` option, and the one above `preparedFactsFor`) do not mention that an unprepared dispatch in a tenant scope now throws, or that with no context held each read opens its own.
  4. A comment in `commandQueue.ts` still says `scriptDispatch.ts` has its own copy of the users probe; it moved to `probeScriptActor`.
  5. Denial audits run one after another per process, so one that never settles would hold up the later ones (inferred, unlikely).

## 6. Not verified

- The full API typecheck and the whole API and web unit suites (CI decides).
- Postgres 18 for the new cases.
- The result of CI and of the requested Strix review.
- Whether the PR description still says there is no migration; I did not read or edit it.

## 7. Decisions for the owner

1. **The migration.** The brief allowed the pattern of the trust read, and that needs a new function. I recommend keeping it. The alternative is to widen the trust function, which would mix two questions in one function.
2. **The nits above.** I recommend one small cleanup commit for items 1 to 4.

## 8. Refused calls

None.

## Release note

No separate line. The existing line for #15416 still fits; this follow-up belongs to the same unreleased change.
