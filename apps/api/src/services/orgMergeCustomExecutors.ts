/**
 * Hand-written org-merge executors (org-lifecycle Wave 2, Task 3).
 *
 * The registry (`orgMergeRegistry.ts`) classifies seventeen tables as `custom`.
 * Four were custom from the start (`contacts`, `backup_configs`,
 * `audit_baselines`, `pax8_orders`); ten were reclassified by review, in the
 * first three groups below; `ai_agents` arrived with main's AI-agents work and
 * hits both of the last two at once; `automation_resource_bindings` was added
 * when Track A met the exhaustive mainline registry; `ticket_drafts` (P2-4,
 * #4191) arrived later and is its own, fourth group. Each entry's registry note is
 * this file's spec — read them together.
 *
 *   - spec compliance: `api_keys` and `enrollment_keys` must be REVOKED rather
 *     than repointed (controller ruling R2), which no generic policy expresses;
 *   - the generic dedupe DELETE would have DESTROYED something — cascading
 *     children, per-org access scoping, or an incident's case file:
 *     `fleet_findings`, `organization_users`, `incidents`;
 *   - the generic dedupe DELETE would have ABORTED THE MERGE with 23503,
 *     because the row it removes has non-deferrable NO ACTION / RESTRICT
 *     children: `discovered_assets`, `plugin_installations`,
 *     `playbook_definitions`, `pam_signer_groups`, `reports`. These re-home
 *     their children onto the survivor's equivalent row and then delete the
 *     duplicate; see `rehomeChildrenThenDelete`.
 *   - no dedupe was ever involved — a SIBLING table's own plain `repoint`
 *     drags a composite FK out from under the row: `ticket_drafts` has
 *     `ticket_drafts_ticket_org_fk (ticket_id, org_id) -> tickets(id,
 *     org_id)`, and `tickets` repoints unconditionally, so any loser-org
 *     draft left in place disagrees with its own ticket's new org_id the
 *     instant `tickets` moves. The fix is an unconditional DELETE of every
 *     loser-org row, not a collision-keyed one — see `resolveTicketDrafts`.
 *
 * Contract, deliberately narrow so the engine stays uniform:
 *   - every executor runs inside the engine's ONE Phase-B transaction
 *     (`db` here is the ambient transaction proxy — never opens its own);
 *   - authority-only and enrollment-only rows are explicitly retained by their
 *     policy; moved history severs all authority references;
 *   - `dropped` counts rows actually DELETEd, `moved` counts rows repointed,
 *     and `notes` carries anything an operator must see in the merge
 *     summary's `warnings` (demotions, deactivations, neutralizations and
 *     re-homings are not drops, but they are silent state changes, so they get
 *     surfaced);
 *   - executors run in the `move` phase unless they also appear in
 *     `CUSTOM_RESOLVE_EXECUTORS`, which is reserved for a table whose row
 *     must be gone BEFORE some other table's `move` half runs — a
 *     cascade-re-tenanted child racing its own parent's ON UPDATE CASCADE
 *     (`discovered_assets`, via `sites`), or a composite FK racing a
 *     SIBLING table's plain repoint (`ticket_drafts`, via `tickets`). Both
 *     reasons collapse to the same fix: run the DELETE in `resolve`, which
 *     completes for every table before `move` starts for any of them.
 *
 * NEVER add a DELETE to `contacts`, `backup_configs`, `audit_baselines`,
 * `fleet_findings`, `ai_agents` or `incidents`: their registry notes each
 * record the cascade, the credential material, the RESTRICT child or the case
 * file that a delete would take with it. `reports` deletes only the duplicate
 * DEFINITION, never a `report_runs` or `report_schedule_recipients` row — those
 * children are re-homed onto the surviving definition (after recipient
 * collisions are deduplicated).
 */
import type { FoldedAlertRule } from './foldedAlertRules';
import { foldedAlertRuleCount, mergeAlertRules, resolveAlertRules } from './orgMergeAlertRules';
import { autopayMergeExecutors } from './autopay/merge';
import { sql, type SQL } from 'drizzle-orm';
import * as dbModule from '../db';
import { extractRowCount } from '../db/rowCount';
import { buildRepoint, keyExpr } from './orgMergeExecutors';
import { expireEnrollmentCredentialsForOrgIds } from './enrollmentCredentialExpiry';
import { moveBindings, resolveBindingMerge } from './callerVerification/merge';
import { expireUnactuatedElevationRequests } from './pamDeviceMoveGuard';
import { learnedNetworkFoldDropCount, resolveLearnedNetworks } from './learnedNetworks/orgMerge';
import { WISP_PILOT_OP_KEY } from '@breeze/shared';

export interface MergeTableOutcome {
  moved: number;
  dropped: number;
  notes: string[];
  /** alert_rules only: recorded on the merge event for what follows after the commit. */
  foldedAlertRules?: FoldedAlertRule[];
}

export type CustomMergeExecutor = (loserOrgId: string, survivorOrgId: string) => Promise<MergeTableOutcome>;

async function run(statement: SQL): Promise<number> {
  return extractRowCount(await dbModule.db.execute(statement));
}

const uuid = (v: string) => sql`${v}::uuid`;

// ---------------------------------------------------------------------------
// Re-home-then-delete — the shared shape of the four executors that resolve a
// unique-key collision by DELETING the loser's duplicate.
//
// A dedupe DELETE is only safe when nothing references the row it removes.
// Four of the registry's former `repoint-dedupe` tables have inbound FKs that
// are neither CASCADE nor SET NULL, so the DELETE raises 23503 and aborts the
// WHOLE merge — and `SET CONSTRAINTS ALL DEFERRED` cannot save it, because none
// of those constraints is DEFERRABLE (verified against pg_constraint on a live
// database; the sweep is recorded in the task-8 report). The fix is uniform:
// point every child at the SURVIVOR's equivalent row first, then delete the
// now-unreferenced duplicate.
//
// The children are re-homed rather than deleted on purpose. `plugin_logs`,
// `playbook_executions` and the discovery children are history and live
// monitoring config; the survivor's row is the same thing under a different id,
// so following it forward loses nothing.
// ---------------------------------------------------------------------------

/** One inbound FK to re-point: `<table>.<column> -> <parent>.id`. */
interface ChildRef {
  table: string;
  column: string;
}

/**
 * Collision predicate between the survivor row (alias `s`) and the loser row
 * (alias `t`), built through the SAME `{col}` substitution the generic dedupe
 * builders use.
 *
 * Plain `=`, NOT the generic builder's `IS NOT DISTINCT FROM`. A btree unique
 * index treats NULLs as distinct, so two NULL-keyed rows never actually
 * collide; `IS NOT DISTINCT FROM` would call them a collision and delete a row
 * Postgres was perfectly happy to keep. Every key column used below is NOT NULL
 * anyway (`discovered_assets.ip_address`, `plugin_installations.catalog_id`,
 * `playbook_definitions.name`, `pam_signer_groups.name` — all verified), so
 * this is precision for the next table to join the list, not a behaviour change
 * for these four.
 */
function keyMatch(key: readonly string[]): SQL {
  return sql.join(key.map((k) => sql`${keyExpr(k, 's')} = ${keyExpr(k, 't')}`), sql` AND `);
}

/** `EXISTS (survivor row colliding with the outer loser row `t`)`. */
function collidesWithSurvivor(
  parent: string,
  key: readonly string[],
  survivor: string,
  whereBoth?: SQL,
): SQL {
  return sql`EXISTS (SELECT 1 FROM ${sql.identifier(parent)} s WHERE s.org_id = ${uuid(survivor)} AND ${keyMatch(key)}${whereBoth ? sql` AND ${whereBoth}` : sql``})`;
}

/**
 * Re-point every child FK off the loser's colliding rows and onto the survivor
 * row they collide with, then delete the duplicates. Returns the delete count
 * and the per-child re-home counts so the caller can surface both.
 *
 * Order is load-bearing: a delete before the last re-home is the 23503 this
 * whole helper exists to prevent.
 */
async function rehomeChildrenThenDelete(
  parent: string,
  key: readonly string[],
  children: readonly ChildRef[],
  loser: string,
  survivor: string,
  whereBoth?: SQL,
): Promise<{ dropped: number; rehomed: Array<{ table: string; count: number }> }> {
  const p = sql.identifier(parent);
  const rehomed: Array<{ table: string; count: number }> = [];

  for (const child of children) {
    const col = sql.identifier(child.column);
    const n = await run(sql`
      UPDATE ${sql.identifier(child.table)} AS c
         SET ${col} = s.id
        FROM ${p} t
        JOIN ${p} s ON s.org_id = ${uuid(survivor)} AND ${keyMatch(key)}${whereBoth ? sql` AND ${whereBoth}` : sql``}
       WHERE t.org_id = ${uuid(loser)}
         AND c.${col} = t.id`);
    if (n > 0) rehomed.push({ table: child.table, count: n });
  }

  const dropped = await run(sql`
    DELETE FROM ${p} t
     WHERE t.org_id = ${uuid(loser)}
       AND ${collidesWithSurvivor(parent, key, survivor, whereBoth)}`);

  return { dropped, rehomed };
}

/** Read-only `count(*)` mirror of `rehomeChildrenThenDelete`'s DELETE, for `previewOrgMerge`. */
function collidingRowCount(
  parent: string,
  key: readonly string[],
  whereBoth?: SQL,
): (loser: string, survivor: string) => SQL {
  return (loser, survivor) => sql`
    SELECT count(*)::int AS n FROM ${sql.identifier(parent)} t
     WHERE t.org_id = ${uuid(loser)}
       AND ${collidesWithSurvivor(parent, key, survivor, whereBoth)}`;
}

/** `network_monitors: 3, snmp_devices: 1` — stable order, for the summary note. */
function describeRehomed(rehomed: Array<{ table: string; count: number }>): string {
  return rehomed.map((r) => `${r.table}: ${r.count}`).join(', ');
}

// discovered_assets' dedupe key is `ip_address` (discovered_assets_org_ip_unique).
const DISCOVERED_ASSET_KEY = ['ip_address'] as const;
const DISCOVERED_ASSET_CHILDREN: readonly ChildRef[] = [
  { table: 'snmp_devices', column: 'asset_id' },
  { table: 'unifi_clients', column: 'discovered_asset_id' },
  { table: 'unifi_devices', column: 'discovered_asset_id' },
  { table: 'unifi_device_telemetry', column: 'discovered_asset_id' },
];

/**
 * discovered_assets, RESOLVE half. This is the ONLY custom executor that has
 * to run in the resolve phase, and it is not a style choice: `discovered_assets`
 * hangs off `sites` by `discovered_assets_site_org_fk (site_id, org_id) ->
 * sites(id, org_id) ON UPDATE CASCADE`. Postgres builds that action trigger
 * NON-deferrable, so the instant the walk repoints `sites` every asset under a
 * loser site is dragged into the survivor org — including the duplicate IP.
 * Resolving the collision from the `move` phase would therefore always be too
 * late, and the merge would die on 23505 (`discovered_assets_org_ip_unique`)
 * hundreds of tables earlier. See `MergePolicyPhase` in orgMerge.ts.
 */
const resolveDiscoveredAssets: CustomMergeExecutor = async (loser, survivor) => {
  // Same-IP collision is not same-site identity. Disable/detach before deleting
  // the source asset; retain monitor IDs, source-site history and canonical nodes.
  await dbModule.db.execute(sql`SELECT breeze_detach_topology_monitor_authority('asset',a.id,a.org_id,a.site_id,'asset_merge_collision')
    FROM discovered_assets a WHERE a.org_id=${uuid(loser)} AND EXISTS
    (SELECT 1 FROM discovered_assets b WHERE b.org_id=${uuid(survivor)} AND b.ip_address=a.ip_address)`);

  const { dropped, rehomed } = await rehomeChildrenThenDelete(
    'discovered_assets',
    DISCOVERED_ASSET_KEY,
    DISCOVERED_ASSET_CHILDREN,
    loser,
    survivor,
  );
  const notes: string[] = [];
  if (dropped > 0) {
    notes.push(
      `discovered_assets: dropped ${dropped} duplicate discovered asset from the merged-away org (the survivor already had the same IP)`
      + (rehomed.length > 0
        ? ` and re-homed its monitoring children onto the survivor's asset (${describeRehomed(rehomed)})`
        : ''),
    );
  }
  return { moved: 0, dropped, notes };
};

/** discovered_assets, MOVE half — whatever the resolve pass left behind. */
const moveDiscoveredAssets: CustomMergeExecutor = async (loser, survivor) => ({
  moved: await run(buildRepoint('discovered_assets', loser, survivor)),
  dropped: 0,
  notes: [],
});

/** learned_networks (#12369 W01a), MOVE half — every network the resolve fold kept under the loser. */
const moveLearnedNetworks: CustomMergeExecutor = async (loser, survivor) => ({
  moved: await run(buildRepoint('learned_networks', loser, survivor)),
  dropped: 0,
  notes: [],
});

// ---------------------------------------------------------------------------
// ticket_drafts (P2-4, #4191) — `ticket_drafts_ticket_org_fk (ticket_id,
// org_id) -> tickets(id, org_id)`. `tickets` is a plain `repoint`, running
// unconditionally in the `move` phase: `UPDATE tickets SET org_id =
// survivor WHERE org_id = loser`. A ticket_drafts row left under the loser
// org_id would disagree with its own (now-repointed) ticket the instant that
// UPDATE runs — this is NOT a dedupe collision (there is no unique key to
// collide on), it is every loser-org row, unconditionally.
//
// Must run in RESOLVE, same reason as `discovered_assets` above: the walk
// completes `resolve` for every table before starting `move` on any, so
// deleting here guarantees zero ticket_drafts rows remain under the loser
// org by the time `tickets`' `move` half fires, regardless of table order.
// See the registry's `ticket_drafts` note for the full FK-disagreement
// mechanics.
// ---------------------------------------------------------------------------
const resolveTicketDrafts: CustomMergeExecutor = async (loser) => {
  const dropped = await run(sql`DELETE FROM ticket_drafts WHERE org_id = ${uuid(loser)}`);
  return {
    moved: 0,
    dropped,
    notes: dropped > 0
      ? [
          `ticket_drafts: dropped ${dropped} pending AI draft(s) from the merged-away org — drafts are `
          + 'ephemeral AI-proposed replies/resolution notes awaiting human approval, not the durable '
          + 'ticket_comments record, and cannot be re-tenanted (their composite FK to tickets would '
          + "disagree with the ticket's new org_id the instant it repoints); re-run triage under the "
          + 'surviving organization to regenerate one',
        ]
      : [],
  };
};

// ---------------------------------------------------------------------------
// ai_operator_tasks — FENCE, then leave for erasure (#5205 W03, #5208).
//
// This executor deliberately DEVIATES from the "every executor leaves ZERO rows
// behind under the loser org" line in this file's header, and the deviation is
// the point. AI Operator task history is source-org history for exactly the
// reason ai_agent_runs is (owner decision 2026-08-23): a task's evidence — its
// runs, its intents, its device command — all stays with the loser, so
// repointing the task alone would split one remediation's story across two
// orgs. `ai_operator_tasks.org_id` also anchors four composite (x, org_id)
// FKs, so a bare repoint would 23503 regardless.
//
// So why is this `custom` rather than plain `leave-for-erasure`, like
// ai_operator_operations and ai_operator_task_outbox next to it in the
// registry? Because leaving the rows ALONE is not safe. `mergeAiAgents`
// repoints every loser-org `ai_agents` row to the survivor, and a task still in
// a live state holds a lease, a next_wake_at and an agent_id — it would keep
// coordinating under a dead tenant, against an agent that now belongs to
// someone else, and could dispatch a real device command while doing it. The
// fence stops new work: state -> 'stopping' (spec §6.1's "cancel, expiry,
// handoff, authority loss" edge), lease released, wake cancelled, and the
// reason recorded in the exportable `outcome_detail` text column.
//
// It runs in the RESOLVE phase, which is what makes "before ai_agents
// repoints" true. The walk order is the reverse topological cascade order —
// parents first — and `ai_agents` is a PARENT of `ai_operator_tasks`
// (tasks.agent_id -> ai_agents.id), so in the `move` phase ai_agents would run
// FIRST. Resolve completes for every table before move starts for any of them,
// which is the only ordering that gets the fence in ahead of the repoint.
//
// In-flight effects are deliberately NOT touched. 'stopping' is not terminal:
// spec §6.3 requires that a late device-command result still land on its
// operation row, and the reconciler settles the task afterwards. Terminalising
// here would hide an effect that is still running on a real machine.
// ---------------------------------------------------------------------------

/** Live task states — the ones the fence stops. Mirrors AI_OPERATOR_TASK_LIVE_STATES. */
const AI_OPERATOR_LIVE_TASK_STATES = sql`('queued', 'running', 'waiting', 'paused')`;

const fenceAiOperatorTasks: CustomMergeExecutor = async (loser) => {
  const fenced = await run(sql`
    UPDATE ai_operator_tasks
       SET state = 'stopping',
           lease_owner = NULL,
           lease_expires_at = NULL,
           next_wake_at = NULL,
           outcome_detail = left(
             coalesce(outcome_detail || E'\n', '')
             || 'Fenced by an organization merge: the owning organization was merged away, so the Operator stopped admitting new work on this task.',
             4000),
           updated_at = now()
     WHERE org_id = ${uuid(loser)}
       AND state IN ${AI_OPERATOR_LIVE_TASK_STATES}`);

  // Detach the device target and record the REAL reason, in the resolve phase,
  // BEFORE the move phase repoints `devices` to the survivor.
  //
  // Without this the reason is silently wrong. `devices` is a plain `repoint`
  // table, so the move phase runs `UPDATE devices SET org_id = <survivor>`,
  // which fires breeze_cascade_device_org_id() for every loser-org device —
  // and that trigger stamps `COALESCE(target_detached_reason, 'device_moved')`.
  // A merge-caused detachment would therefore be labelled `'device_moved'`,
  // and `'org_merged'` — a value the CHECK constraint and the TS union both
  // define — would never be written by any code path at all. Stamping here
  // first means the trigger's COALESCE preserves this reason instead.
  //
  // Deliberately NOT restricted to live states: a terminal task's device is
  // leaving the tenant for the same reason, and its evidence should say so.
  // Nulling `device_id` here also makes the trigger's own UPDATE a no-op, so
  // the two statements are convergent in either order.
  const detached = await run(sql`
    UPDATE ai_operator_tasks
       SET device_id = NULL,
           target_detached_at = COALESCE(target_detached_at, now()),
           target_detached_reason = COALESCE(target_detached_reason, 'org_merged'),
           updated_at = now()
     WHERE org_id = ${uuid(loser)}
       AND device_id IS NOT NULL`);

  // Recipe library E2 (#6167). THREE target pointers to sever, all in the
  // RESOLVE phase and all for the same reason the task's device detach above
  // is here: the move phase repoints `devices`, `tickets` and `contacts` to the
  // survivor while these targets stay with the loser. For contact_id that is
  // not merely untidy — ai_operator_task_targets_contact_org_fk is a COMPOSITE
  // (contact_id, org_id) FK, so a contact repointed to the survivor leaves the
  // pair unresolvable and the merge aborts at COMMIT with 23503.
  //
  // Deliberately NOT restricted to live tasks: a terminal task's target is
  // leaving the tenant too, and its evidence should say so. Stamping
  // 'org_merged' here first also means the device-move trigger's
  // COALESCE(detached_reason, 'device_moved') preserves the REAL reason when
  // `devices` repoints later in the move phase. All three pointers and the
  // stamp go in ONE statement: ai_operator_task_targets_one_pointer_chk
  // requires the stamp the moment the last pointer is null.
  const targetsDetached = await run(sql`
    UPDATE ai_operator_task_targets
       SET device_id = NULL,
           ticket_id = NULL,
           contact_id = NULL,
           detached_at = COALESCE(detached_at, now()),
           detached_reason = COALESCE(detached_reason, 'org_merged'),
           state = 'detached',
           updated_at = now()
     WHERE org_id = ${uuid(loser)}
       AND (device_id IS NOT NULL OR ticket_id IS NOT NULL OR contact_id IS NOT NULL)`);

  // The frozen provider identity survives — external_id and principal_label are
  // the evidence of WHO the task was about — but the connection pointers must
  // go: m365_connections repoint-dedupes to the survivor and
  // google_workspace_connections keeps the survivor's row, and both FKs here
  // are composite (connection_id, org_id).
  const accountsDetached = await run(sql`
    UPDATE ai_operator_task_target_accounts
       SET m365_connection_id = NULL,
           google_connection_id = NULL,
           updated_at = now()
     WHERE org_id = ${uuid(loser)}
       AND (m365_connection_id IS NOT NULL OR google_connection_id IS NOT NULL)`);

  // Human-work links (recipe library E3, #6168). Org merge re-points the loser
  // org's tickets — and therefore its checklist items — at the survivor, while
  // task and step `org_id` stay on the loser. E2 recorded the same finding for
  // contacts, and drew the same conclusion: the fence must detach in the
  // RESOLVE phase, before the move phase re-points anything, or the pointer
  // spans two orgs for as long as the fenced task exists. The link FK is plain
  // and single-column (migration 2026-10-26-170100 header note A), so nothing
  // would raise if this were missing — the statement IS the contract.
  //
  // One statement rather than a per-ticket loop through the request-path
  // helper: a merge can carry thousands of tickets, and the per-row event and
  // outbox writes are the point of the request path, not of a bulk merge. The
  // fence above already stops every one of these tasks from advancing, so the
  // wake the request path would enqueue would be a no-op here anyway. Only
  // UNSETTLED steps: a settled step's pointer is history and may stay.
  const humanWorkDetached = await run(sql`
    UPDATE ai_operator_task_steps
       SET checklist_item_id = NULL,
           updated_at = now()
     WHERE org_id = ${uuid(loser)}
       AND checklist_item_id IS NOT NULL
       AND settled_at IS NULL`);

  return {
    moved: 0,
    dropped: 0,
    notes: [
      ...(fenced > 0
        ? [
            `ai_operator_tasks: fenced ${fenced} live AI Operator task(s) from the merged-away org `
            + '(state -> stopping, lease released, scheduled wake cancelled) so nothing keeps executing '
            + 'under a dead tenant once its agents repoint to the survivor. The task records themselves '
            + 'are NOT re-tenanted — Operator history stays with the source org, same rule as agent runs, '
            + 'and is erased with the loser shell. Re-delegate the work under the surviving organization '
            + 'if it still needs doing.',
          ]
        : []),
      ...(detached > 0
        ? [
            `ai_operator_tasks: detached ${detached} AI Operator task(s) from their target device — the `
            + 'devices move to the surviving organization while the task history stays behind, so the '
            + 'task keeps its frozen target label as evidence but no longer points at the device.',
          ]
        : []),
      ...(targetsDetached > 0
        ? [
            `ai_operator_task_targets: detached ${targetsDetached} AI Operator task target(s) from their device, `
            + 'ticket or contact — those records move to the surviving organization while the task history '
            + 'stays behind, so each target keeps its frozen label as evidence but no longer points at a live record.',
          ]
        : []),
      ...(accountsDetached > 0
        ? [
            `ai_operator_task_target_accounts: cleared the provider connection pointer on ${accountsDetached} `
            + 'frozen account(s); the immutable external identifier and principal label are retained as '
            + 'evidence of who the task was about.',
          ]
        : []),
      ...(humanWorkDetached > 0
        ? [
            `ai_operator_task_steps: detached ${humanWorkDetached} live human-work step(s) from their ticket `
            + 'checklist item — the ticket moves to the surviving organization while the task history stays '
            + 'behind; the checklist item keeps its Operator provenance, and the fenced task will hand off '
            + 'rather than wait on a row in another organization.',
          ]
        : []),
    ],
  };
};

/**
 * ai_operator_tasks, MOVE half — a no-op. The resolve half above did the whole
 * disposition; the rows stay put on purpose (leave-for-erasure semantics),
 * which is why there is nothing left to do here.
 */
const moveAiOperatorTasks: CustomMergeExecutor = async () => ({ moved: 0, dropped: 0, notes: [] });

/**
 * ai_run_artifacts (execution-plane W01) — a SPLIT disposition, because the two
 * anchors a row can have move in opposite directions.
 *
 *   RUN-anchored (`run_id IS NOT NULL`): stays with the loser shell and is
 *     erased with it. `ai_agent_runs` is `leave-for-erasure` and its `org_id`
 *     is trigger-immutable, and this table's composite
 *     `(run_id, org_id) -> ai_agent_runs(id, org_id)` FK binds while `run_id`
 *     is set — so re-pointing one of these rows would 23503 at COMMIT even
 *     under SET CONSTRAINTS ALL DEFERRED. Run history does not follow a merge
 *     (2026-08-23 owner decision), and neither does its evidence.
 *
 *   SESSION-anchored (`run_id IS NULL`): REPOINTED to the survivor, because
 *     `ai_sessions` is itself in REPOINT_TABLES. Leaving these behind was the
 *     original W01 classification and it was wrong in both directions: the
 *     chat session moves to the survivor while its captured artifacts stay
 *     pinned to the loser's `org_id`, so RLS (which reads
 *     `ai_run_artifacts.org_id`, never the session's) hides them from the
 *     surviving org, and the loser shell's later erasure deletes the rows and
 *     their blobs out from under a session that is still live. The composite
 *     run FK is MATCH SIMPLE — unchecked while `run_id` is NULL — so these
 *     rows re-point with nothing to violate, and the table carries no unique
 *     constraint, so there is no collision to dedupe.
 */
const moveAiRunArtifacts: CustomMergeExecutor = async (loser, survivor) => {
  const moved = await run(sql`
    UPDATE ai_run_artifacts
       SET org_id = ${uuid(survivor)}
     WHERE org_id = ${uuid(loser)}
       AND run_id IS NULL`);

  return {
    moved,
    dropped: 0,
    notes: [
      `ai_run_artifacts: re-tenanted ${moved} chat-session artifact(s) to the surviving organization, `
      + 'following their ai_sessions rows. Run-anchored artifacts are NOT re-tenanted — agent-run '
      + 'evidence stays with the source org and is erased with its shell, same rule as the runs '
      + 'themselves. Download anything still needed before erasing the loser shell.',
    ],
  };
};

/**
 * script_executions, MOVE half (#5022 W01).
 *
 * One statement so the row is never briefly inconsistent: org_id advances to
 * the survivor and both AI origin pointers are severed together.
 *
 * Only `ai_agent_run_id` is genuinely at risk — `ai_sessions` is in
 * REPOINT_TABLES and follows the merge, while `ai_agent_runs` is
 * `leave-for-erasure` with a trigger-immutable org_id, so a repointed
 * execution would hold a pointer into the loser shell that is about to be
 * erased. `ai_session_id` is nulled anyway so merge and device move obey the
 * same single rule ("the fact survives, the pointer does not"); the asymmetry
 * is recorded here so a later reader does not "simplify" it away.
 *
 * `ai_initiator_kind` is RETAINED: the surviving org still gets to see that an
 * AI did this work.
 */
const moveScriptExecutionsDetachingAiOrigin: CustomMergeExecutor = async (loser, survivor) => {
  const moved = await run(sql`
    UPDATE script_executions
       SET org_id = ${uuid(survivor)},
           ai_session_id = NULL,
           ai_agent_run_id = NULL
     WHERE org_id = ${uuid(loser)}`);

  return {
    moved,
    dropped: 0,
    notes: [
      `script_executions: re-tenanted ${moved} execution(s) to the surviving organization and `
      + 'detached their AI origin pointers. The originating agent run stays with the source org '
      + 'and is erased with its shell, so the pointer would have crossed tenants; the '
      + 'ai_initiator_kind marker is kept.',
    ],
  };
};

/** ticket_drafts, MOVE half — a no-op: resolve already leaves zero rows behind. */
const moveTicketDrafts: CustomMergeExecutor = async () => ({ moved: 0, dropped: 0, notes: [] });
// ---------------------------------------------------------------------------
// m365 tenant sync snapshots (spec §3.5) — resolve-phase DELETE of every
// loser-org row.
//
// Two of these tables MUST be emptied in `resolve`, not `move`:
//   - m365_sync_state's (connection_id, org_id) FK targets m365_connections,
//     which is `repoint-dedupe` — the loser's connection MOVES to the survivor
//     org, and a state row left behind under the dead loser org violates the
//     deferred FK at COMMIT. Exactly the ticket_drafts/tickets shape above.
//   - m365_intune_devices's (breeze_device_id, org_id) FK targets `devices`,
//     which is a plain `repoint`. Same failure.
// The other three carry no composite FK, but share the disposition so the whole
// feature behaves as one unit and the preview reports it as one loss.
//
// Deleting is right, not merely convenient: every row is a re-derivable
// snapshot of a Microsoft tenant, keyed to a connection that may not survive
// the merge. The tick's reconciliation (spec §10) re-seeds sync state for
// whichever connection the survivor org ends up with and the next run
// repopulates. History (m365_secure_score_snapshots, m365_posture_rollups) is
// NOT here — it cannot be regenerated and is repoint-deduped instead.
const M365_SYNC_SNAPSHOT_TABLES = [
  'm365_sync_state',
  'm365_users',
  'm365_intune_devices',
  'm365_ca_policies',
  'm365_license_skus',
] as const;

const resolveM365SnapshotTable =
  (table: (typeof M365_SYNC_SNAPSHOT_TABLES)[number]): CustomMergeExecutor =>
  async (loser) => {
    const dropped = await run(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${uuid(loser)}`);
    return {
      moved: 0,
      dropped,
      notes: dropped > 0
        ? [
            `${table}: dropped ${dropped} M365 tenant-snapshot row(s) from the merged-away org — `
            + 'these are re-derivable Graph snapshots keyed to a connection that may not survive '
            + 'the merge, and cannot be re-tenanted (their composite FK would disagree with the '
            + "connection's or device's new org_id the instant it repoints); the sync ticker "
            + 're-seeds state for the surviving connection and the next run repopulates them',
          ]
        : [],
    };
  };

/** Move half: resolve already emptied the table, so there is nothing to move. */
const moveM365SnapshotTable: CustomMergeExecutor = async () => ({ moved: 0, dropped: 0, notes: [] });

// ---------------------------------------------------------------------------
// script_proposals — FENCE, then leave for erasure (AI script authoring W01b).
//
// Same deviation from "every executor leaves ZERO rows behind" as
// fenceAiOperatorTasks above, for the same reason: a proposal's evidence — its
// reviews, its intent, its execution — all stays with the loser, so repointing
// the proposal alone would split one incident's story across two orgs. Its
// org_id also anchors the composite (proposal_id, org_id) FK from
// script_proposal_reviews, so a bare repoint would 23503 regardless.
//
// Why `custom` rather than plain `leave-for-erasure`: leaving the rows alone is
// not safe. `devices` is a plain `repoint` table, so every target device moves
// to the survivor in the move phase — and a proposal still in a non-terminal
// state with `intent_id IS NULL` remains consumable by a run_script call, which
// would dispatch a real script to a device that now belongs to someone else,
// authorised by a tenant that no longer exists.
//
// It runs in the RESOLVE phase, which is what makes "before devices repoint"
// true: resolve completes for every table before move starts for any of them.
// ---------------------------------------------------------------------------

/** Non-terminal proposal states — the ones the fence stops. */
const SCRIPT_PROPOSAL_LIVE_STATUSES = sql`('proposed', 'reviewed', 'approved', 'changes_requested', 'review_failed')`;

const fenceScriptProposals: CustomMergeExecutor = async (loser) => {
  const fenced = await run(sql`
    UPDATE script_proposals
       SET status = 'expired',
           decision_note = left(
             coalesce(decision_note || E'\n', '')
             || 'Expired by an organization merge: the owning organization was merged away, so this proposal can no longer be run.',
             4000)
     WHERE org_id = ${uuid(loser)}
       AND status IN ${SCRIPT_PROPOSAL_LIVE_STATUSES}`);

  return {
    moved: 0,
    dropped: 0,
    notes: fenced > 0
      ? [
        `script_proposals: expired ${fenced} live AI script proposal(s) from the merged-away org so `
        + 'none can be dispatched to devices that now belong to the surviving organization. The '
        + 'proposal records themselves are NOT re-tenanted — proposal and review evidence stays with '
        + 'the source org and is erased with the loser shell. Re-propose under the surviving '
        + 'organization if the work still needs doing.',
      ]
      : [],
  };
};

/**
 * script_proposals, MOVE half — a no-op. The resolve half did the whole
 * disposition; the rows stay put on purpose (leave-for-erasure semantics).
 */
const moveScriptProposals: CustomMergeExecutor = async () => ({ moved: 0, dropped: 0, notes: [] });

// ---------------------------------------------------------------------------
// wisp_operation_promotions — REVOKE the survivor's, leave the loser's
// (#12956 W03a, plan D9).
//
// A promotion is earned on one org's own proven Wisp record. A merge changes
// the survivor's record (the loser's devices, and their history of attempts,
// arrive in it), so every unrevoked survivor promotion is revoked inside the
// merge transaction; re-promotion needs new credited evidence after the merge.
// The loser's rows are not touched: their org_id is trigger-immutable
// (wisp_operation_promotions_guard), and they are erased with the loser shell.
//
// It runs in the RESOLVE phase so the revocation is in place before any table
// moves. In system scope (how the merge's Phase B runs) the guard admits a
// revocation with revoked_via = 'org_merge', which is what this writes; it
// also admits an operator revoke there that names the person
// (revoked_via = 'operator' with revoked_by_user_id set). Only unrevoked rows
// are touched, so an operator's earlier revocation is left as it was.
//
// A grant in flight is revoked too. Before the UPDATE this takes the
// survivor's per-operation lock (`wisp-operation:<survivor>:<op>`) for every
// operation a promotion can name (the pilot only; the table's CHECK allows no
// other), the lock the promotion executor holds from before its eligibility
// read until its commit. A grant that has inserted but not committed finishes
// first, and the UPDATE (a new statement, so a new snapshot) then sees and
// revokes it; a grant that starts later waits for the merge to commit. Lock
// order: every holder of this lock (the executor, a Wisp attempt's terminal
// transition, the verdict, the acknowledgement, the stale-attempt reaper)
// takes it first in its transaction and then writes only rows of tables this
// merge leaves for erasure or does not reach before this point (action
// intents, evidence, fix watches, graduation, agent rows, audit, promotions),
// none of them a partner-export-locked table and none a row the merge has
// locked by now (the org rows are FOR NO KEY UPDATE, which their foreign-key
// KEY SHARE does not wait on; the locked devices are the loser's). So waiting
// here, while holding the merge's earlier locks, inverts no order.
//
// The reason is exported with the survivor's data, so it names neither org.
// ---------------------------------------------------------------------------
export const WISP_PROMOTABLE_OP_KEYS: readonly string[] = [WISP_PILOT_OP_KEY];

const WISP_MERGE_REVOKED_REASON =
  'Ended by an organization merge: another organization was merged into this one, so the record this promotion rested on changed.';

const revokeSurvivorWispPromotions: CustomMergeExecutor = async (_loser, survivor) => {
  // Loaded here, not at the top: the key builder's module pulls in the command
  // dispatch graph, which this module does not otherwise need (as the stale
  // Wisp reaper loads it).
  const { wispOperationLockKey } = await import('./wisp/effectIdentity');
  for (const opKey of WISP_PROMOTABLE_OP_KEYS) {
    await dbModule.db.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${wispOperationLockKey(survivor, opKey)}, 0))`,
    );
  }
  const revoked = await run(sql`
    UPDATE wisp_operation_promotions
       SET revoked_at = clock_timestamp(),
           revoked_via = 'org_merge',
           revoked_reason = ${WISP_MERGE_REVOKED_REASON}
     WHERE org_id = ${uuid(survivor)}
       AND revoked_at IS NULL`);

  return {
    moved: 0,
    dropped: 0,
    notes: revoked > 0
      ? [
        `wisp_operation_promotions: revoked ${revoked} Wisp promotion(s) of the surviving organization. `
        + 'A promotion rests on one organization\'s own record, and the merge changes that record; '
        + 'two people can promote again once Wisp has new proven results after the merge.',
      ]
      : [],
  };
};

/**
 * wisp_operation_promotions, MOVE half — a no-op. The resolve half revoked the
 * survivor's promotions; the loser's stay put and are erased with the loser.
 */
const moveWispOperationPromotions: CustomMergeExecutor = async () => ({ moved: 0, dropped: 0, notes: [] });

// ---------------------------------------------------------------------------
// diagnostic_access_grants — FENCE, then leave for erasure.
//
// A grant is one source-org administrator's approval of read-only file access
// on one device for one requester. `devices` repoints in the move phase and
// breeze_cascade_device_org_id() restamps every device_id+org_id table with it,
// grants included — so a live grant left alone would arrive in the survivor org
// still active and authorize reads there on an approval nobody in that org
// gave. Resolve phase therefore expires pending requests (and their approval
// fan-out rows) and revokes active grants before anything moves.
// ---------------------------------------------------------------------------
const fenceDiagnosticAccessGrants: CustomMergeExecutor = async (loser) => {
  await run(sql`
    UPDATE approval_requests
       SET status = 'expired', decided_at = now()
     WHERE status = 'pending'
       AND diagnostic_access_grant_id IN (
         SELECT id FROM diagnostic_access_grants
          WHERE org_id = ${uuid(loser)} AND status = 'pending_approval')`);
  const expired = await run(sql`
    UPDATE diagnostic_access_grants
       SET status = 'expired', updated_at = now()
     WHERE org_id = ${uuid(loser)}
       AND status = 'pending_approval'`);
  const revoked = await run(sql`
    UPDATE diagnostic_access_grants
       SET status = 'revoked', revoked_at = now(),
           revoke_reason = 'organization merged away', updated_at = now()
     WHERE org_id = ${uuid(loser)}
       AND status = 'active'`);
  return {
    moved: 0,
    dropped: 0,
    notes: expired + revoked > 0
      ? [
        `diagnostic_access_grants: revoked ${revoked} active grant(s) and expired ${expired} pending request(s) `
        + 'from the merged-away org. Their approvals were given by that org\'s administrators and do not '
        + 'carry over; request access again under the surviving organization if it is still needed.',
      ]
      : [],
  };
};

/** diagnostic_access_grants, MOVE half — a no-op; the resolve half did the disposition. */
const moveDiagnosticAccessGrants: CustomMergeExecutor = async () => ({ moved: 0, dropped: 0, notes: [] });

// ---------------------------------------------------------------------------
// elevation_requests — EXPIRE live un-actuated requests (OD4), then let the
// devices repoint carry the un-actuated ones (PAM ownership epochs W6, #8208,
// spec §8 merge row).
//
// Resolve: every pending/approved/auto_approved/actuating request of the loser
// that no pam_actuations row references is expired with reason
// ownership_changed — its approval was made under the loser's policy and must
// not authorize anything in the survivor (same reasoning as
// diagnostic_access_grants above).
//
// Move: nothing. When the walk repoints the loser's devices (cause org_merge,
// armed by executeOrgMerge), devices_restamp_unactuated_elevation_requests
// moves each device's un-actuated requests AND their elevation_audit rows into
// the survivor, and breeze_pam_chain_epoch_guard re-anchors them to the
// device's survivor epoch. Actuated requests (epoch-frozen evidence) and
// requests whose device had already left the loser stay behind with the loser
// shell, under an evidence hold (writeEvidenceHold). A plain repoint here
// would 42501 on an actuated row and 23514 on a left-behind one.
// ---------------------------------------------------------------------------
const resolveElevationRequests: CustomMergeExecutor = async (loser) => {
  const expired = await expireUnactuatedElevationRequests(dbModule.db, { orgId: loser });
  return {
    moved: 0,
    dropped: 0,
    notes: expired > 0
      ? [
        `elevation_requests: expired ${expired} pending or approved privileged-access request(s) of the merged-away `
        + 'org that never reached the device (reason ownership_changed). Their approvals were made under that '
        + 'org\'s policy and do not carry over; request elevation again under the surviving organization.',
      ]
      : [],
  };
};

/** elevation_requests, MOVE half — a no-op; the devices restamp trigger moves the un-actuated rows. */
const moveElevationRequests: CustomMergeExecutor = async () => ({ moved: 0, dropped: 0, notes: [] });

// ---------------------------------------------------------------------------
// plugin_installations — `plugin_installations_org_catalog_unique (org_id,
// catalog_id)`. `plugin_logs.installation_id` is NOT NULL with a NO ACTION FK,
// so the old dedupe DELETE aborted the merge for any plugin that had ever
// logged. The survivor's installation of the same catalog plugin is the same
// plugin, so its log history simply continues there.
// ---------------------------------------------------------------------------
const mergePluginInstallations: CustomMergeExecutor = async (loser, survivor) => {
  const { dropped, rehomed } = await rehomeChildrenThenDelete(
    'plugin_installations',
    ['catalog_id'],
    [{ table: 'plugin_logs', column: 'installation_id' }],
    loser,
    survivor,
  );
  const moved = await run(buildRepoint('plugin_installations', loser, survivor));
  return {
    moved,
    dropped,
    notes: dropped > 0
      ? [
        `plugin_installations: dropped ${dropped} duplicate plugin installation from the merged-away org (the survivor already had the same plugin installed)`
        + (rehomed.length > 0 ? ` and re-homed its log history onto the survivor's installation (${describeRehomed(rehomed)})` : '')
        + ' — the merged-away installation\'s own settings were discarded, so re-check the plugin configuration under the surviving organization',
      ]
      : [],
  };
};

// ---------------------------------------------------------------------------
// playbook_definitions — `playbook_definitions_scope_name_uniq
// (COALESCE(org_id, nil-uuid), lower(name))`. `playbook_executions.playbook_id`
// is NOT NULL with a NO ACTION FK (aborts the merge), and
// `remediation_suggestions.playbook_id` is ON DELETE SET NULL (silently breaks
// the link). Both are re-homed onto the survivor's same-named playbook, which
// keeps the execution history attached to something runnable.
// ---------------------------------------------------------------------------
const mergePlaybookDefinitions: CustomMergeExecutor = async (loser, survivor) => {
  const { dropped, rehomed } = await rehomeChildrenThenDelete(
    'playbook_definitions',
    ['lower({name})'],
    [
      { table: 'playbook_executions', column: 'playbook_id' },
      { table: 'remediation_suggestions', column: 'playbook_id' },
    ],
    loser,
    survivor,
  );
  const moved = await run(buildRepoint('playbook_definitions', loser, survivor));
  return {
    moved,
    dropped,
    notes: dropped > 0
      ? [
        `playbook_definitions: dropped ${dropped} duplicate playbook from the merged-away org whose name already existed under the survivor`
        + (rehomed.length > 0 ? ` and re-homed its history onto the survivor's playbook (${describeRehomed(rehomed)})` : '')
        + " — the survivor's STEPS are the ones that will run from now on; compare them if the two playbooks had diverged",
      ]
      : [],
  };
};

// ---------------------------------------------------------------------------
// custom_field_definitions — #3257 W02.
//
// The table gained `custom_field_definitions_org_key_uq (org_id, field_key)
// WHERE org_id IS NOT NULL` in 2026-10-10-100300, so the plain `repoint` it
// used to be now raises 23505 whenever the loser and the survivor both define
// the same key. For two orgs imported from one Datto tenant that is EVERY key,
// so this is not an edge case — it is the common case for exactly the customers
// #3257 exists to serve.
//
// The generic `repoint-dedupe` DELETE is not a safe substitute. It is safe
// TODAY only because nothing references a definition row; once
// device_custom_field_values lands (W05) its `definition_id` FK makes a blind
// dedupe DELETE cascade away every value stored under the dropped definition.
// Using `rehomeChildrenThenDelete` from day one means W05 adds one line to
// CUSTOM_FIELD_DEFINITION_CHILDREN instead of rewriting this executor under
// time pressure — which is the failure mode that produced the four executors
// this helper was extracted from.
//
// Dedupe key is `field_key` ALONE, matching the unique index. `type` is
// deliberately NOT part of the key: two same-keyed definitions of DIFFERENT
// types still collide in the index, so including type would leave the 23505 in
// place for precisely the divergent case the note below warns the operator
// about.
// ---------------------------------------------------------------------------

/**
 * Inbound FKs to re-point before the duplicate definition is deleted.
 *
 * `device_custom_field_values.definition_id` is registered here (#3257 W05).
 * `rehomeChildrenThenDelete` moves the loser's stored values onto the
 * survivor's identically-keyed definition BEFORE deleting the loser's
 * duplicate, because `definition_id` is `ON DELETE CASCADE` — a blind dedupe
 * DELETE of the loser's definition would destroy every stored value under it
 * instead of letting them survive under the survivor's definition.
 */
const CUSTOM_FIELD_DEFINITION_CHILDREN: readonly ChildRef[] = [
  { table: 'device_custom_field_values', column: 'definition_id' },
];

const mergeCustomFieldDefinitions: CustomMergeExecutor = async (loser, survivor) => {
  const { dropped, rehomed } = await rehomeChildrenThenDelete(
    'custom_field_definitions',
    ['field_key'],
    CUSTOM_FIELD_DEFINITION_CHILDREN,
    loser,
    survivor,
  );
  const moved = await run(buildRepoint('custom_field_definitions', loser, survivor));
  return {
    moved,
    dropped,
    notes: dropped > 0
      ? [
        `custom_field_definitions: dropped ${dropped} duplicate field definition from the merged-away org whose field_key already existed under the survivor`
        + (rehomed.length > 0 ? ` and re-homed its stored values onto the survivor's definition (${describeRehomed(rehomed)})` : '')
        + " — the survivor's TYPE and dropdown choices are now authoritative for that key; compare them if the two definitions had diverged",
      ]
      : [],
  };
};

// ---------------------------------------------------------------------------
// pam_signer_groups — `pam_signer_groups_org_id_name_unique (org_id, name)`.
// FOUND BY THE FINAL-REVIEW SWEEP, not by the earlier one: this table's inbound
// FK is `pam_rules.match_signer_group_id ON DELETE RESTRICT`, not NO ACTION.
// RESTRICT is if anything WORSE — it is checked immediately and cannot be
// deferred at all — so a partner with one PAM rule matching a signer group of a
// name that both orgs use could never merge those orgs.
// ---------------------------------------------------------------------------
const mergePamSignerGroups: CustomMergeExecutor = async (loser, survivor) => {
  const { dropped, rehomed } = await rehomeChildrenThenDelete(
    'pam_signer_groups',
    ['name'],
    [{ table: 'pam_rules', column: 'match_signer_group_id' }],
    loser,
    survivor,
  );
  const moved = await run(buildRepoint('pam_signer_groups', loser, survivor));
  return {
    moved,
    dropped,
    notes: dropped > 0
      ? [
        `pam_signer_groups: dropped ${dropped} duplicate signer group from the merged-away org whose name already existed under the survivor`
        + (rehomed.length > 0 ? ` and re-pointed its PAM rules at the survivor's group (${describeRehomed(rehomed)})` : '')
        + " — the survivor's CERTIFICATE/publisher list is now the one those rules match on; review it before relying on them",
      ]
      : [],
  };
};

// ---------------------------------------------------------------------------
// incidents — `incidents_source_ref_unique (org_id, source_type, source_ref)
// WHERE source_ref IS NOT NULL`. Unlike the four above, this one does NOT
// delete, and no amount of child re-homing would make deleting right: an
// incident is a case file, and `incident_actions` / `incident_evidence` are its
// response record, not derived rows that can be re-attached to somebody else's
// incident. Two orgs promoting the same EDR finding produced two genuinely
// different investigations.
//
// So the collision is neutralized instead, mirroring `fleet_findings`: NULLing
// `source_ref` removes the row from the PARTIAL index (verified nullable — the
// column has no NOT NULL and the index is `WHERE source_ref IS NOT NULL`) while
// the incident, its timeline and both children survive intact and re-tenant
// normally. The one thing that is genuinely lost is the EDR de-duplication
// hook: `routes/incidents.helpers.ts` uses (source_type, source_ref) in a NOT
// EXISTS to avoid re-promoting a finding, so the same finding could be promoted
// again later. The old value is therefore preserved verbatim in `summary` —
// the same "record it where a human will see it" move `audit_baselines` makes
// when it renames.
//
// Plain `=` on source_type, not IS NOT DISTINCT FROM: a NULL source_type never
// collides in the partial index, and clearing the source_ref of a row that was
// not actually colliding would destroy the de-dup hook for nothing.
// ---------------------------------------------------------------------------
const mergeIncidents: CustomMergeExecutor = async (loser, survivor) => {
  const neutralized = await run(sql`
    UPDATE incidents AS t
       SET source_ref = NULL,
           summary = COALESCE(t.summary || E'\n\n', '')
                     || 'Organization merge: this incident''s source reference ('
                     || t.source_type || ':' || t.source_ref
                     || ') was cleared because the surviving organization already had an incident for the same source finding.',
           updated_at = now()
     WHERE t.org_id = ${uuid(loser)}
       AND t.source_ref IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM incidents AS s
          WHERE s.org_id = ${uuid(survivor)}
            AND s.source_ref IS NOT NULL
            AND s.source_ref = t.source_ref
            AND s.source_type = t.source_type
       )`);
  const moved = await run(buildRepoint('incidents', loser, survivor));
  return {
    moved,
    dropped: 0,
    notes: neutralized > 0
      ? [
        `incidents: cleared the source reference on ${neutralized} incident from the merged-away org that duplicated a survivor incident (the incident, its actions and its evidence were all kept, and the old reference is recorded in the incident summary) — the same source finding could be promoted to a new incident again`,
      ]
      : [],
  };
};

// ---------------------------------------------------------------------------
// contacts — `contacts_org_primary_uniq ON contacts (org_id) WHERE is_primary
// AND site_id IS NULL`. Only the ORG-level primary can collide: the
// site-level twin is keyed on site_id alone, and sites move to the survivor
// keeping their ids, so no site-level pair can ever collide. Demote the
// loser's org-level primary, then repoint everything. Never delete — a
// contact is a real person with tickets, quotes and portal logins hanging
// off it.
// ---------------------------------------------------------------------------
const mergeContacts: CustomMergeExecutor = async (loser, survivor) => {
  const demoted = await run(sql`
    UPDATE contacts AS t
       SET is_primary = false, updated_at = now()
     WHERE t.org_id = ${uuid(loser)}
       AND t.is_primary
       AND t.site_id IS NULL
       AND EXISTS (
         SELECT 1 FROM contacts AS s
          WHERE s.org_id = ${uuid(survivor)} AND s.is_primary AND s.site_id IS NULL
       )`);
  const moved = await run(buildRepoint('contacts', loser, survivor));
  return {
    moved,
    dropped: 0,
    notes: demoted > 0
      ? [`contacts: demoted ${demoted} primary contact from the merged-away org — the survivor's existing primary contact was kept`]
      : [],
  };
};

// ---------------------------------------------------------------------------
// backup_configs — `backup_configs_org_default_uq ON backup_configs(org_id)
// WHERE is_default`. Clear the loser's default flag when the survivor
// already has one, then repoint. NEVER delete: the row carries org-owned
// storage credentials (provider_config) and backup_chains,
// backup_snapshots and restore_jobs all reference it.
//
// The clear runs in `resolve`: the engine moves this table together with the
// configuration policies that name it, before the walk's `move` pass
// (LINKED_POLICY_TABLES), and by then the index must have nothing to refuse.
// ---------------------------------------------------------------------------
const resolveBackupConfigs: CustomMergeExecutor = async (loser, survivor) => {
  const cleared = await run(sql`
    UPDATE backup_configs AS t
       SET is_default = false, updated_at = now()
     WHERE t.org_id = ${uuid(loser)}
       AND t.is_default
       AND EXISTS (
         SELECT 1 FROM backup_configs AS s WHERE s.org_id = ${uuid(survivor)} AND s.is_default
       )`);
  return {
    moved: 0,
    dropped: 0,
    notes: cleared > 0
      ? [`backup_configs: cleared the default flag on ${cleared} backup destination from the merged-away org (credentials kept) — the survivor's default destination was kept`]
      : [],
  };
};
const mergeBackupConfigs: CustomMergeExecutor = async (loser, survivor) =>
  ({ moved: await run(buildRepoint('backup_configs', loser, survivor)), dropped: 0, notes: [] });

// ---------------------------------------------------------------------------
// trust_pages — UNIQUE(org_id) and a page is an org's PUBLIC identity (spec
// trust-center §9 "Merge"). The loser's page is ALWAYS retired, even when the
// survivor has none: repointing would publish org A's history under org B's
// name. Children (snapshots, document links) are ON DELETE CASCADE. The
// survivor's last_evaluated_at is cleared so the next hourly refresh rebuilds
// its snapshot: its fleet just changed.
// ---------------------------------------------------------------------------
const mergeTrustPages: CustomMergeExecutor = async (loser, survivor) => {
  const dropped = await run(sql`DELETE FROM trust_pages WHERE org_id = ${uuid(loser)}`);
  await run(sql`UPDATE trust_pages SET last_evaluated_at = NULL, updated_at = now() WHERE org_id = ${uuid(survivor)}`);
  return {
    moved: 0,
    dropped,
    notes: dropped > 0
      ? [`trust_pages: retired the merged-away org's public trust page (${dropped}); its snapshots and document links were removed with it. The surviving page will be rebuilt on the next hourly refresh.`]
      : [],
  };
};

// ---------------------------------------------------------------------------
// audit_baselines — no unique index at all, but `auditBaselineJobs.ts` joins
// devices to baselines on (org_id, os_type) WHERE is_active, so two active
// baselines for one (org, os_type) would silently double-evaluate every
// device. Deactivate the loser's colliding actives, then repoint. NEVER
// delete: audit_baseline_results and audit_baseline_apply_approvals are both
// ON DELETE CASCADE off baseline_id.
// ---------------------------------------------------------------------------
const mergeAuditBaselines: CustomMergeExecutor = async (loser, survivor) => {
  const notes: string[] = [];

  // (a) One active baseline per (org, os_type). On droplets migrated before
  //     the 0001 squash this is a HARD constraint —
  //     `audit_baselines_one_active_per_org_os ON audit_baselines(org_id,
  //     os_type) WHERE is_active` from 0047-be21-audit-baselines.sql:91.
  //     On fresh databases it is only behavioural (autoMigrate marks 0002-0065
  //     applied without running them, and 0001-baseline.sql never recreates
  //     it), but the behaviour matters just as much: auditBaselineJobs.ts:62
  //     joins devices to baselines on (org_id, os_type) WHERE is_active, so two
  //     actives silently double-evaluate every device.
  const deactivated = await run(sql`
    UPDATE audit_baselines AS t
       SET is_active = false, updated_at = now()
     WHERE t.org_id = ${uuid(loser)}
       AND t.is_active
       AND EXISTS (
         SELECT 1 FROM audit_baselines AS s
          WHERE s.org_id = ${uuid(survivor)} AND s.is_active AND s.os_type = t.os_type
       )`);
  if (deactivated > 0) {
    notes.push(
      `audit_baselines: deactivated ${deactivated} baseline from the merged-away org that collided with an active survivor baseline for the same OS (history kept; re-activate manually if it was the one you wanted)`,
    );
  }

  // (b) `audit_baselines_org_name_os_profile_uniq ON audit_baselines(org_id,
  //     name, os_type, profile)` — same provenance as (a): present on
  //     pre-squash droplets, ABSENT on fresh databases. A merge that only ran
  //     step (a) would raise 23505 in production while passing every test on a
  //     fresh DB. Renaming is deterministic, fires only on an actual collision,
  //     and is a no-op where the index doesn't exist. `left(name, 182)` keeps
  //     the result inside varchar(200) (18 chars of suffix) so a long name
  //     can't turn this into a 22001.
  const renamed = await run(sql`
    UPDATE audit_baselines AS t
       SET name = left(t.name, 182) || ' (merged ' || left(${uuid(loser)}::text, 8) || ')',
           updated_at = now()
     WHERE t.org_id = ${uuid(loser)}
       AND EXISTS (
         SELECT 1 FROM audit_baselines AS s
          WHERE s.org_id = ${uuid(survivor)}
            AND s.name = t.name
            AND s.os_type = t.os_type
            AND s.profile = t.profile
       )`);
  if (renamed > 0) {
    notes.push(
      `audit_baselines: renamed ${renamed} baseline from the merged-away org whose name/OS/profile already existed under the survivor (suffixed with the merged org id)`,
    );
  }

  const moved = await run(buildRepoint('audit_baselines', loser, survivor));
  return { moved, dropped: 0, notes };
};

// ---------------------------------------------------------------------------
// service_deliverables — `service_deliverables_org_contract_name_uq (org_id,
// COALESCE(contract_id, nil), name)` (2026-10-15-170000, feature #5573). A
// repoint-dedupe DELETE would take the loser's `service_deliverable_occurrences`
// and `service_deliverable_evidence` with it (both ON DELETE CASCADE) — that is
// the delivered/waived history the customer portal shows, so it is never
// disposable. Rename on collision instead, the audit_baselines move: the
// suffix is deterministic, fires only on an actual collision, and
// `left(name, 182)` keeps the result inside varchar(200). Contracts keep their
// ids across a merge, so the collision key is evaluated on the pre-repoint
// contract_id and stays correct after the move.
// ---------------------------------------------------------------------------
const NIL_UUID = sql`'00000000-0000-0000-0000-000000000000'::uuid`;

const mergeServiceDeliverables: CustomMergeExecutor = async (loser, survivor) => {
  const renamed = await run(sql`
    UPDATE service_deliverables AS t
       SET name = left(t.name, 182) || ' (merged ' || left(${uuid(loser)}::text, 8) || ')',
           updated_at = now()
     WHERE t.org_id = ${uuid(loser)}
       AND EXISTS (
         SELECT 1 FROM service_deliverables AS s
          WHERE s.org_id = ${uuid(survivor)}
            AND s.name = t.name
            AND COALESCE(s.contract_id, ${NIL_UUID}) = COALESCE(t.contract_id, ${NIL_UUID})
       )`);
  const moved = await run(buildRepoint('service_deliverables', loser, survivor));
  return {
    moved,
    dropped: 0,
    notes: renamed > 0
      ? [
        `service_deliverables: renamed ${renamed} deliverable from the merged-away org whose name already existed under the survivor for the same contract (suffixed with the merged org id; occurrences and evidence kept)`,
      ]
      : [],
  };
};

// ---------------------------------------------------------------------------
// ticket_checklist_templates — `ticket_checklist_templates_org_name_uq
// (org_id, name) WHERE org_id IS NOT NULL` (2026-10-16-191300, spec #5783
// §4.2). A repoint-dedupe DELETE would be worse here than for a template set:
// a checklist template is LIVE-REFERENCED by
// service_deliverables.checklist_template_id and
// deliverable_template_items.checklist_template_id (#5783 W03), both ON DELETE
// SET NULL — so dropping a colliding loser would silently NULL those pointers
// and empty every future occurrence's checklist, with no error and no signal.
// Rename on collision instead, the service_deliverables move: the suffix is
// deterministic, fires only on an actual collision, and `left(name, 182)` keeps
// the result inside varchar(200).
//
// Partner-wide templates carry org_id NULL and are never merge participants;
// the partial index's own `WHERE org_id IS NOT NULL` is mirrored by both
// equality predicates below, which can never match a NULL org_id row.
// ---------------------------------------------------------------------------
const mergeTicketChecklistTemplates: CustomMergeExecutor = async (loser, survivor) => {
  const renamed = await run(sql`
    UPDATE ticket_checklist_templates AS t
       SET name = left(t.name, 182) || ' (merged ' || left(${uuid(loser)}::text, 8) || ')',
           updated_at = now()
     WHERE t.org_id = ${uuid(loser)}
       AND EXISTS (
         SELECT 1 FROM ticket_checklist_templates AS s
          WHERE s.org_id = ${uuid(survivor)}
            AND s.name = t.name
       )`);
  const moved = await run(buildRepoint('ticket_checklist_templates', loser, survivor));
  return {
    moved,
    dropped: 0,
    notes: renamed > 0
      ? [
        `ticket_checklist_templates: renamed ${renamed} checklist template from the merged-away org whose name already existed under the survivor (suffixed with the merged org id; nothing deleted, so no deliverable's checklist_template_id is orphaned)`,
      ]
      : [],
  };
};

// ---------------------------------------------------------------------------
// api_keys / enrollment_keys — the design doc is explicit that the loser's
// org-bound capabilities are "revoked, not repointed" (controller ruling R2).
// Repointing alone would hand the survivor a live credential that the merged
// org's contacts still hold. Both revoke through the table's ESTABLISHED
// mechanism, mirroring services/tenantLifecycle.ts, and both revoke BEFORE the
// repoint so the predicate can key on the loser's org_id and the SURVIVOR's own
// keys are never touched. Getting that order wrong would silently kill the
// surviving org's live credentials — the single most damaging mistake available
// in this file.
// ---------------------------------------------------------------------------
const mergeApiKeys: CustomMergeExecutor = async (loser, survivor) => {
  const revoked = await run(sql`
    UPDATE api_keys
       SET status = 'revoked', updated_at = now()
     WHERE org_id = ${uuid(loser)}
       AND status <> 'revoked'`);
  const moved = await run(buildRepoint('api_keys', loser, survivor));
  return {
    moved,
    dropped: 0,
    notes: revoked > 0
      ? [`api_keys: revoked ${revoked} API key belonging to the merged-away org — they are org-bound capabilities and do not transfer; re-issue under the surviving organization if any integration still needs them`]
      : [],
  };
};

const TOKEN_EXPIRY_NOTE = (n: number) =>
  `installer_bootstrap_tokens: expired ${n} installer token belonging to the merged-away org — an installer downloaded for it must not enroll devices into the survivor; download a new installer if needed`;

// enrollment_keys runs first in the walk (it is the parent table). It expires
// the loser's installer bootstrap tokens AND keys through the shared
// expireEnrollmentCredentialsForOrgIds, tokens first, under the same parent-key
// row lock an installer redemption holds, so a redemption in flight cannot
// commit a child key that this misses and the repoint below then moves into
// the survivor as a live key. The repoint runs after, so the predicate keys on
// the loser and the survivor's own credentials are never touched.
const mergeEnrollmentKeys: CustomMergeExecutor = async (loser, survivor) => {
  const { enrollmentKeysExpired, installerTokensExpired } = await expireEnrollmentCredentialsForOrgIds([loser]);
  const moved = await run(buildRepoint('enrollment_keys', loser, survivor));
  const notes: string[] = [];
  if (enrollmentKeysExpired > 0) {
    notes.push(`enrollment_keys: expired ${enrollmentKeysExpired} enrollment key belonging to the merged-away org — a still-valid key must not be able to enroll devices into the survivor; mint a new one if needed`);
  }
  if (installerTokensExpired > 0) notes.push(TOKEN_EXPIRY_NOTE(installerTokensExpired));
  return { moved, dropped: 0, notes };
};

// installer_bootstrap_tokens — the same rule as enrollment_keys, for the same
// reason. Redemption deliberately ignores the parent key's expiry and mints a
// fresh child key in the token's org_id, so a repointed live token would enroll
// devices into the survivor. mergeEnrollmentKeys has already expired the
// loser's tokens; this expiry is the backstop for one minted since, and it
// runs BEFORE the repoint, keyed on the loser. Every unexpired token goes,
// exhausted ones included: a cancelled install refunds a slot, which would
// reopen an exhausted token in the survivor. The new expiry is computed in SQL
// so the `expires_at > created_at` CHECK holds for a token minted moments ago.
const mergeInstallerBootstrapTokens: CustomMergeExecutor = async (loser, survivor) => {
  const expired = await run(sql`
    UPDATE installer_bootstrap_tokens
       SET expires_at = GREATEST(now(), created_at + interval '1 millisecond')
     WHERE org_id = ${uuid(loser)}
       AND expires_at > now()`);
  const moved = await run(buildRepoint('installer_bootstrap_tokens', loser, survivor));
  return {
    moved,
    dropped: 0,
    notes: expired > 0 ? [TOKEN_EXPIRY_NOTE(expired)] : [],
  };
};

// ---------------------------------------------------------------------------
// pax8_orders — `pax8_orders_one_mutable_direct_per_org_uq ON
// pax8_orders(partner_id, org_id) WHERE source = 'direct' AND status IN
// ('draft','awaiting_details')` (verified in
// migrations/2026-07-14-pax8-direct-draft-uniqueness.sql). At most one
// mutable direct order per customer, so a colliding loser draft must go.
// Deleting is safe here and only here: pax8_order_lines' composite FK is ON
// DELETE CASCADE and nothing else references pax8_orders. Quote-sourced
// orders are deliberately outside the index and always move.
// ---------------------------------------------------------------------------
const mergePax8Orders: CustomMergeExecutor = async (loser, survivor) => {
  const dropped = await run(sql`
    DELETE FROM pax8_orders AS t
     WHERE t.org_id = ${uuid(loser)}
       AND t.source = 'direct'
       AND t.status IN ('draft', 'awaiting_details')
       AND EXISTS (
         SELECT 1 FROM pax8_orders AS s
          WHERE s.org_id = ${uuid(survivor)}
            AND s.partner_id = t.partner_id
            AND s.source = 'direct'
            AND s.status IN ('draft', 'awaiting_details')
       )`);
  const moved = await run(buildRepoint('pax8_orders', loser, survivor));
  return {
    moved,
    dropped,
    notes: dropped > 0
      ? [`pax8_orders: discarded ${dropped} unsubmitted direct draft order from the merged-away org — the survivor already had a mutable draft`]
      : [],
  };
};

// ---------------------------------------------------------------------------
// fleet_findings — `fleet_findings_live_episode_uq ON fleet_findings(org_id,
// kind, semantic_key, algorithm_version) WHERE resolved_at IS NULL`. Resolve
// (never delete) the loser's colliding live episodes so they leave the
// partial index, then repoint everything. Deleting would cascade away
// fleet_remediation_runs (composite FK on (finding_id, org_id)) and
// fleet_finding_devices. Mirrors reconcile.ts's own resolution write shape.
// ---------------------------------------------------------------------------
const mergeFleetFindings: CustomMergeExecutor = async (loser, survivor) => {
  const resolved = await run(sql`
    UPDATE fleet_findings AS t
       SET status = 'resolved',
           resolved_at = now(),
           resolution_reason = 'org_merge',
           updated_at = now()
     WHERE t.org_id = ${uuid(loser)}
       AND t.resolved_at IS NULL
       AND EXISTS (
         SELECT 1 FROM fleet_findings AS s
          WHERE s.org_id = ${uuid(survivor)}
            AND s.resolved_at IS NULL
            AND s.kind = t.kind
            AND s.semantic_key = t.semantic_key
            AND s.algorithm_version = t.algorithm_version
       )`);
  const moved = await run(buildRepoint('fleet_findings', loser, survivor));
  return {
    moved,
    dropped: 0,
    notes: resolved > 0
      ? [`fleet_findings: auto-resolved ${resolved} live finding from the merged-away org that duplicated a survivor finding (remediation history kept)`]
      : [],
  };
};

// ---------------------------------------------------------------------------
// ai_agents — `ai_agents_org_kind_uq ON ai_agents(org_id, kind) WHERE
// disabled_at IS NULL`. Disable (never delete) the loser's colliding agents so
// they leave the partial index, then repoint everything.
//
// Deleting is not an option: ai_agent_runs.agent_id, ai_sessions.agent_id and
// automations.managed_by_agent_id are all ON DELETE RESTRICT, and the loser's
// runs are `leave-for-erasure` — they are still pointing at the row when the
// merge runs, so the DELETE would raise 23503 and abort the whole merge.
//
// The write mirrors agentService.disableAgent (`disabled_at`, `enabled=false`,
// `updated_at`) so a merge-disabled agent is indistinguishable from a
// hand-disabled one to every reader. `disabled_by` is deliberately left NULL:
// no user disabled it, the merge did, and the note below is what tells the
// operator. The partner-wide rows (org_id IS NULL) are out of merge scope
// entirely, so `ai_agents_partner_kind_uq` cannot collide.
//
// Task 17 (A2-7, #4192) — a repoint alone would hand the survivor org a
// `supervisedActionKeys` grant nobody on the survivor ever earned, while the
// evidence that justified it (`ai_agent_op_evidence`) stays behind on the dead
// loser shell (leave-for-erasure, `orgMergeRegistry.ts`). So every loser-org
// agent's `act_assets.supervisedActionKeys` is cleared to `[]` BEFORE the
// repoint — the survivor keeps the agent's configuration but must re-earn
// graduated authority under its own evidence. Scoped to `org_id = loser`
// only, never `org_id IS NULL`, so partner-wide rows are untouched.
// ---------------------------------------------------------------------------
const mergeAiAgents: CustomMergeExecutor = async (loser, survivor) => {
  const disabled = await run(sql`
    UPDATE ai_agents AS t
       SET disabled_at = now(),
           enabled = false,
           updated_at = now()
     WHERE t.org_id = ${uuid(loser)}
       AND t.disabled_at IS NULL
       AND EXISTS (
         SELECT 1 FROM ai_agents AS s
          WHERE s.org_id = ${uuid(survivor)}
            AND s.disabled_at IS NULL
            AND s.kind = t.kind
       )`);
  // Deliberately NOT scoped to `disabled_at IS NULL`: the disable-collision
  // UPDATE immediately above excludes any agent it just disabled (and any
  // agent disabled before the merge) from THIS statement if it were, and
  // `buildRepoint` below repoints every loser-org agent unconditionally
  // regardless of disabled_at — so a disabled agent's graduated keys would
  // otherwise ride into the survivor org untouched, evidence and all, while
  // the operator note above tells them to "re-enable it manually". Every
  // loser-org agent's keys must be cleared, disabled or not.
  const clearedKeys = await run(sql`
    UPDATE ai_agents
       SET act_assets = jsonb_set(coalesce(act_assets, '{}'::jsonb), '{supervisedActionKeys}', '[]'::jsonb),
           updated_at = now()
     WHERE org_id = ${uuid(loser)}
       AND jsonb_array_length(coalesce(act_assets -> 'supervisedActionKeys', '[]'::jsonb)) > 0`);
  const moved = await run(buildRepoint('ai_agents', loser, survivor));
  return {
    moved,
    dropped: 0,
    notes: [
      ...(disabled > 0
        ? [`ai_agents: disabled ${disabled} agent from the merged-away org that duplicated an active survivor agent of the same kind (configuration kept — re-enable it manually if it was the one you wanted)`]
        : []),
      ...(clearedKeys > 0
        ? [`ai_agents: cleared graduated supervised action keys on ${clearedKeys} agent(s) from the merged-away org — a survivor org must re-earn them (evidence is leave-for-erasure)`]
        : []),
    ],
  };
};

// ---------------------------------------------------------------------------
// organization_users — a membership row carries per-org access scoping in
// `site_ids` / `device_group_ids`. A plain dedupe DELETE would discard the
// loser row's grants outright, so union them into the surviving membership
// first, then delete the now-redundant loser row; loser rows for a user with
// NO survivor membership just repoint.
//
// Keyed on `user_id` ALONE, not (user_id, role_id). Keying on the pair would
// leave a user who holds different roles in the two orgs with BOTH membership
// rows under the survivor, and `permissions.ts` resolveOrgAxis selects the
// membership with `.limit(1)` and NO `ORDER BY` — so which role that user gets
// would be decided by Postgres's row order. A merge must not be able to
// produce a nondeterministic permission set.
//
// Role-conflict resolution (controller ruling): the SURVIVOR org's existing
// membership wins — its `role_id` is kept untouched and the loser's role is
// discarded. That is the conservative direction (the survivor is the org that
// continues to exist, and its role assignment was made deliberately), and
// every discarded role is named per-user in the merge summary so an admin can
// re-grant if the loser's role was the higher one.
//
// NULL semantics matter and are asymmetric: `permissions.ts:171` maps the
// column through `orgUser.siteIds || undefined`, and `siteAccessCheck`
// treats `undefined` as UNRESTRICTED while an empty array denies every
// site. So the union of "unrestricted" with anything is unrestricted (NULL),
// and the union of two lists is their distinct concatenation — never NULL by
// accident, hence the COALESCE around array_agg (which returns NULL, not
// '{}', over zero rows).
//
// If the survivor already had several membership rows for one user (there is
// no unique constraint, so it is representable), every one of them receives
// the union. That ambiguity pre-dates the merge; unioning into all of them is
// deterministic and monotone, and never shrinks anyone's access.
// ---------------------------------------------------------------------------
const arrayUnion = (column: 'site_ids' | 'device_group_ids', loser: string): SQL => {
  const col = sql.raw(column);
  return sql`CASE
      WHEN s.${col} IS NULL OR EXISTS (
        SELECT 1 FROM organization_users AS l
         WHERE l.org_id = ${uuid(loser)} AND l.user_id = s.user_id
           AND l.${col} IS NULL
      ) THEN NULL
      ELSE COALESCE((
        SELECT array_agg(DISTINCT u.x) FROM (
          SELECT x FROM unnest(s.${col}) AS su(x)
          UNION ALL
          SELECT lu.x
            FROM organization_users AS l, unnest(l.${col}) AS lu(x)
           WHERE l.org_id = ${uuid(loser)} AND l.user_id = s.user_id
        ) AS u(x)
      ), '{}'::uuid[])
    END`;
};

const mergeOrganizationUsers: CustomMergeExecutor = async (loser, survivor) => {
  // Collected BEFORE the delete, while both rows still exist. `roles` is a
  // parent of organization_users, so parents-first ordering has already
  // repointed the loser's role rows — their ids and names are unchanged, so
  // both sides still resolve.
  const conflicts = (await dbModule.db.execute(sql`
    SELECT DISTINCT
           u.email        AS email,
           lr.name        AS loser_role,
           sr.name        AS survivor_role
      FROM organization_users AS l
      JOIN organization_users AS s ON s.org_id = ${uuid(survivor)} AND s.user_id = l.user_id
      JOIN users AS u  ON u.id  = l.user_id
      LEFT JOIN roles AS lr ON lr.id = l.role_id
      LEFT JOIN roles AS sr ON sr.id = s.role_id
     WHERE l.org_id = ${uuid(loser)}
       AND l.role_id <> s.role_id
     ORDER BY 1, 2, 3`)) as unknown as Array<{
    email: string;
    loser_role: string | null;
    survivor_role: string | null;
  }>;

  const unioned = await run(sql`
    UPDATE organization_users AS s
       SET site_ids = ${arrayUnion('site_ids', loser)},
           device_group_ids = ${arrayUnion('device_group_ids', loser)}
     WHERE s.org_id = ${uuid(survivor)}
       AND EXISTS (
         SELECT 1 FROM organization_users AS l
          WHERE l.org_id = ${uuid(loser)} AND l.user_id = s.user_id
       )`);
  const dropped = await run(sql`
    DELETE FROM organization_users AS l
     WHERE l.org_id = ${uuid(loser)}
       AND EXISTS (
         SELECT 1 FROM organization_users AS s
          WHERE s.org_id = ${uuid(survivor)} AND s.user_id = l.user_id
       )`);
  const moved = await run(buildRepoint('organization_users', loser, survivor));

  const notes: string[] = [];
  if (dropped > 0) {
    notes.push(
      `organization_users: folded ${dropped} duplicate membership into ${unioned} existing survivor membership — site and device-group grants were unioned, not replaced`,
    );
  }
  for (const c of conflicts) {
    notes.push(
      `organization_users role conflict for ${c.email}: role '${c.loser_role ?? 'unknown'}' from the merged-away org was discarded, survivor role '${c.survivor_role ?? 'unknown'}' kept — re-grant manually if the discarded role was the broader one`,
    );
  }
  return { moved, dropped, notes };
};

// ---------------------------------------------------------------------------
// reports — three partial unique indexes can collide during an org merge:
// `reports_source_ai_agent_schedule_uniq (org_id,
// source_ai_agent_schedule_id) WHERE source_ai_agent_schedule_id IS NOT NULL`,
// `reports_portal_self_service_org_type_uniq (org_id, type) WHERE
// portal_self_service = true`, and `reports_ai_fleet_design_org_uniq (org_id)
// WHERE type = 'ai_fleet_design'` (Fleet Designer W01, #5651). The first is a
// partner-wide narrative definition; the second is the canonical
// customer-portal definition for each report type; the third is the one
// Fleet Design definition per org. A plain repoint collides on 23505 and
// aborts the merge.
//
// `report_runs.report_id` is ON DELETE CASCADE since migration
// 2026-10-27-130100 (it was a NOT NULL / NO ACTION FK before that), so a
// dedupe DELETE would silently cascade the loser's runs rather than raise
// 23503 — and the runs are the customer's generated report artifacts, so
// dropping them is not on the table. The survivor's definition for the same
// schedule is the same weekly narrative under a different id, so the loser's
// run history simply continues there. `ai_agent_runs.report_run_id` keeps
// pointing at the same report_runs rows, so run traces stay linked. (#4247
// deliberately did NOT add a same-org composite FK from ai_agent_runs to
// report_runs: ai_agent_runs is leave-for-erasure with a trigger-immutable
// org_id, while the runs it references are repointed to the survivor here —
// such an FK would fail every merge of an org with a narrative run.)
//
// The narrative key deliberately carries no keyWhere: `keyMatch` compares with a plain
// `=`, which is NULL-blind, so ordinary reports (NULL
// source_ai_agent_schedule_id) never match each other — exactly the semantics
// of the partial index it mirrors. The portal and fleet-design passes need an
// explicit predicate on both aliases because their keys (`type`) are always
// non-NULL.
//
// Two more references to the doomed definition must move with its runs (#7443),
// or the merge either aborts or silently loses service-delivery history:
//  - `service_deliverable_evidence.report_id`: a run cited as deliverable
//    evidence carries its definition id too, enforced by
//    sd_evidence_report_run_fk (report_run_id, report_id) -> report_runs(id,
//    report_id). Re-homing the run and re-pointing the evidence are separate
//    statements, so the pair is mismatched in between — legal only because
//    that FK is DEFERRABLE (2026-12-03-120200) and the merge runs under
//    SET CONSTRAINTS ALL DEFERRED. Left un-pointed, the evidence would be
//    CASCADE-deleted with the definition via sd_evidence_report_org_fk.
//  - `service_deliverables.auto_evidence_report_id`: the managed-evidence
//    binding (a portal self-service definition). Its FK is ON DELETE SET NULL
//    (referential actions fire immediately even when deferred), so a binding
//    left on the doomed definition would silently stop the deliverable
//    producing evidence.
// The re-pointed rows' org_id still names the loser here (parents-first:
// reports runs before the service_deliverable* repoints), so
// sd_evidence_report_org_fk (report_id, org_id) and
// service_deliverables_auto_report_org_fk (auto_evidence_report_id, org_id)
// are mismatched too until those repoints land; both are DEFERRABLE and pass
// at commit.
// ---------------------------------------------------------------------------
const REPORTS_KEY = ['source_ai_agent_schedule_id'] as const;
// Mirrors reports_portal_self_service_org_type_uniq (org_id, type)
// WHERE portal_self_service = true.
const PORTAL_REPORT_KEY = ['type'] as const;
const PORTAL_REPORT_WHERE_BOTH = sql`s.portal_self_service = true AND t.portal_self_service = true`;
// Mirrors reports_ai_fleet_design_org_uniq (org_id) WHERE type = 'ai_fleet_design'
// (Fleet Designer W01): one design definition per org, keyed on the type.
const FLEET_DESIGN_REPORT_KEY = ['type'] as const;
const FLEET_DESIGN_REPORT_WHERE_BOTH = sql`s.type = 'ai_fleet_design' AND t.type = 'ai_fleet_design'`;

/**
 * Every collision pass `mergeReports` runs. `mergeReports` iterates this list
 * and `CUSTOM_WOULD_DROP_COUNTS.reports` ORs over it, so the preview cannot
 * drift from what the executor deletes (#7615: Fleet Design was missing from
 * the preview). A new dedupe pass belongs here and nowhere else.
 */
const REPORT_DEDUPE_PASSES: ReadonlyArray<{
  name: 'narrative' | 'portal' | 'fleetDesign';
  key: readonly string[];
  whereBoth?: SQL;
}> = [
  { name: 'narrative', key: REPORTS_KEY },
  { name: 'portal', key: PORTAL_REPORT_KEY, whereBoth: PORTAL_REPORT_WHERE_BOTH },
  { name: 'fleetDesign', key: FLEET_DESIGN_REPORT_KEY, whereBoth: FLEET_DESIGN_REPORT_WHERE_BOTH },
];

async function rehomeReportChildrenThenDelete(
  loser: string,
  survivor: string,
  key: readonly string[],
  whereBoth?: SQL,
): Promise<{
  dropped: number;
  reportRunsRehomed: number;
  evidenceRehomed: number;
  autoEvidenceRebound: number;
  recipientsDeduplicated: number;
  recipientsRehomed: number;
}> {
  const reportRunsRehomed = await run(sql`
    UPDATE report_runs AS c
       SET report_id = s.id,
           -- #4247: the run's owner follows its new parent (composite
           -- report_runs_report_org_fk; deferred until commit anyway).
           org_id = s.org_id
      FROM reports t
      JOIN reports s
        ON s.org_id = ${uuid(survivor)}
       AND ${keyMatch(key)}${whereBoth ? sql` AND ${whereBoth}` : sql``}
     WHERE t.org_id = ${uuid(loser)}
       AND c.report_id = t.id`);

  const evidenceRehomed = await run(sql`
    UPDATE service_deliverable_evidence AS c
       SET report_id = s.id
      FROM reports t
      JOIN reports s
        ON s.org_id = ${uuid(survivor)}
       AND ${keyMatch(key)}${whereBoth ? sql` AND ${whereBoth}` : sql``}
     WHERE t.org_id = ${uuid(loser)}
       AND c.report_id = t.id`);

  const autoEvidenceRebound = await run(sql`
    UPDATE service_deliverables AS c
       SET auto_evidence_report_id = s.id
      FROM reports t
      JOIN reports s
        ON s.org_id = ${uuid(survivor)}
       AND ${keyMatch(key)}${whereBoth ? sql` AND ${whereBoth}` : sql``}
     WHERE t.org_id = ${uuid(loser)}
       AND c.auto_evidence_report_id = t.id`);

  const recipientsDeduplicated = await run(sql`
    DELETE FROM report_schedule_recipients AS c
     USING reports t
      JOIN reports s
        ON s.org_id = ${uuid(survivor)}
       AND ${keyMatch(key)}${whereBoth ? sql` AND ${whereBoth}` : sql``}
     WHERE t.org_id = ${uuid(loser)}
       AND c.report_id = t.id
       AND EXISTS (
         SELECT 1
           FROM report_schedule_recipients existing
          WHERE existing.report_id = s.id
            AND existing.contact_id = c.contact_id
       )`);

  const recipientsRehomed = await run(sql`
    UPDATE report_schedule_recipients AS c
       SET report_id = s.id
      FROM reports t
      JOIN reports s
        ON s.org_id = ${uuid(survivor)}
       AND ${keyMatch(key)}${whereBoth ? sql` AND ${whereBoth}` : sql``}
     WHERE t.org_id = ${uuid(loser)}
       AND c.report_id = t.id`);

  const dropped = await run(sql`
    DELETE FROM reports t
     WHERE t.org_id = ${uuid(loser)}
       AND ${collidesWithSurvivor(
         'reports',
         key,
         survivor,
         whereBoth,
       )}`);

  return {
    dropped,
    reportRunsRehomed,
    evidenceRehomed,
    autoEvidenceRebound,
    recipientsDeduplicated,
    recipientsRehomed,
  };
}

function rehomedChildrenSummary(pass: Awaited<ReturnType<typeof rehomeReportChildrenThenDelete>>): string {
  return `report_runs: ${pass.reportRunsRehomed}; service_deliverable_evidence: ${pass.evidenceRehomed} re-pointed;`
    + ` service_deliverables auto-evidence: ${pass.autoEvidenceRebound} re-bound;`
    + ` report_schedule_recipients: ${pass.recipientsDeduplicated} deduplicated, ${pass.recipientsRehomed} re-homed`;
}

// ---------------------------------------------------------------------------
// Multi-org report series W02: reports_series_active_child_uniq (org_id,
// series_id) WHERE series_id IS NOT NULL AND archived_at IS NULL collides when
// both orgs hold an active child of the same series. The survivor keeps its
// child. The loser's child is ARCHIVED in place — never deleted, and its runs
// are never re-homed. W02 chose this because a run may be deliverable
// evidence and sd_evidence_report_run_fk (report_run_id, report_id) ->
// report_runs(id, report_id) was then NOT deferrable, so moving a run aborted
// the merge with 23503. That FK is DEFERRABLE since 2026-12-03-120200 (#7443)
// and the dedupe passes below now re-home evidence-linked runs, but this pass
// keeps archive-in-place: this pass itself touches no run or evidence row.
// The archived child then repoints into the survivor org with its history
// intact (the generic repoint below). Its
// recipient overrides are unioned onto the survivor's child; a 'remove' on
// either side wins over an 'add'.
// ---------------------------------------------------------------------------
async function archiveCollidingSeriesChildren(
  loser: string,
  survivor: string,
): Promise<{ archived: number; removesPromoted: number; recipientsDeduplicated: number; recipientsRehomed: number }> {
  const twin = sql`s.org_id = ${uuid(survivor)}
       AND s.series_id = t.series_id
       AND s.archived_at IS NULL
       AND t.archived_at IS NULL`;

  const removesPromoted = await run(sql`
    UPDATE report_schedule_recipients AS existing
       SET mode = 'remove'
      FROM report_schedule_recipients c
      JOIN reports t ON t.id = c.report_id
      JOIN reports s ON ${twin}
     WHERE t.org_id = ${uuid(loser)}
       AND t.series_id IS NOT NULL
       AND c.mode = 'remove'
       AND existing.report_id = s.id
       AND existing.contact_id = c.contact_id
       AND existing.mode = 'add'`);

  const recipientsDeduplicated = await run(sql`
    DELETE FROM report_schedule_recipients AS c
     USING reports t
      JOIN reports s ON ${twin}
     WHERE t.org_id = ${uuid(loser)}
       AND t.series_id IS NOT NULL
       AND c.report_id = t.id
       AND EXISTS (
         SELECT 1 FROM report_schedule_recipients existing
          WHERE existing.report_id = s.id
            AND existing.contact_id = c.contact_id
       )`);

  const recipientsRehomed = await run(sql`
    UPDATE report_schedule_recipients AS c
       SET report_id = s.id
      FROM reports t
      JOIN reports s ON ${twin}
     WHERE t.org_id = ${uuid(loser)}
       AND t.series_id IS NOT NULL
       AND c.report_id = t.id`);

  const archived = await run(sql`
    UPDATE reports t
       SET archived_at = now(), updated_at = now()
      FROM reports s
     WHERE t.org_id = ${uuid(loser)}
       AND t.series_id IS NOT NULL
       AND ${twin}`);

  return { archived, removesPromoted, recipientsDeduplicated, recipientsRehomed };
}

const mergeReports: CustomMergeExecutor = async (loser, survivor) => {
  const series = await archiveCollidingSeriesChildren(loser, survivor);
  const passes = {} as Record<
    (typeof REPORT_DEDUPE_PASSES)[number]['name'],
    Awaited<ReturnType<typeof rehomeReportChildrenThenDelete>>
  >;
  for (const pass of REPORT_DEDUPE_PASSES) {
    passes[pass.name] = await rehomeReportChildrenThenDelete(loser, survivor, pass.key, pass.whereBoth);
  }
  const { narrative, portal, fleetDesign } = passes;
  const moved = await run(buildRepoint('reports', loser, survivor));
  const notes: string[] = [];
  if (narrative.dropped > 0) {
    notes.push(
      `reports: dropped ${narrative.dropped} duplicate AI narrative report definition from the merged-away org (the survivor already had one for the same schedule; the merged-away definition's own name/config/execution-scope fields were discarded — re-check the surviving definition)`
      + ` and re-homed its children onto the survivor's definition (${rehomedChildrenSummary(narrative)})`,
    );
  }
  if (portal.dropped > 0) {
    notes.push(
      `reports: dropped ${portal.dropped} duplicate portal self-service report definition from the merged-away org and re-homed its children onto the survivor's canonical definition (${rehomedChildrenSummary(portal)})`,
    );
  }
  if (fleetDesign.dropped > 0) {
    notes.push(
      `reports: dropped ${fleetDesign.dropped} duplicate Fleet Design report definition from the merged-away org and re-homed its children onto the survivor's definition (${rehomedChildrenSummary(fleetDesign)})`,
    );
  }
  if (series.archived > 0) {
    notes.push(
      `reports: archived ${series.archived} multi-org report child definition(s) of the merged-away org whose series already had an active child in the survivor; their run history stays attached to the archived rows (report_schedule_recipients: ${series.recipientsRehomed} override(s) moved to the survivor's child, ${series.recipientsDeduplicated} duplicate(s) dropped, ${series.removesPromoted} add→remove promotion(s))`,
    );
  }
  return {
    moved,
    dropped: narrative.dropped + portal.dropped + fleetDesign.dropped,
    notes,
  };
};

// ---------------------------------------------------------------------------
// automation_resource_bindings — the binding's org_id copies its parent
// automation owner, while expected_resource_org_id records the referenced
// resource owner observed at admission. Both must advance in the same merge
// transaction. Updating only org_id leaves an out-of-tenant expected owner and
// fails the deferred binding guard at commit; partner-owned and system
// references carry NULL here and are intentionally untouched.
// ---------------------------------------------------------------------------
const mergeAutomationResourceBindings: CustomMergeExecutor = async (loser, survivor) => ({
  moved: await run(sql`
    UPDATE automation_resource_bindings
       SET org_id = ${uuid(survivor)},
           expected_resource_org_id = CASE
             WHEN expected_resource_org_id = ${uuid(loser)} THEN ${uuid(survivor)}
             ELSE expected_resource_org_id
           END,
           updated_at = now()
     WHERE org_id = ${uuid(loser)}`),
  dropped: 0,
  notes: [],
});

// ---------------------------------------------------------------------------
// patch_install_outcomes — the evidence of automatic version holds. A hold
// limited to the loser follows it, or the moved devices would lose the hold and
// the survivor's next report would read as a second org's.
// patch_version_holds is keyed by partner, so this cannot collide.
// ---------------------------------------------------------------------------
const mergePatchInstallOutcomes: CustomMergeExecutor = async (loser, survivor) => {
  await run(sql`
    UPDATE patch_version_holds SET limited_to_org_id = ${uuid(survivor)}, updated_at = now()
     WHERE limited_to_org_id = ${uuid(loser)}`);
  return {
    moved: await run(sql`UPDATE patch_install_outcomes SET org_id = ${uuid(survivor)} WHERE org_id = ${uuid(loser)}`),
    dropped: 0,
    notes: [],
  };
};

// ---------------------------------------------------------------------------
// tool_sources / tool_source_tools — Tool catalog W01 (#5215 / #5216).
//
// `tool_sources_org_slug_uq (org_id, slug) WHERE org_id IS NOT NULL` lets two
// orgs each own a source with the same slug, so a plain repoint aborts the
// whole merge on 23505. Dropping the loser's registration instead would
// silently delete a working integration and every tool enabled on it, with no
// error and no signal (the same reasoning as ticket_checklist_templates), so
// this renames on collision.
//
// The suffix must itself satisfy `tool_sources_slug_chk`
// (^[a-z][a-z0-9]{1,23}$): no underscore, no hyphen, 24 chars max. Hence
// `left(slug, 20) || 'm' || <3 hex chars of the loser id>` — deterministic,
// in-grammar, and fired only on an actual collision.
//
// A renamed slug invalidates every child's `qualified_name` (`<slug>__<name>`,
// the name chat and MCP address the tool by), so the second statement rewrites
// them from the parent. A rewrite that would exceed varchar(64) is recorded
// the same way discovery records an unusable name — disabled, flagged for
// review, `last_error = 'name_not_addressable'` — rather than truncated into a
// name that no longer splits back to a real source.
// ---------------------------------------------------------------------------
/**
 * The in-grammar collision slug `mergeToolSources` gives a loser source. Shared
 * with `resolveFlows`, which must predict the rename to rewrite flow step tool
 * references before the move phase performs it.
 */
function toolSourceMergeSlugSql(slug: SQL, loser: string): SQL {
  return sql`left(${slug}, 20) || 'm' || substr(replace(${uuid(loser)}::text, '-', ''), 1, 3)`;
}

const mergeToolSources: CustomMergeExecutor = async (loser, survivor) => {
  const renamed = await run(sql`
    UPDATE tool_sources AS t
       SET slug = ${toolSourceMergeSlugSql(sql`t.slug`, loser)},
           updated_at = now()
     WHERE t.org_id = ${uuid(loser)}
       AND EXISTS (
         SELECT 1 FROM tool_sources AS s
          WHERE s.org_id = ${uuid(survivor)}
            AND s.slug = t.slug
       )`);
  await run(sql`
    UPDATE tool_source_tools AS t
       SET qualified_name = left(s.slug || '__' || t.name, 64),
           enabled = CASE WHEN length(s.slug || '__' || t.name) > 64 THEN false ELSE t.enabled END,
           review_needed = CASE WHEN length(s.slug || '__' || t.name) > 64 THEN true ELSE t.review_needed END,
           last_error = CASE WHEN length(s.slug || '__' || t.name) > 64 THEN 'name_not_addressable' ELSE t.last_error END,
           updated_at = now()
      FROM tool_sources AS s
     WHERE s.id = t.source_id
       AND t.org_id = ${uuid(loser)}
       AND t.qualified_name IS DISTINCT FROM s.slug || '__' || t.name`);
  const moved = await run(buildRepoint('tool_sources', loser, survivor));
  return {
    moved,
    dropped: 0,
    notes: renamed > 0
      ? [
        `tool_sources: renamed ${renamed} external tool source from the merged-away org whose slug already existed under the survivor (suffixed with the merged org id; nothing deleted, and every affected tool's qualified name was rewritten to match)`,
      ]
      : [],
  };
};

// The child owner is denormalised from the parent and kept in step by the
// DEFERRABLE INITIALLY IMMEDIATE trigger `tool_source_tools_owner_guard_trg`.
// The merge runs under SET CONSTRAINTS ALL DEFERRED, so parent and child may
// move in separate statements as long as both land in the same transaction.
const mergeToolSourceTools: CustomMergeExecutor = async (loser, survivor) => ({
  moved: await run(sql`
    UPDATE tool_source_tools
       SET org_id = ${uuid(survivor)},
           updated_at = now()
     WHERE org_id = ${uuid(loser)}`),
  dropped: 0,
  notes: [],
});

// ---------------------------------------------------------------------------
// flows — Tool Catalog W03 (#5215 / #5218).
//
// `flows_org_slug_uq (org_id, slug) WHERE org_id IS NOT NULL` lets two orgs
// each own a flow with the same slug, so a plain repoint aborts the merge on
// 23505 and a dedupe-DELETE would silently destroy a draft. The RESOLVE half
// renames a colliding loser flow `<slug>_m<n>` (length-aware, trailing `_`
// stripped so no `__` forms, retried until free against the survivor's flows,
// the survivor partner's partner-wide flows, and every other loser flow).
//
// It also rewrites step tool references (quorum risk 1): `mergeToolSources`
// renames a loser source whose slug collides with a survivor source, so a
// moved flow step `hudu__get_asset` would otherwise resolve to the
// SURVIVOR's different `hudu` integration. Resolve completes for every table
// before move starts for any, so the slugs read here are still the
// pre-rename ones and `toolSourceMergeSlugSql` predicts the new ones — no
// dependence on walk order. The MOVE half is a plain repoint; partner-wide
// rows (org_id NULL) are never merge participants.
//
// W04 (#5219 A3): the resolve half also pauses an enabled flow whose tools it
// rewrites (`org_merged`) and cancels the loser org's active runs
// (`cancelLoserFlowRuns`). Publications (`flow_versions`) are a plain
// REPOINT_TABLES entry and move with their flow in the move phase; the
// DEFERRED owner guard compares each publication with its flow at commit.
// ---------------------------------------------------------------------------
const FLOW_SLUG_MAX = 48;

/**
 * Rows out of a driver result. Deliberately NOT lenient (same rule as
 * db/rowCount.ts): degrading an unexpected shape to [] would make resolveFlows
 * skip the tool-reference rewrite silently.
 */
function resultRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const rows = (result as { rows?: unknown } | null)?.rows;
  if (Array.isArray(rows)) return rows as T[];
  throw new Error('[orgMerge] unexpected driver result shape (no rows array)');
}

/** `<base>_m<n>` within 48 chars; the cut base loses trailing `_` so no `__` forms. */
export function flowMergeSlugCandidate(slug: string, n: number): string {
  const suffix = `_m${n}`;
  const base = slug.slice(0, FLOW_SLUG_MAX - suffix.length).replace(/_+$/, '');
  return `${base}${suffix}`;
}

/** Rewrites `<old>__<name>` step tools per the source rename map; null when unchanged. */
export function rewriteFlowStepTools(
  definition: unknown,
  renames: ReadonlyMap<string, string>,
): Record<string, unknown> | null {
  if (renames.size === 0 || !definition || typeof definition !== 'object' || Array.isArray(definition)) return null;
  const doc = definition as Record<string, unknown>;
  if (!Array.isArray(doc.steps)) return null;
  let changed = false;
  const steps = doc.steps.map((step) => {
    if (!step || typeof step !== 'object') return step;
    const tool = (step as { tool?: unknown }).tool;
    if (typeof tool !== 'string') return step;
    const sep = tool.indexOf('__');
    if (sep <= 0) return step;
    const next = renames.get(tool.slice(0, sep));
    if (!next) return step;
    changed = true;
    return { ...(step as Record<string, unknown>), tool: `${next}${tool.slice(sep)}` };
  });
  return changed ? { ...doc, steps } : null;
}

/**
 * Cancels the loser org's active flow runs (Tool Catalog W04, #5219 A3).
 *
 * Runs are `leave-for-erasure` (`flow_runs.org_id` is trigger-immutable), so
 * they stay on the loser shell; this only stops them. It covers every run
 * executing in the loser org — runs of the loser's own flows AND of the
 * partner's partner-wide flows — so it does not depend on the loser owning a
 * flow.
 *
 * Same rule as `cancelFlowRun` / `disableFlow`: `cancel_requested_at` is set
 * first, on every active run. Then a parked run (`queued`, `waiting`,
 * `awaiting_approval`) that no slice holds a live lease on ends `cancelled`
 * (`org_merged`) at once, clearing `wake_at` and the lease as the
 * `flow_runs_waiting_chk` / `flow_runs_lease_pair_chk` CHECKs require, and its
 * `awaiting_approval` step is closed with it. A `running` run, or a parked run
 * a resuming slice currently leases, is never written `cancelled` here: the
 * slice owns it and stops at its next `cancel_requested_at` check. The pending
 * intents of a cancelled run stay with the loser (action_intents is
 * leave-for-erasure) — a later approval hits the dispatch claim's
 * `run_terminal`.
 */
async function cancelLoserFlowRuns(loser: string): Promise<string[]> {
  const active = await run(sql`
    UPDATE flow_runs
       SET cancel_requested_at = COALESCE(cancel_requested_at, now()),
           updated_at = now()
     WHERE org_id = ${uuid(loser)}
       AND status IN ('queued', 'running', 'waiting', 'awaiting_approval')`);
  const [cancelledRow] = resultRows<{ n: number | string }>(
    await dbModule.db.execute(sql`
      WITH cancelled AS (
        UPDATE flow_runs
           SET status = 'cancelled',
               error_code = 'org_merged',
               error = 'The organization this run executed in was merged into another organization.',
               cancel_requested_at = COALESCE(cancel_requested_at, now()),
               finished_at = now(),
               wake_at = NULL,
               lease_token = NULL,
               lease_expires_at = NULL,
               updated_at = now()
         WHERE org_id = ${uuid(loser)}
           AND status IN ('queued', 'waiting', 'awaiting_approval')
           AND (lease_expires_at IS NULL OR lease_expires_at <= now())
        RETURNING id, org_id
      ), closed_steps AS (
        UPDATE flow_run_steps AS s
           SET status = 'cancelled',
               error_code = 'cancelled',
               finished_at = now()
          FROM cancelled AS c
         WHERE s.run_id = c.id
           AND s.org_id = c.org_id
           AND s.status = 'awaiting_approval'
        RETURNING s.id
      )
      SELECT (SELECT count(*) FROM cancelled)::int AS n`),
  );
  const cancelled = Number(cancelledRow?.n ?? 0);
  const stillRunning = active - cancelled;
  const notes: string[] = [];
  if (cancelled > 0) {
    notes.push(`flows: cancelled ${cancelled} parked run(s) in the merged-away org (error_code org_merged); their history and any pending approvals stay with that org`);
  }
  if (stillRunning > 0) {
    notes.push(`flows: ${stillRunning} running run(s) in the merged-away org (including any parked run a worker slice currently holds) were asked to cancel and stop at their next checkpoint`);
  }
  return notes;
}

const resolveFlows: CustomMergeExecutor = async (loser, survivor) => {
  const runNotes = await cancelLoserFlowRuns(loser);

  const loserFlows = resultRows<{ id: string; slug: string; status: string; definition: unknown }>(
    await dbModule.db.execute(sql`
      SELECT id, slug, status, definition FROM flows
       WHERE org_id = ${uuid(loser)}
       ORDER BY created_at, id
         FOR UPDATE`),
  );
  if (loserFlows.length === 0) return { moved: 0, dropped: 0, notes: runNotes };

  const takenRows = resultRows<{ slug: string }>(
    await dbModule.db.execute(sql`
      SELECT f.slug FROM flows AS f
       WHERE f.org_id = ${uuid(survivor)}
          OR (f.org_id IS NULL AND f.partner_id = (SELECT o.partner_id FROM organizations AS o WHERE o.id = ${uuid(survivor)}))`),
  );
  const survivorSlugs = new Set(takenRows.map((r) => r.slug));
  const taken = new Set<string>([...survivorSlugs, ...loserFlows.map((f) => f.slug)]);

  const renameRows = resultRows<{ old_slug: string; new_slug: string }>(
    await dbModule.db.execute(sql`
      SELECT t.slug AS old_slug, ${toolSourceMergeSlugSql(sql`t.slug`, loser)} AS new_slug
        FROM tool_sources AS t
       WHERE t.org_id = ${uuid(loser)}
         AND EXISTS (SELECT 1 FROM tool_sources AS s WHERE s.org_id = ${uuid(survivor)} AND s.slug = t.slug)`),
  );
  const sourceRenames = new Map(renameRows.map((r) => [r.old_slug, r.new_slug]));

  let renamed = 0;
  let rewritten = 0;
  let paused = 0;
  for (const flow of loserFlows) {
    let slug = flow.slug;
    if (survivorSlugs.has(flow.slug)) {
      let n = 1;
      let candidate = flowMergeSlugCandidate(flow.slug, n);
      while (taken.has(candidate)) candidate = flowMergeSlugCandidate(flow.slug, ++n);
      taken.add(candidate);
      slug = candidate;
      renamed += 1;
    }
    const nextDefinition = rewriteFlowStepTools(flow.definition, sourceRenames);
    if (slug === flow.slug && !nextDefinition) continue;
    if (nextDefinition) rewritten += 1;
    // An ENABLED flow whose step tools were rewritten no longer matches its
    // live publication (flow_versions still names the old qualified tool), so
    // it pauses org_merged in this same statement and must be re-enabled —
    // which publishes a new row. It keeps enabled_publication_seq
    // (flows_enabled_publication_chk pairs paused with a publication). Only
    // `enabled` pauses: a draft cannot be paused (no publication), and an
    // already paused or disabled flow needs a re-enable anyway. The row is
    // locked FOR UPDATE above, so the status read is current.
    const pause = nextDefinition !== null && flow.status === 'enabled';
    if (pause) paused += 1;
    await run(sql`
      UPDATE flows
         SET slug = ${slug},
             definition = ${nextDefinition ? sql`${JSON.stringify(nextDefinition)}::jsonb` : sql`definition`},
             definition_version = definition_version + ${nextDefinition ? sql.raw('1') : sql.raw('0')},${pause ? sql.raw(`
             status = 'paused',
             paused_reason = 'org_merged',`) : sql.raw('')}
             updated_at = GREATEST(now(), webhook_secret_rotated_at + interval '1 millisecond')
       WHERE id = ${flow.id}::uuid`);
    // updated_at is set strictly after the webhook secret's rotated_at: a
    // definition rewrite must never look like "no edit since the mint" (#10270,
    // flows/versions.ts webhookSecretSurvivesEnable). GREATEST ignores the NULL.
  }

  const notes: string[] = [...runNotes];
  if (renamed > 0) {
    notes.push(`flows: renamed ${renamed} flow(s) from the merged-away org whose slug already existed under the survivor (suffixed _m<n>; nothing deleted)`);
  }
  if (rewritten > 0) {
    notes.push(`flows: rewrote step tool references in ${rewritten} flow(s) to follow renamed external tool sources`);
  }
  if (paused > 0) {
    notes.push(`flows: paused ${paused} enabled flow(s) whose step tool references were rewritten (paused_reason org_merged); re-enable each to publish the rewritten definition`);
  }
  return { moved: 0, dropped: 0, notes };
};

const mergeFlows: CustomMergeExecutor = async (loser, survivor) => ({
  moved: await run(buildRepoint('flows', loser, survivor)),
  dropped: 0,
  notes: [],
});

/**
 * The `move`-phase half of every `custom` table (which, for all but one of
 * them, is the whole executor).
 */
export const CUSTOM_EXECUTORS: Readonly<Record<string, CustomMergeExecutor>> = {
  ...autopayMergeExecutors,
  caller_verification_subject_bindings: moveBindings,
  automation_resource_bindings: mergeAutomationResourceBindings,
  patch_install_outcomes: mergePatchInstallOutcomes,
  tool_sources: mergeToolSources,
  tool_source_tools: mergeToolSourceTools,
  flows: mergeFlows,
  contacts: mergeContacts,
  alert_rules: mergeAlertRules,
  backup_configs: mergeBackupConfigs,
  trust_pages: mergeTrustPages,
  audit_baselines: mergeAuditBaselines,
  service_deliverables: mergeServiceDeliverables,
  ticket_checklist_templates: mergeTicketChecklistTemplates,
  pax8_orders: mergePax8Orders,
  fleet_findings: mergeFleetFindings,
  ai_agents: mergeAiAgents,
  organization_users: mergeOrganizationUsers,
  api_keys: mergeApiKeys,
  enrollment_keys: mergeEnrollmentKeys,
  installer_bootstrap_tokens: mergeInstallerBootstrapTokens,
  discovered_assets: moveDiscoveredAssets,
  learned_networks: moveLearnedNetworks,
  plugin_installations: mergePluginInstallations,
  playbook_definitions: mergePlaybookDefinitions,
  custom_field_definitions: mergeCustomFieldDefinitions,
  pam_signer_groups: mergePamSignerGroups,
  incidents: mergeIncidents,
  reports: mergeReports,
  ticket_drafts: moveTicketDrafts,
  ai_operator_tasks: moveAiOperatorTasks,
  ai_run_artifacts: moveAiRunArtifacts,
  script_executions: moveScriptExecutionsDetachingAiOrigin,
  script_proposals: moveScriptProposals,
  wisp_operation_promotions: moveWispOperationPromotions,
  diagnostic_access_grants: moveDiagnosticAccessGrants,
  elevation_requests: moveElevationRequests,
  m365_sync_state: moveM365SnapshotTable,
  m365_users: moveM365SnapshotTable,
  m365_intune_devices: moveM365SnapshotTable,
  m365_ca_policies: moveM365SnapshotTable,
  m365_license_skus: moveM365SnapshotTable,
};

/**
 * Custom tables that ALSO need a `resolve`-phase half, keyed the same way.
 *
 * Two reasons land a table here: a cascade-re-tenanted child whose `org_id`
 * is rewritten by a parent's non-deferrable ON UPDATE CASCADE trigger before
 * the walk would otherwise reach it (`discovered_assets`, via `sites`), or a
 * composite FK that a SIBLING table's own plain `repoint` drags out from
 * under it (`ticket_drafts`, via `tickets`). `MergePolicyPhase` in
 * orgMerge.ts is the full explanation.
 *
 * Every key here MUST also appear in CUSTOM_EXECUTORS — a resolve half with no
 * move half would leave rows stranded under the dead loser org. The registry
 * contract test asserts that.
 */
export const CUSTOM_RESOLVE_EXECUTORS: Readonly<Record<string, CustomMergeExecutor>> = {
  // Must run in resolve: predicts mergeToolSources' move-phase slug renames to
  // rewrite flow step tool references (and renames colliding flow slugs).
  flows: resolveFlows,
  // Must run in resolve: both colliding identities are revoked before the
  // move pass repoints, so the canonical partial unique indexes cannot 23505.
  caller_verification_subject_bindings: resolveBindingMerge,
  alert_rules: resolveAlertRules,
  backup_configs: resolveBackupConfigs,
  discovered_assets: resolveDiscoveredAssets,
  // Must run in resolve: identical fingerprints are folded while every row is still under the loser, so the
  // move-phase repoint of learned_network_gateways cannot hit its (org_id, gateway_mac, gateway_address) unique.
  learned_networks: resolveLearnedNetworks,
  ticket_drafts: resolveTicketDrafts,
  // Must run in resolve, not move: ai_agents is a PARENT of ai_operator_tasks
  // and would otherwise repoint first. See fenceAiOperatorTasks' header.
  ai_operator_tasks: fenceAiOperatorTasks,
  // Must run in resolve, not move: `devices` repoints in the move phase and a
  // live proposal targeting one of them would still be consumable.
  script_proposals: fenceScriptProposals,
  // Resolve, so the survivor's promotions are revoked before any table moves.
  wisp_operation_promotions: revokeSurvivorWispPromotions,
  // Must run in resolve: `devices` repoints in the move phase and its trigger
  // restamps grants into the survivor org.
  diagnostic_access_grants: fenceDiagnosticAccessGrants,
  // Must run in resolve (OD4): the devices repoint in the move phase carries
  // un-actuated requests into the survivor; a live approval must not arrive.
  elevation_requests: resolveElevationRequests,
  // Must run in resolve: m365_sync_state's composite FK targets
  // m365_connections (repoint-dedupe) and m365_intune_devices's targets
  // devices (plain repoint) — both parents move in the `move` phase.
  m365_sync_state: resolveM365SnapshotTable('m365_sync_state'),
  m365_users: resolveM365SnapshotTable('m365_users'),
  m365_intune_devices: resolveM365SnapshotTable('m365_intune_devices'),
  m365_ca_policies: resolveM365SnapshotTable('m365_ca_policies'),
  m365_license_skus: resolveM365SnapshotTable('m365_license_skus'),
};

/**
 * Read-only `SELECT count(*)` mirrors of the two executors that REVOKE rather
 * than drop, for `previewOrgMerge`.
 *
 * These are not covered by `CUSTOM_WOULD_DROP_COUNTS` because nothing is
 * deleted — every key still moves to the survivor, just dead. That is exactly
 * why the preview has to say so out loud: an operator reading a plan whose only
 * loss column is `wouldDrop` sees `api_keys: 4 rows, 0 dropped` and reasonably
 * concludes the merge is non-destructive for their integrations, when in fact
 * all four are about to stop authenticating. Each predicate MUST stay identical
 * to its executor's above (`mergeApiKeys`, `mergeEnrollmentKeys`,
 * `mergeInstallerBootstrapTokens`).
 */
export const CUSTOM_WOULD_REVOKE_COUNTS: Readonly<Record<string, (loser: string) => SQL>> = {
  api_keys: (loser) => sql`
    SELECT count(*)::int AS n FROM api_keys
     WHERE org_id = ${uuid(loser)}
       AND status <> 'revoked'`,
  enrollment_keys: (loser) => sql`
    SELECT count(*)::int AS n FROM enrollment_keys
     WHERE org_id = ${uuid(loser)}
       AND (expires_at IS NULL OR expires_at > now())`,
  installer_bootstrap_tokens: (loser) => sql`
    SELECT count(*)::int AS n FROM installer_bootstrap_tokens
     WHERE org_id = ${uuid(loser)}
       AND expires_at > now()`,
  // Mirrors fenceAiOperatorTasks' WHERE exactly. Fencing is neither a drop nor
  // a repoint, but it IS an irreversible stop of live automation, so it belongs
  // in the preview beside the other revocations rather than nowhere.
  ai_operator_tasks: (loser) => sql`
    SELECT count(*)::int AS n FROM ai_operator_tasks
     WHERE org_id = ${uuid(loser)}
       AND state IN ${AI_OPERATOR_LIVE_TASK_STATES}`,
  script_proposals: (loser) => sql`
    SELECT count(*)::int AS n FROM script_proposals
     WHERE org_id = ${uuid(loser)}
       AND status IN ${SCRIPT_PROPOSAL_LIVE_STATUSES}`,
  diagnostic_access_grants: (loser) => sql`
    SELECT count(*)::int AS n FROM diagnostic_access_grants
     WHERE org_id = ${uuid(loser)}
       AND status IN ('pending_approval', 'active')`,
};

/**
 * The same, for executors that revoke rows of the SURVIVING organization, for
 * `previewOrgMerge`, which pushes `note(n)` for each entry whose count is
 * above zero. Keyed by table; `count` takes the survivor's id and MUST stay
 * identical to its executor's WHERE.
 */
export interface SurvivorRevokePreview {
  count: (survivor: string) => SQL;
  note: (n: number) => string;
}

export const CUSTOM_WOULD_REVOKE_SURVIVOR_COUNTS: Readonly<Record<string, SurvivorRevokePreview>> = {
  // revokeSurvivorWispPromotions: every unrevoked promotion of the survivor.
  wisp_operation_promotions: {
    count: (survivor) => sql`
      SELECT count(*)::int AS n FROM wisp_operation_promotions
       WHERE org_id = ${uuid(survivor)}
         AND revoked_at IS NULL`,
    note: (n) =>
      `this merge will REVOKE ${n} Wisp promotion of the surviving organization — a promotion rests on one `
      + 'organization\'s own record of proven fixes and the merge changes that record; two people can promote '
      + 'again once Wisp has new proven results after the merge',
  },
};

/**
 * Read-only `SELECT count(*)` mirrors of every custom executor that DELETEs,
 * for `previewOrgMerge`. Tables absent from this map drop nothing, so preview
 * reports `wouldDrop: 0` for them (`contacts`, `backup_configs`,
 * `audit_baselines`, `fleet_findings`, `ai_agents` and `incidents` all mutate
 * instead).
 *
 * `ticket_drafts` drops EVERY loser-org row unconditionally (no collision
 * key), unlike the others below — its mirror is just `loserRows`, matching
 * `resolveTicketDrafts`'s unconditional DELETE.
 *
 * `wisp_operation_promotions` is the one entry whose executor deletes nothing:
 * the loser's rows cannot move and are erased with the loser shell in Phase C,
 * so they are a loss all the same and are counted here as `loserRows`.
 */
export const CUSTOM_WOULD_DROP_COUNTS: Readonly<Record<string, (loser: string, survivor: string) => SQL>> = {
  alert_rules: foldedAlertRuleCount,
  ticket_drafts: (loser) => sql`SELECT count(*)::int AS n FROM ticket_drafts WHERE org_id = ${uuid(loser)}`,
  // mergeTrustPages deletes the loser's page unconditionally (no collision
  // key), so the mirror is plain loserRows, like ticket_drafts.
  trust_pages: (loser) => sql`SELECT count(*)::int AS n FROM trust_pages WHERE org_id = ${uuid(loser)}`,
  // m365 tenant-sync snapshots: resolveM365SnapshotTable deletes EVERY
  // loser-org row unconditionally, so the mirror is plain loserRows.
  m365_sync_state: (loser) => sql`SELECT count(*)::int AS n FROM m365_sync_state WHERE org_id = ${uuid(loser)}`,
  m365_users: (loser) => sql`SELECT count(*)::int AS n FROM m365_users WHERE org_id = ${uuid(loser)}`,
  m365_intune_devices: (loser) => sql`SELECT count(*)::int AS n FROM m365_intune_devices WHERE org_id = ${uuid(loser)}`,
  m365_ca_policies: (loser) => sql`SELECT count(*)::int AS n FROM m365_ca_policies WHERE org_id = ${uuid(loser)}`,
  m365_license_skus: (loser) => sql`SELECT count(*)::int AS n FROM m365_license_skus WHERE org_id = ${uuid(loser)}`,
  // The loser's Wisp promotions never move (org_id is trigger-immutable); they
  // are erased with the loser shell, so every loser row is a loss, not a move.
  wisp_operation_promotions: (loser) => sql`SELECT count(*)::int AS n FROM wisp_operation_promotions WHERE org_id = ${uuid(loser)}`,
  discovered_assets: collidingRowCount('discovered_assets', DISCOVERED_ASSET_KEY),
  // Folded gateways plus merged networks, from the same fingerprint pairing resolveLearnedNetworks uses.
  learned_networks: learnedNetworkFoldDropCount,
  plugin_installations: collidingRowCount('plugin_installations', ['catalog_id']),
  playbook_definitions: collidingRowCount('playbook_definitions', ['lower({name})']),
  // Without this entry previewOrgMerge would report `custom_field_definitions:
  // N rows, 0 dropped` for a merge that is about to delete definitions — the
  // exact non-destructive-looking plan this map's header warns about.
  custom_field_definitions: collidingRowCount('custom_field_definitions', ['field_key']),
  pam_signer_groups: collidingRowCount('pam_signer_groups', ['name']),
  reports: (loser, survivor) => sql`
    SELECT count(*)::int AS n FROM reports t
     WHERE t.org_id = ${uuid(loser)}
       AND (
         ${sql.join(
           REPORT_DEDUPE_PASSES.map((p) => collidesWithSurvivor('reports', p.key, survivor, p.whereBoth)),
           sql` OR `,
         )}
       )`,
  pax8_orders: (loser, survivor) => sql`
    SELECT count(*)::int AS n FROM pax8_orders AS t
     WHERE t.org_id = ${uuid(loser)}
       AND t.source = 'direct'
       AND t.status IN ('draft', 'awaiting_details')
       AND EXISTS (
         SELECT 1 FROM pax8_orders AS s
          WHERE s.org_id = ${uuid(survivor)}
            AND s.partner_id = t.partner_id
            AND s.source = 'direct'
            AND s.status IN ('draft', 'awaiting_details')
       )`,
  organization_users: (loser, survivor) => sql`
    SELECT count(*)::int AS n FROM organization_users AS l
     WHERE l.org_id = ${uuid(loser)}
       AND EXISTS (
         SELECT 1 FROM organization_users AS s
          WHERE s.org_id = ${uuid(survivor)} AND s.user_id = l.user_id
       )`,
};
