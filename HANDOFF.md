# HANDOFF: #15835, network asset table policies

## Round 2

Tests only, one commit (`10d653802c`), one push. The migration, the docs and the product code are unchanged. `main` had not moved.

| Point | Result | Test |
|---|---|---|
| 1. Roles, command and kind after the conversion | Compared for every policy of every listed table, before and right after the forward conversion, on a fresh and on an upgraded database: unchanged. | `policyPredicateFreshDatabase`: "fresh / upgraded: the conversion keeps each policy's roles, command and kind, and per_row restores every policy byte for byte" |
| 2. Empty list of organizations | New caller "partner empty list": partner scope, a valid partner, an explicitly empty organization list. It reads and writes no organization row on any target. It reads and writes its own partner-wide `network_monitors` rows, the same in both forms. | `policyPredicateDifferential`: "reads and writes are identical in both policy forms for partner empty list", "partner empty list sees no organization row and every write of one is refused", "statements that read no column …", "each caller reads and writes the partner-wide rows of its own partner" |
| 3. The queued write has a limit | The write has a statement timeout of 5 s. The test names the pass's lock limit (`PASS_LOCK_TIMEOUT`, 250 ms) and compares it with every limit the procedure sets. | `policyPredicatePass`: "a write that queues behind the pass on … completes while the table is still held" (three tables) |

**Seen red.** Each mutation was temporary, inside the test's own database or rolled-back transaction, and is not committed:

- One DELETE policy (`sites`) converted `TO breeze_app` and put back `TO PUBLIC` by `per_row`: red at the new comparison.
- The pass's lock limit raised to 10 s: red at the named limit on all three tables. With that comparison taken out as well, the queued write is cancelled by its own timeout, red on all three.
- The three-argument helper letting an empty list through: the new caller's comparison is red.

**Checks**

| Check | Result |
|---|---|
| All 10 `policyPredicate*` files, PG16 | 258 passed |
| The three changed files, PG18 | 79 passed |
| `tsc` and `eslint` on the changed files | passed |
| `pnpm pre-pr` | 60 passed, 1 failed: the API typecheck ran out of memory again and is left to CI |

No second review round, as asked. Refused calls: none. `@strix-security review` was asked for again after the push. CI was neither started by hand nor waited for.

Everything below is from round 1.

> **`network_monitors`: part of its policies stays in the old form after the conversion.**
> The pass changes only the organization part of `network_monitors_isolation`, in USING and in WITH CHECK.
> These parts keep their old form:
> - in `network_monitors_isolation`: the direct `breeze_current_scope() = 'system'` test and `breeze_has_partner_access(partner_id)`;
> - the whole policy `network_monitors_partner_wide_select` (`org_id IS NULL AND partner_id = breeze_current_partner_id()`).
>
> As the brief asks, the procedure was not extended. Both forms return and accept the same rows (point 2).
> The other five tables have four policies each, and all of them are converted in full.

## State

Finished and waiting for merge. CI on the pull request and the Strix review had not reported when this was written.

- Pull request: #15840, https://github.com/LanternOps/breeze/pull/15840 (ready, base `main`)
- Work branch: `feature/15691-one-network-asset-list/wave-15835`, head `10d653802c` after round 2.
- Migration: `apps/api/migrations/2027-03-05-100000-policy-predicate-canary-tables-4.sql`

## Release note

Line for `docs/release-notes/next-release-draft.md` (that file and `CHANGELOG.md` were not touched):

> The row-security policies of the network asset tables (discovered assets, SNMP devices, network monitors, discovery jobs, discovery profiles and sites) evaluate the caller's tenant context once per statement. Which rows a caller can read or write does not change.
>
> **Operators:** nothing to do on a default installation; the start-up pass converts the tables. With `AUTO_MIGRATE=false`, run the `CALL` command from the upgrade notes once after the migrations, also if you ran it for an earlier release.

## The numbered points

Test files are in `apps/api/src/__tests__/integration/`.

| # | Result | Test |
|---|---|---|
| 1. Same rows in every scope, a control per clause | Holds for all six tables and nine callers. Each clause, made wrong on its own, is detected with the exact outcome expected. | `policyPredicateDifferential`: "reads and writes are identical in both policy forms for …", "the comparison detects each wrong clause of …", "statements that read no column reach exactly the caller's own rows" |
| 2. `network_monitors` partner-wide rows | Holds for the caller's own and another partner's rows, read and write. See the note at the top for the parts in the old form. | `policyPredicateDifferential`: "each caller reads and writes the partner-wide rows of its own partner"; exact policy text in `policyPredicateConvergence` |
| 3. Product statements | Same outcome in both forms: scan upsert, poll sent / succeeded / failed, check result, site move, asset delete, organization merge with deferred constraints, and the rows triggers write in other tables. | `policyPredicateDifferential`: "an organization merge moves one row of all six …", "the triggers of a site move and a delete …" |
| 4. Readers elsewhere | Same answer in both forms, no `42P17`. List below. | `policyPredicateDifferential`: "tables whose policies read snmp_devices or network_monitors …", "SECURITY DEFINER functions subject to row security …"; `policyPredicatePlanSweep` |
| 5. Table in use | `snmp_devices` (being written) and `sites` (being read) are skipped and converted at the next start; a write queued behind the pass completes. | `policyPredicatePass` |
| 6. `per_row` restores | Byte for byte for every policy of the six, on a fresh and on an upgraded database. | `policyPredicateFreshDatabase`: "fresh / upgraded: per_row restores every policy byte for byte"; also `policyPredicateRoundTrip`, `policyPredicateConvergence` |
| 7. Counts and lists | Updated to what is true. | `policyPredicateCanary`, `RoundTrip`, `Convergence`, `PlanSweep`, `FreshDatabase`; `src/db/autoMigrate.test.ts` |

In an organization merge, moving the site moves its assets through their foreign key, so the assets' own statement finds no row left. The test asserts this.

### What reads the six tables

From `pg_policies` and `pg_proc`. No view reads them.

**`sites`**
- Policies: none.
- Partner export functions: `breeze_partner_export_sites_insert`, `breeze_partner_export_sites_update`, `breeze_partner_export_touch_sites`, `breeze_partner_export_site_child_insert`, `breeze_partner_export_site_child_update`, `breeze_partner_export_guard_site_material_state`, `breeze_partner_export_assignment_orgs`.
- Configuration policy assignment functions: `breeze_validate_config_policy_assignment_target`, `breeze_revalidate_config_policy_assignment_targets`, `breeze_enforce_config_policy_assignment_integrity`, `breeze_serialize_config_policy_assignment_owner_updates`, `breeze_serialize_config_policy_assignment_owner_deletes`, `breeze_check_config_policy_assignment_owner_row`.
- Topology and network functions: `topology_capture_legacy_change`, `breeze_detach_topology_inventory_binding`, `breeze_learned_network_site_gated_check`, `breeze_site_network_required_check`.
- `breeze_valid_partner_service_principal_scopes` contains the word only.

**The others**
- `snmp_devices`: the four policies of `snmp_alert_thresholds`.
- `network_monitors`: the four policies of `network_monitor_alert_rules`, and `breeze_detach_topology_monitor_authority`, which also writes it.
- `discovered_assets`: `breeze_topology_monitor_site`. Also named in `topology_capture_projection`, `topology_validate_capture_event`, `breeze_topology_inventory_lifecycle` and `breeze_partner_export_site_child_delete`.

The functions that change the scope restore it.

## Checks

PG16 and PG18 are the PostgreSQL versions the suite ran on.

| Check | Result |
|---|---|
| All 10 `policyPredicate*` files, PG16 | 208 + 48 passed |
| Differential and Pass, PG18 | 72 passed |
| Convergence, Canary, FreshDatabase, RoundTrip, PG18 | 67 passed |
| PlanSweep, PG18 | 10 passed |
| `test:rls-coverage` with `DB_CONTEXTLESS_WRITE_STRICT=true`, PG16 and PG18 | 117 passed on each |
| `test:rls`, PG16 | 31 passed |
| Organization merge suites, 22 files, PG16 | 135 + 47 passed |
| Tenant cascade and `orgCascadeFk`, 9 files, PG16 | 62 passed |
| `tenant-export-policy`, `tenantExportErasure` and four policy files, PG16 | 167 passed |
| `orgAccessPredicateEquivalence`, PG16 (with Differential) and PG18 | passed |
| Discovery, SNMP, network monitor and site move suites | 198 passed on PG16, 172 on PG18 (two halves) |
| `vitest run contract` | 291 files, 9650 passed, 3 skipped |
| `autoMigrate.test.ts`, migration naming included | 117 passed |
| `pnpm db:check-drift` | no drift |
| `pnpm pre-pr` | 60 passed, 1 failed: the API typecheck ran out of memory |
| `tsc` on the changed test files and what they import | passed |

The tenancy, merge, cascade, export, discovery and contract suites ran before the review fixes. Those fixes changed only tests, docs and a comment in the migration. The `policyPredicate*` files, `autoMigrate.test.ts` and the drift check ran again after them. One type annotation in the differential file came after its last run.

### Seen red

- Before the migration, because the list lacked the six tables or the file did not exist: Canary, RoundTrip and Convergence 4 failed; Pass and FreshDatabase 8 failed; PlanSweep 1 failed; migration naming 1 failed.
- The differential suite calls the rewriter directly, so it does not depend on the migration and was green at its first run. It was proven by a mutation: with the wrong clause replaced by the right one, all 6 control tests failed. Repeated after the review fixes with the same result.
- `tsc` on the changed files found one type error in the differential test; fixed.

## Review

Review run: in-session reviewer subagent. One round, summary posted on the pull request. No finding against the migration. Every finding on tests and wording was fixed: the merge step's order and counts, a seeded monitoring policy for the asset triggers, exact outcomes for the controls, an owner-side row count, a probe for the `SECURITY DEFINER` test, statements closer to the product, a seeded export time, and the wording for network monitors.

## Deviations from the brief

- **Upgrade notes:** a new section "Unreleased: network asset tables join the row-security policy pass" instead of a longer v0.133.0 section, because v0.133.0 shipped with the shorter list. Rename the heading to the version at release, and the word "Unreleased" in the `DB_POLICY_STATEMENT_CONTEXT_DISABLED` row of `environment.mdx`.
- **Two helper files** split from the differential suite: `policyPredicateDifferentialModel.ts` and `policyPredicateNetworkTargets.ts`.
- **`apps/api/src/data/docsIndex.json`** also contains the docs text. It is generated by `scripts/build-docs-index.ts`; #14167 did not touch it and neither does this.
- **This branch** has the early "State" commit and a merge of the work branch besides this commit, because force-pushes are not allowed.

## Not verified

- The whole API typecheck: the source half passed, the test half ran out of memory and is left to CI.
- The full API and web unit suites and the full integration suite: left to CI.
- The pass on a production-sized database under real traffic.

## Refused calls

None.

## Decisions for the owner

- Whether the partner part of `network_monitors_isolation` and `network_monitors_partner_wide_select` should also change form. That needs an extension of the procedure and a change of its own. Until then they stay as they are.
