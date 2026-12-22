# Handoff, round 3: PR #14944, flows export (#12444)

https://github.com/LanternOps/breeze/pull/14944, base `main`, head `3a3617a4c6`. Not merged, issue not closed. The full writer list, with this round's changes, is at the end.

## The five points

All five were right.

| # | What changed | Seen red |
|---|---|---|
| 1 | The merge takes `lockFlowSlugsForPartner` after the losing organization's Job and flow rows, before the export locks. The function moved to `services/flows/slugLock.ts`; `flows/service.ts` still exports it | Real Postgres: `deadlock detected` between a merge and a draft create in the surviving organization |
| 2 | Not changed, see below | |
| 3 | Disable and pause wait at most 2 seconds for one lock. On 55P03 that owner's flows are left for the next pass and counted (`disableDeferred`, `pauseDeferred`), and the pass is not failed. The owner is not tried again in the same pass, so a busy owner costs one timeout and not one per flow | Real Postgres: the pass waited until the locks were released. Unit, for both steps |
| 4 | 57014 counts as `busy`. After three busy Jobs the list stops and the answer has `notAttempted`. Each lock wait is limited to 5 seconds. The page says how many were left out | Real Postgres (5 Jobs, locks held: 3 busy, 2 not attempted), API unit, web |
| 5 | Two tests: a flow that gets a queued run between the pick and the disable stays enabled, and a flow no longer matched is neither counted nor audited | The code was already right, so the real-Postgres test was proved by removing the second check for a moment: the flow was then disabled |

## Point 2: `secrets:reencrypt --apply`

`reencryptRegisteredSecrets` updates `automations.trigger`, then later `flows.webhook_secret_encrypted`, table by table in id order, in one transaction. Lock order: J, E for every partner it reaches, more J, then F. The flow column is not exported, so the flow update itself takes no export lock.

- **Effect.** It can deadlock with a Job or flow writer, which locks its row first. Export locks stay held until the run ends. The Job part does not depend on this pull request.
- **Why it was left.** The code change is small: the default executor would run each statement in its own system transaction. But `docs/operations/SECRET_ROTATION.md` promises operators one transaction per run and that an interrupted run rolls back whole. That promise covers every registered secret, not only these two tables.
- **What it would need.**
  1. A decision that a partly applied run is acceptable. Each write is already a compare-and-set, and a later run picks up the rest.
  2. A commit per row, with the key proof still finished before the first write.
  3. A bounded lock wait per row, counted as `contended`.
  4. The runbook text changed, including the advice about locks and quiet hours.
  5. Real-Postgres tests: a run interrupted halfway and run again, and a run against a held Job row.
- **Until then**, run it outside organization merges and at a quiet time, as the runbook says.

## Merge order now

Partner groups, J, F, S (new), E, then the walk. While a merge runs, a draft create, enable, conversion or switch anywhere in the same partner waits for it, because the slug lock is per partner.

## Checks

`main` moved once more just before the push. Its changes touch ticket search, the viewer and device lists, with no migration and none of the files changed here. Checks marked * ran before that merge.

| Check | Result |
|---|---|
| Integration*: partner export, partner API, flows, conversion, reconciler, org merge, tenant cascade, migrations | 99 files, 1031 passed |
| RLS coverage* | 117 passed |
| API unit*: reconciler, `services/flows`, flow routes, org merge, `routes/partnerApi`, migration suites | 148 files, 6807 passed |
| Web*: Jobs pages, conversion client, locales, mutation guard | 80 files, 1728 passed |
| Migrate an empty database, then `pnpm db:check-drift`* | no drift, 1568 files |
| `tsc` over the changed API files and their imports* | exit 0 |
| `pnpm pre-pr`* | 58 passed, 1 failed: API typecheck, out of memory. Web typecheck passed |
| Final tree, API: the changed files' unit suites | 8 files, 319 passed |
| Final tree, web: conversion and locales | 53 files, 1109 passed |

The migration keeps its name `2027-02-28-160000` and sorts after the newest on `main` (`2027-02-28-150000`).

## Not verified

- CI and Strix: not awaited.
- Full API typecheck: the source half completed, the test half ran out of memory with no type error printed. CI has to confirm it.
- The whole API unit and web suites and the other integration shards: CI.
- The changes of this round had no independent review.
- The new line on the Jobs page was checked with component tests, not in a browser. Its translations were not read by a native speaker.
- The re-encryption deadlock was found by reading, not reproduced.

## Decisions for the owner

1. Re-encryption in one transaction or per row, as above.
2. The limits: 2 seconds per lock in the reconciler, 5 seconds per lock and three busy Jobs in the bulk conversion. They are constants, not settings.
3. Three busy Jobs are counted over the whole request, not in a row, so the time spent waiting stays bounded.
4. Deferred flows are logged as a warning and are not sent to Sentry. A partner that stays busy for hours shows up only in the log.

## Posting

No write was refused. The pull request body is updated. `@strix-security review` is posted after the last push, again with a footer line that the posting tool adds.

No private note for the orchestrator.

## Every writer of `flows` and `flow_versions`

Found by searching Drizzle calls and raw SQL in `apps/api/src`, `ee`, `packages`, `apps/api/scripts` and the functions in all migrations, plus foreign-key actions and table-driven deletes and updates.

J = Job row, F = flow row, V = `flow_versions`, L = conversion ledger row, S = partner slug lock, E = partner-export locks (partner, then organizations ascending).

| Writer | Lock order | Export locks |
|---|---|---|
| `flows/service.ts` create draft | S, insert F, E | yes |
| `flows/service.ts` update draft | F, E, L | yes |
| `flows/service.ts` `attachFlowToChatSession` | F | no, column not exported |
| `flows/versions.ts` `enableFlow` | F, S, E, V | yes |
| `flows/versions.ts` `disableFlow` | F, E, then runs and intents | yes |
| `flows/versions.ts` `pauseFlow` (runner, reconciler) | F, E; one flow per transaction. From the reconciler each lock wait is limited to 2 s | yes |
| `flows/deleteDraft.ts` | F, E | yes |
| `flows/conversion/service.ts` create, and bulk | J, S, insert F, E, L; one Job per transaction. In the bulk each lock wait is limited to 5 s | yes |
| `flows/conversion/switch.ts` | J, F, L; with generated scripts S, then E through `scripts`, then F again; enable; J | yes |
| `flows/conversion/revert.ts` | J, F (lock only), L | through the Job update, after J and F |
| `jobs/flowRunReconciler.ts` drained, reverted flows | F, E; one flow per transaction, each lock wait limited to 2 s | yes |
| `encryptedColumnRegistry.ts` (`secrets:reencrypt --apply`) | J, E, more J, then F, all in one transaction | taken by the Job updates; the flow column is not exported |
| `jobs/flowScheduleTick.ts` schedule cursor | F | no, column not exported |
| `flows/webhook/secret.ts` rotate, carry over | F (the carry over runs inside the switch) | no, columns not exported |
| `flows/webhook/deliveries.ts` failure marker | F | no |
| `flows/budgets.ts` refusal marker | F | no |
| `orgMerge.ts`, `orgMergeCustomExecutors.ts`, registry walk (F and V) | partner groups, J, F, S, E, then the walk | yes, taken up front |
| `tenantCascade.ts` organization erasure (V, then F) and partner purge | one table per transaction: V, E; later F, E | yes |
| Foreign key: flow deleted | V cascades from F; the V trigger finds no flow | covered by the F trigger |
| Foreign key: organization or partner deleted | cascades to F and V; the erasure and the purge above empty both first | normally no rows left |
| Foreign key: user deleted | sets the user columns null; only the live publication's delegator is exported | yes, if that user enabled a live flow |
| Foreign key: AI session or managing agent deleted | F | no, columns not exported |
| Functions in other migrations | none writes either table. The device move updates tables that have `device_id`; these have none. `flow_versions_owner_guard` and `flow_versions_immutable_guard` only read | no |

Existing Job rows: apart from the re-encryption command, no writer was found that takes E first and an existing Job row second, which is what makes taking J first in the merge safe.
