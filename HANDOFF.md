# Handoff, round 2: PR #14944, flows export (#12444)

https://github.com/LanternOps/breeze/pull/14944, base `main`, head `ebea2f7b90`. Not merged, issue not closed.

## The review's findings

All four lock and conversion findings were right. Nothing is disputed.

| # | Finding | What changed | Seen red |
|---|---|---|---|
| 1 | Reconciler disabled up to 500 flows of any partner in one update | `disableDrainedRevertedFlows` picks candidates in one short transaction, then disables each in its own, checking again under the row lock that it is drained. A flow that fails is reported and counted (`disableFailures`), the others go on, and the pass ends red | Real Postgres: with one partner's export locks held, a write for another partner hit its lock timeout |
| 2 | Migration waited without a limit | `SET LOCAL lock_timeout = '5s'`; order is now `flows`, `flow_versions`, `organizations`, export state table; comment corrected | Real Postgres: with `flows` held, the file waited until the holder let go |
| 3 | One failed Job stopped the bulk conversion with a 500 | Caught per Job, counted under `failed` as `busy` (lost lock race) or `internal_error`, next Job runs, answer is 200. The page refreshes, says how many failed, and shows no success toast in that case. It also refreshes when the request itself fails | API unit and route, real Postgres (error raised on the second of three Jobs), web client and banner |
| 4 | Merge against a conversion that holds a Job row | `lockMergeJobAndFlowRows`: the losing organization's Jobs, then its flows, before the export locks | Real Postgres: `deadlock detected` |
| 5 | Docs | Row in `docs/integrations/partner-api.md`; three entries in `docs/release-notes/next-release-draft.md`: the export with the `configuration:read` line, the bulk result, the migration | Not a code change |

Also changed: the audit entry for a created conversion is now written after its transaction commits, like the switch's and the revert's. Otherwise a Job counted as failed at commit could have had a success entry.

## Migration: what an operator sees

- **Order.** No order matches every writer. A flow enable writes `flows` before the state table; a switch with generated scripts, and an organization merge, reach the state table before they update `flows`. Against those, one side can lose with a deadlock (40P01).
- **Limit hit.** The API stops during start with `canceling statement due to lock timeout` (55P03) after `[auto-migrate] Applying: 2027-02-28-160000-partner-export-flows.sql`. The file is one transaction, so nothing of it is kept, and the next start tries again.
- **Longest wait.** The limit is per table, so four waits of up to 5 seconds. `organizations` is held only while the state table is waited for.
- **Sorting.** It is still the newest file on `main`, and it sorts after the slots 100000, 120000, 140000 and 150000. The 150000 file has since landed on `main` and is merged here.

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
| `flows/versions.ts` `pauseFlow` (runner, reconciler) | F, E; one flow per transaction | yes |
| `flows/deleteDraft.ts` | F, E | yes |
| `flows/conversion/service.ts` create, and bulk | J, S, insert F, E, L; one Job per transaction | yes |
| `flows/conversion/switch.ts` | J, F, L; with generated scripts S, then E through `scripts`, then F again; enable; J | yes |
| `flows/conversion/revert.ts` | J, F (lock only), L | through the Job update, after J and F |
| `jobs/flowRunReconciler.ts` drained, reverted flows | F, E; one flow per transaction | yes |
| `jobs/flowScheduleTick.ts` schedule cursor | F | no, column not exported |
| `flows/webhook/secret.ts` rotate, carry over | F (the carry over runs inside the switch) | no, columns not exported |
| `flows/webhook/deliveries.ts` failure marker | F | no |
| `flows/budgets.ts` refusal marker | F | no |
| `orgMerge.ts`, `orgMergeCustomExecutors.ts`, registry walk (F and V) | partner groups, J, F, E, then the walk | yes, taken up front |
| `tenantCascade.ts` organization erasure (V, then F) and partner purge | one table per transaction: V, E; later F, E | yes |
| Foreign key: flow deleted | V cascades from F; the V trigger finds no flow | covered by the F trigger |
| Foreign key: organization or partner deleted | cascades to F and V; the erasure and the purge above empty both first | normally no rows left |
| Foreign key: user deleted | sets the user columns null; only the live publication's delegator is exported | yes, if that user enabled a live flow |
| Foreign key: AI session or managing agent deleted | F | no, columns not exported |
| Functions in other migrations | none writes either table. The device move updates tables that have `device_id`; these have none. `flow_versions_owner_guard` and `flow_versions_immutable_guard` only read | no |

Existing Job rows: no writer was found that takes E first and an existing Job row second, which is what makes taking J first in the merge safe.

## Checks

| Check | Result |
|---|---|
| Integration: partner export, partner API, flows, conversion, reconciler, org merge, tenant cascade, migrations | 99 files, 1028 passed |
| Same, on the final tree after the last merge of `main`: lock order, conversion, migration, export, org merge, tenant cascade | 13 files, 156 passed |
| RLS coverage | 117 passed |
| API unit, final tree: reconciler, conversion, org merge, migration locks and scope, `routes/partnerApi` | 41 files, 963 passed, 1 timed out |
| The timed-out file (`migrationRlsScope.test.ts`, a scan of all migrations with a 5 second limit) run alone | 25 passed |
| Web: Jobs pages, conversion client, locales, mutation guard | 80 files, 1727 passed |
| Migrate an empty database, then `pnpm db:check-drift`, final tree | no drift, 1568 files |
| `node --test .github/scripts/integration-suites.test.mjs`, final tree | 26 passed |
| `pnpm pre-pr`, before the last merge of `main` | 58 passed, 1 failed: API typecheck, out of memory. Web typecheck passed |
| `tsc` over the changed API files and their imports, before the last merge of `main` | exit 0 |

## Not verified

- CI and Strix: not awaited.
- Full API typecheck: the source half completed, the test half ran out of memory with no type error printed. CI has to confirm it.
- `pnpm pre-pr` and the typechecks were not run again after the last merge of `main`.
- The banner was checked with component tests, not in a browser.
- The whole API unit and web suites and the other integration shards: CI.
- The fixes of this round had no second independent review.
- Merge against erasure or purge of the same organization, and user deletion against a flow write: traced by reading, no interleaving test.

## Posting

- No write was refused. The pull request body is updated.
- `@strix-security review` is posted after the last push, but the posting tool added a footer line below it. If Strix needs the command to be the whole comment, post it again by hand.

## Decisions for the owner

1. `failed` in the bulk answer is an object of reason to count, like `skipped`.
2. The Jobs page now also refreshes when the bulk request fails, except on a 401, because some Jobs may already be converted.
3. `pauseFlow` and the reconciler still wait for a busy partner, one flow at a time, while holding nothing of any other partner. Later flows in that pass wait too.
4. `POST /flows/bulk` still runs inside a request transaction while each flow uses its own. Unchanged.
5. From round 1: the path is `/partner-api/flows`, like its siblings. Changing it after release breaks clients.
6. From round 1: the bulk conversion commits per Job, so a failure partway keeps the conversions already made. A second run skips them.
7. From round 1: a paused flow keeps `live`, with `status` `paused`. The pause reason and the slug are not exported.
8. From round 1: a delete has no tombstone; the organization's remaining flows are listed again, as for the sibling exports.

No private note for the orchestrator.
