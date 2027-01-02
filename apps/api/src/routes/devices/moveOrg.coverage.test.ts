import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getTableName } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import * as schema from '../../db/schema';
import { aiAgentRuns } from '../../db/schema';
import {
  ALERT_CHILD_ORG_REWRITE_TABLES,
  CUSTOM_ORG_REWRITE_TABLES,
  getDeviceOrgDenormalizedTables,
  getDeviceOrgMoveDeleteTables,
  CORE_DEVICE_ORG_MOVE_DELETE_TABLES,
  DEVICE_ORG_DENORMALIZED_TABLES,
  DEVICE_ORG_FK_CASCADE_TABLES,
  DEVICE_SITE_DENORMALIZED_TABLES,
} from './core';
import { getDeviceCascadeDeleteTables, DEVICE_DETACH_DEVICE_ID_TABLES } from '../../services/deviceCascadeTables';
import { TICKET_ORG_DENORMALIZED_TABLES } from '../../services/ticketOrgMoveLockOrder';

/**
 * Mirrors cascadeDelete.test.ts but for the `org_id` denormalization list.
 *
 * `POST /devices/:id/move-org` works by rewriting the denormalized `org_id`
 * column on every device-scoped table inside the same transaction that
 * flips `devices.org_id`. If a new device-scoped table is added with an
 * `org_id` column but NOT returned by getDeviceOrgDenormalizedTables(), the move
 * will strand its rows under the OLD org's RLS — invisible to the new org.
 *
 * This test catches that drift at CI time.
 *
 * Tables that intentionally don't denormalize `org_id` (e.g. `device_commands`
 * which is system-scoped per RLS policy) are listed in INTENTIONALLY_NO_ORG_ID
 * here and must match the comment in core.ts.
 */
const INTENTIONALLY_NO_ORG_ID: ReadonlySet<string> = new Set([
  // Has org_id, but it is intentionally NOT re-stamped on move: agent-run
  // history stays with the source org (owner decision 2026-08-23) — see the
  // CORE_DEVICE_ORG_DENORMALIZED_TABLES comment in core.ts.
  'ai_agent_runs',
  // Same rule, applied to AI Operator task history (#5205 W03, #5208): the
  // task's org_id is its immutable tenant and anchors four composite
  // (x, org_id) FKs, so a restamp would 23503 the moment the task has an
  // operation, an outbox wake, a linked run or a linked intent. moveOrg.ts detaches instead
  // (device_id = NULL + target_detached_at/reason + fence to 'stopping'), and
  // breeze_cascade_device_org_id() carries the same statement for a direct
  // devices.org_id UPDATE. See the CORE_DEVICE_ORG_DENORMALIZED_TABLES
  // comment block in core.ts.
  'ai_operator_tasks',
  // Recipe library E2 (#6167): same rule one level down. A target's org_id IS
  // its task's immutable org_id and anchors ai_operator_task_targets_task_org_fk,
  // so a re-stamp would 23503 while the task stayed behind. moveOrg.ts and
  // breeze_cascade_device_org_id() detach device_id (stamping 'device_moved')
  // instead, and the table is excluded from breeze_device_child_orgid_tables().
  'ai_operator_task_targets',
  'offline_transition_effects', // immutable historical source route; see core.ts
  // Has org_id, but it is intentionally NOT re-stamped on move: exposure
  // history stays with the org the unattended action ran in (same
  // ai_agent_runs decision above), and a bare org_id repoint would violate
  // the (org_id, partner_id) composite FK across partners — see the
  // CORE_DEVICE_ORG_DENORMALIZED_TABLES comment in core.ts.
  'ai_unattended_exposure',
  // Has org_id AND device_id, but org_id is intentionally NOT re-stamped on
  // move: a fix-held watch's org attribution stays with the run it watches,
  // which itself never follows a device move (ai_agent_runs above) — see
  // the CORE_DEVICE_ORG_DENORMALIZED_TABLES comment in core.ts.
  'ai_agent_fix_watches',
  // Has org_id AND device_id, but org_id is intentionally NOT re-stamped on
  // move: fix-outcome history stays with the org the attempt ran in (AI
  // Suggested Fixes W1) — see the CORE_DEVICE_ORG_DENORMALIZED_TABLES comment
  // in core.ts.
  'fix_outcomes',
  // Has org_id AND device_id, but org_id is intentionally NOT re-stamped on
  // move: third-party install-outcome history stays with the org the install
  // ran in (#14129), the fix_outcomes rule — see the
  // CORE_DEVICE_ORG_DENORMALIZED_TABLES comment in core.ts.
  'patch_install_outcomes',
  // Has org_id AND device_id, but org_id belongs to the INVOICE and the invoice
  // does not move (#3205 W07). Re-stamping would break the composite FKs to
  // invoice_lines/invoices; the table is also excluded from
  // breeze_device_child_orgid_tables() so the devices-UPDATE trigger cannot
  // restamp it either — see the CORE_DEVICE_ORG_DENORMALIZED_TABLES comment in
  // core.ts.
  'invoice_line_devices',
  // Durable PAM ownership history is frozen in its source org. A device with
  // any actuation is non-transferable, so neither table participates in an
  // organization-move rewrite.
  'pam_actuations',
  'pam_actuation_results',
  // PAM ownership-epoch lineage (#8203, spec §4.1/§4.2): never re-stamped.
  // An org change appends a new epoch (and closes the old one) through the
  // devices trigger; each epoch row keeps the org that owned it. Excluded
  // from breeze_device_child_orgid_tables() too — see core.ts.
  'device_ownership_epochs',
  'device_ownership_epoch_closures',
  'automation_policy_compliance',
  'deployment_devices',
  'deployment_results',
  'device_commands',
  'device_software',
  'patch_job_results',
  'patch_rollbacks',
  'psa_ticket_mappings',
  'software_compliance_status',
]);

const deviceCascadeDeleteTables = getDeviceCascadeDeleteTables();
const deviceOrgDenormalizedTables = getDeviceOrgDenormalizedTables();

function getColumns(table: PgTable<any>): any[] {
  return Object.values(
    (table as any)[Symbol.for('drizzle:Columns')] ?? {},
  );
}

describe('getDeviceOrgDenormalizedTables() coverage', () => {
  const denormSet = new Set<string>(deviceOrgDenormalizedTables);
  // Device-managed tables = cascade-deleted ∪ detached (device_id SET NULL,
  // e.g. tickets). Both kinds must keep org_id in sync on cross-org moves.
  const managedSet = new Set<string>([
    ...deviceCascadeDeleteTables,
    ...DEVICE_DETACH_DEVICE_ID_TABLES,
  ]);

  const allTables = Object.values(schema).filter(
    (v) => v instanceof PgTable,
  ) as PgTable<any>[];

  it('includes every device-managed table that also has an org_id column', () => {
    const missing: string[] = [];

    for (const table of allTables) {
      const name = getTableName(table);
      if (!managedSet.has(name)) continue;
      if (INTENTIONALLY_NO_ORG_ID.has(name)) continue;

      const cols = getColumns(table);
      const hasOrgId = cols.some((c) => c.name === 'org_id');
      if (hasOrgId && !denormSet.has(name)) {
        missing.push(name);
      }
    }

    expect(
      missing,
      `These tables are in getDeviceCascadeDeleteTables() or DEVICE_DETACH_DEVICE_ID_TABLES and have an org_id column ` +
        `but are missing from getDeviceOrgDenormalizedTables() in core.ts. ` +
        `Add them, or — if their org_id is intentionally not denormalized for ` +
        `move purposes — add them to INTENTIONALLY_NO_ORG_ID in this test ` +
        `AND to the comment block in core.ts.\n\nMissing: ${missing.join(', ')}`,
    ).toEqual([]);
  });

  it('only lists tables that exist in the schema', () => {
    const allNames = new Set(allTables.map((t) => getTableName(t)));
    const stale = DEVICE_ORG_DENORMALIZED_TABLES.filter((t) => !allNames.has(t));
    expect(
      stale,
      `These core tables are in DEVICE_ORG_DENORMALIZED_TABLES but no longer exist in the schema. Remove them.`,
    ).toEqual([]);
  });

  it('only lists tables that actually have an org_id column', () => {
    const tablesWithoutOrgId: string[] = [];
    const tableByName = new Map(allTables.map((t) => [getTableName(t), t] as const));

    for (const name of deviceOrgDenormalizedTables) {
      const table = tableByName.get(name);
      if (!table) continue; // covered by the stale-name test above
      const hasOrgId = getColumns(table).some((c) => c.name === 'org_id');
      if (!hasOrgId) tablesWithoutOrgId.push(name);
    }

    expect(
      tablesWithoutOrgId,
      `These tables are returned by getDeviceOrgDenormalizedTables() but do not have an org_id column. ` +
        `Move them to INTENTIONALLY_NO_ORG_ID, or remove from the denormalized list.`,
    ).toEqual([]);
  });

  it('all listed tables are also device-managed (cascade-deleted or detached)', () => {
    // Sanity: a denormalized device table that is neither cascade-deleted
    // nor detached on permanent delete is a bug elsewhere; flag it here so
    // we don't ship a half-managed table.
    // Core tables only: extension-declared tables prove device management in
    // their own migrations (DB-level FK actions, e.g. ON DELETE SET NULL) and
    // integration tests — the app-level cascade/detach lists don't see them.
    const coreSet = new Set<string>(DEVICE_ORG_DENORMALIZED_TABLES);
    const orphans = deviceOrgDenormalizedTables.filter(
      (t) => coreSet.has(t) && !managedSet.has(t)
    );
    expect(
      orphans,
      `These tables are in getDeviceOrgDenormalizedTables() but missing from both ` +
        `getDeviceCascadeDeleteTables() and DEVICE_DETACH_DEVICE_ID_TABLES.`,
    ).toEqual([]);
  });

  it('includes ML output tables so device moves do not strand old-org rows', () => {
    expect(deviceOrgDenormalizedTables).toContain('metric_anomalies');
    expect(deviceOrgDenormalizedTables).toContain('remediation_suggestions');
  });

  it('keeps database-cascade restamps registered in the complete org-denormalized contract', () => {
    // agent_rollback_events (#4371 fixup) and peripheral_policy_delivery_
    // events (#4806 fixup): breeze_app has UPDATE revoked entirely, so their
    // restamp runs via the SECURITY DEFINER breeze_cascade_device_org_id()
    // trigger instead of an ON UPDATE CASCADE FK — see the
    // DEVICE_ORG_FK_CASCADE_TABLES doc comment in core.ts.
    expect(DEVICE_ORG_FK_CASCADE_TABLES).toEqual([
      'agent_health_observations',
      'software_inventory_observations',
      'agent_rollback_events',
      'peripheral_policy_delivery_events',
      // #4755: composite (device_id, org_id) FK ON UPDATE CASCADE restamps it.
      'device_restore_point_attempts',
      'security_agent_device_status',
      'device_oem_update_status',
      'device_oem_policy_side',
      'device_patch_compliance',
      'device_volume_usage_daily',
      'device_volumes',
      'device_wake_attempts',
      'device_wake_status',
    ]);
    expect(deviceOrgDenormalizedTables).toEqual(
      expect.arrayContaining([...DEVICE_ORG_FK_CASCADE_TABLES]),
    );
  });
});

/**
 * Org-move disposition (#8634) — exactly one of restamp / DB-cascade / delete.
 *
 * moveDeviceOrgInTransaction() handles a device-scoped row in one of three
 * ways, chosen by list membership in core.ts:
 *   - RESTAMP: in getDeviceOrgDenormalizedTables() and in neither sub-list
 *     below. The move loop UPDATEs org_id to the target org.
 *   - DB CASCADE: DEVICE_ORG_FK_CASCADE_TABLES. An ON UPDATE CASCADE FK or the
 *     breeze_cascade_device_org_id() trigger restamps it; the loop skips it.
 *   - DELETE: getDeviceOrgMoveDeleteTables(). Its rows name a source-org
 *     entity (topology_device_presence.matched_site_id), so a restamp is
 *     unrepresentable; the loop skips it and the delete loop removes the rows
 *     (for the topology tables a BEFORE UPDATE trigger on devices normally
 *     deleted them already; the loop is the fallback).
 * Core move-delete and DB-cascade tables ALSO stay in
 * CORE_DEVICE_ORG_DENORMALIZED_TABLES (the coverage contract above), so the
 * restamp disposition is "denormalized minus the two sub-lists".
 *
 * A table in BOTH sub-lists has two contradictory dispositions, and a table in
 * INTENTIONALLY_NO_ORG_ID (never moved) must not also sit in a move list.
 *
 * Limits: scope is read from the Drizzle schema. A device pointer under another
 * column name (source_device_id, linked_device_id), or a FK declared only in a
 * migration (ai_sessions.topology_site_id -> sites), is invisible here. A green
 * run means every Drizzle-visible device table is classified, not that each
 * classification is right; review the SQL for those.
 */
describe('device org-move disposition (#8634)', () => {
  const RESTAMP = 'getDeviceOrgDenormalizedTables() restamp loop';
  const FK_CASCADE = 'DEVICE_ORG_FK_CASCADE_TABLES';
  const MOVE_DELETE = 'getDeviceOrgMoveDeleteTables()';
  const NOT_MOVED = 'INTENTIONALLY_NO_ORG_ID (this test)';
  const LISTS = `${RESTAMP}, ${FK_CASCADE}, ${MOVE_DELETE} (all in routes/devices/core.ts)`;

  const denormSet = new Set<string>(deviceOrgDenormalizedTables);
  const fkCascadeSet = new Set<string>(DEVICE_ORG_FK_CASCADE_TABLES);
  const moveDeleteSet = new Set<string>(getDeviceOrgMoveDeleteTables());

  const allTables = Object.values(schema).filter(
    (v) => v instanceof PgTable,
  ) as PgTable<any>[];
  const tableByName = new Map(allTables.map((t) => [getTableName(t), t] as const));

  function referencedTables(table: PgTable<any>): string[] {
    return getTableConfig(table).foreignKeys.map((fk) =>
      getTableName(fk.reference().foreignTable),
    );
  }

  // A device_id that is a FK to some OTHER table (snmp_metrics.device_id ->
  // snmp_devices.id) does not name a Breeze device, so the move never sees it.
  function deviceIdReferencesAnotherTable(table: PgTable<any>): boolean {
    return getTableConfig(table).foreignKeys.some((fk) => {
      const ref = fk.reference();
      return ref.columns.length === 1 && ref.columns[0]!.name === 'device_id'
        && getTableName(ref.foreignTable) !== 'devices';
    });
  }

  // Device-scoped tables (a device_id column) whose rows carry the device's
  // org (an org_id column, which every such table FKs to organizations) or
  // point at a site (a Drizzle FK to `sites`). An org move must decide what
  // happens to each one. `devices` owns these columns; it is the move itself.
  const inScope = allTables.filter((table) => {
    const name = getTableName(table);
    if (name === 'devices') return false;
    const cols = getColumns(table).map((c) => c.name);
    if (!cols.includes('device_id')) return false;
    if (deviceIdReferencesAnotherTable(table)) return false;
    return cols.includes('org_id') || referencedTables(table).includes('sites');
  });

  /**
   * In scope, but the app never writes them, so they cannot sit in the
   * app-level lists (all of which must also be device-managed — see the
   * coverage block above). Each entry says what moves its org_id instead.
   */
  const DB_MAINTAINED_ON_MOVE: ReadonlyMap<string, string> = new Map([
    [
      'partner_export_device_material_state',
      // 2026-07-23-partner-export-material-state-hardening.sql: breeze_app has
      // no write grant; the composite (device_id, org_id) -> devices(id, org_id)
      // FK is ON UPDATE CASCADE, so the devices row flip restamps it. Same
      // exemption as DB_TRIGGER_MAINTAINED in cascadeDelete.test.ts.
      'composite (device_id, org_id) FK ON UPDATE CASCADE; the FK is declared only in the migration',
    ],
  ]);
  const DB_MAINTAINED = 'DB_MAINTAINED_ON_MOVE (this test)';

  function dispositions(name: string): string[] {
    const found: string[] = [];
    if (DB_MAINTAINED_ON_MOVE.has(name)) found.push(DB_MAINTAINED);
    if (denormSet.has(name) && !fkCascadeSet.has(name) && !moveDeleteSet.has(name)) {
      found.push(RESTAMP);
    }
    if (fkCascadeSet.has(name)) found.push(FK_CASCADE);
    if (moveDeleteSet.has(name)) found.push(MOVE_DELETE);
    if (INTENTIONALLY_NO_ORG_ID.has(name)) found.push(NOT_MOVED);
    return found;
  }

  it('sanity: the schema-derived scope includes one table per disposition and excludes non-device tables', () => {
    const names = new Set(inScope.map((t) => getTableName(t)));
    expect(names.has('device_metrics')).toBe(true); // restamp
    expect(names.has('agent_health_observations')).toBe(true); // DB cascade
    expect(names.has('topology_device_presence')).toBe(true); // move-delete
    expect(names.has('partner_export_device_material_state')).toBe(true); // DB-maintained
    expect(names.has('ai_agent_runs')).toBe(true); // not moved
    // Composite-FK site detection works (site_id, org_id) -> sites.
    expect(referencedTables(tableByName.get('topology_node_bindings')!)).toContain('sites');
    // devices is the move itself; snmp_metrics.device_id names an snmp_devices row.
    expect(names.has('devices')).toBe(false);
    expect(names.has('snmp_metrics')).toBe(false);
  });

  it('classifies every device-scoped table with an org_id column or a site FK into exactly one list', () => {
    const unclassified: string[] = [];
    const ambiguous: string[] = [];

    for (const table of inScope) {
      const name = getTableName(table);
      const found = dispositions(name);
      if (found.length === 0) unclassified.push(name);
      else if (found.length > 1) ambiguous.push(`${name} (in ${found.join(' AND ')})`);
    }

    expect(
      unclassified,
      `These device-scoped tables have an org_id column or a FK to sites, but no org-move disposition. ` +
        `Add each to exactly one of ${LISTS}. Use the restamp list when the row can follow the device; ` +
        `DEVICE_ORG_FK_CASCADE_TABLES when an ON UPDATE CASCADE FK or breeze_cascade_device_org_id() already ` +
        `restamps it; CORE_DEVICE_ORG_MOVE_DELETE_TABLES when the row references a source-org entity (a site, ` +
        `a config row) through a composite (x, org_id) FK, so a restamp would 23503. If the row must stay ` +
        `with its source org, add it to ${NOT_MOVED} and the core.ts comment block instead; if breeze_app ` +
        `cannot write it and a DB mechanism moves it, add it to ${DB_MAINTAINED} with the reason.` +
        `\n\nUnclassified: ${unclassified.join(', ')}`,
    ).toEqual([]);
    expect(
      ambiguous,
      `These device-scoped tables have more than one org-move disposition. Keep each in exactly one of ` +
        `${LISTS}, or in ${NOT_MOVED}. ` +
        `(A core move-delete or DB-cascade table also stays in CORE_DEVICE_ORG_DENORMALIZED_TABLES; that is ` +
        `not a conflict.)\n\nAmbiguous: ${ambiguous.join('; ')}`,
    ).toEqual([]);
  });

  it('names no DB_MAINTAINED_ON_MOVE entry that has left the scope', () => {
    const inScopeNames = new Set(inScope.map((t) => getTableName(t)));
    const stale = [...DB_MAINTAINED_ON_MOVE.keys()].filter((name) => !inScopeNames.has(name));
    expect(stale, `Remove these stale DB_MAINTAINED_ON_MOVE entries.`).toEqual([]);
  });

  // Core entries only: extension move-delete tables live in the extension's own
  // schema, which this test does not import.
  it('only lists move-delete tables that exist and are device-scoped', () => {
    // The delete loop keys on `WHERE device_id = $1`.
    const stale = CORE_DEVICE_ORG_MOVE_DELETE_TABLES.filter((name) => {
      const table = tableByName.get(name);
      return !table || !getColumns(table).some((c) => c.name === 'device_id');
    });
    expect(
      stale,
      `These ${MOVE_DELETE} entries no longer exist in the schema or have no device_id column. Remove them.`,
    ).toEqual([]);
  });

  /**
   * Move-delete tables whose rows COULD be restamped but must not follow the
   * device, with the reason. Every entry deletes ephemeral rows only.
   */
  const MOVE_DELETE_WITHOUT_SOURCE_ORG_FK: ReadonlyMap<string, string> = new Map([
    [
      'helper_principal_tokens',
      // #13240 W04 (spec §4): a per-person Assist credential is minted for one
      // org and revoked on a device move; it lives at most an hour and the
      // agent mints a new one in the target org.
      'short-lived credentials bound to the source org',
    ],
  ]);

  it('only deletes tables whose rows name a source-org row through a composite (x, org_id) FK', () => {
    // A move-delete table discards the device's rows on every org move. That
    // is only justified when a restamp is unrepresentable: a composite FK that
    // carries org_id to some row other than the device (a site, a config row)
    // which stays in the source org. Without one, the table belongs in the
    // restamp list, and listing it here would silently destroy its data.
    const unjustified = CORE_DEVICE_ORG_MOVE_DELETE_TABLES.filter((name) => {
      const table = tableByName.get(name);
      if (!table) return false; // covered by the stale-entry test above
      if (MOVE_DELETE_WITHOUT_SOURCE_ORG_FK.has(name)) return false;
      return !getTableConfig(table).foreignKeys.some((fk) => {
        const ref = fk.reference();
        const target = getTableName(ref.foreignTable);
        // Composite only: the plain org_id -> organizations FK every org table
        // has, and (org_id, partner_id) -> organizations, name no source-org row.
        return ref.columns.length > 1 && ref.columns.some((c) => c.name === 'org_id')
          && target !== 'devices' && target !== 'organizations';
      });
    });
    expect(
      unjustified,
      `These ${MOVE_DELETE} entries carry no composite (x, org_id) FK to a non-device row, so nothing ` +
        `makes a restamp unrepresentable and the move would delete their rows for no reason. Move them to ` +
        `CORE_DEVICE_ORG_DENORMALIZED_TABLES (restamp).\n\nUnjustified: ${unjustified.join(', ')}`,
    ).toEqual([]);
  });

  /**
   * A restamped row that FKs a site keeps pointing at a SOURCE-org site
   * unless something moves the site pointer too. That is either
   * DEVICE_SITE_DENORMALIZED_TABLES (the move rewrites site_id to the target
   * site) or a reviewed per-table mechanism listed below. Anything else is a
   * move-delete table.
   */
  const SITE_FK_RESTAMP_REVIEWED: ReadonlyMap<string, string> = new Map([
    [
      'alerts',
      // M3-D6 (2026-11-06-210400-topology-alert-ownership.sql): a SITE-OWNED
      // alert (topology_site_id set) is held in its site's org by
      // breeze_alerts_topology_ownership_guard; only device-owned alerts
      // (topology_site_id NULL) are restamped.
      'site-owned alerts stay in the site org (ownership guard trigger)',
    ],
  ]);

  it('restamps a site-referencing table only when its site pointer moves too', () => {
    const siteDenormSet = new Set<string>(DEVICE_SITE_DENORMALIZED_TABLES);
    const unsafe: string[] = [];

    for (const table of inScope) {
      const name = getTableName(table);
      if (!referencedTables(table).includes('sites')) continue;
      const found = dispositions(name);
      const restamped = found.includes(RESTAMP) || found.includes(FK_CASCADE);
      if (!restamped) continue;
      if (siteDenormSet.has(name) || SITE_FK_RESTAMP_REVIEWED.has(name)) continue;
      unsafe.push(name);
    }

    expect(
      unsafe,
      `These device-scoped tables FK a site and are restamped on org move, so a moved row would keep ` +
        `pointing at a SOURCE-org site (or 23503 on a composite (site, org_id) FK). Move each to ` +
        `CORE_DEVICE_ORG_MOVE_DELETE_TABLES, rewrite its site column via DEVICE_SITE_DENORMALIZED_TABLES, or ` +
        `document its own mechanism in SITE_FK_RESTAMP_REVIEWED in this test.\n\nUnsafe: ${unsafe.join(', ')}`,
    ).toEqual([]);
  });

  it('names no reviewed site-FK exemption that no longer FKs a site or is no longer restamped', () => {
    const stale = [...SITE_FK_RESTAMP_REVIEWED.keys()].filter((name) => {
      const table = tableByName.get(name);
      if (!table || !referencedTables(table).includes('sites')) return true;
      const found = dispositions(name);
      return !found.includes(RESTAMP) && !found.includes(FK_CASCADE);
    });
    expect(stale, `Remove these stale SITE_FK_RESTAMP_REVIEWED entries.`).toEqual([]);
  });
});

/**
 * CUSTOM_ORG_REWRITE_TABLES — documented exemption from the generic loop.
 *
 * These tables denormalize `org_id` for RLS but have NO `device_id` column,
 * so the generic getDeviceOrgDenormalizedTables() loop in moveOrg.ts (which
 * keys on `WHERE device_id = ...`) cannot reach them. Each gets a dedicated,
 * hand-written UPDATE inside the move-org transaction — e.g.
 * `ticket_alert_links` is rewritten via its alert_id join to alerts.device_id.
 *
 * The dedicated statements are covered by behavior tests in moveOrg.test.ts.
 * This block only guards the list shape, so a future table can't silently
 * skip BOTH the generic loop and the custom-rewrite path:
 *   - it must be disjoint from the generic / device-managed lists (a table
 *     with a device_id column belongs in the generic loop instead), and
 *   - every entry must exist in the schema with org_id but without device_id.
 */
describe('CUSTOM_ORG_REWRITE_TABLES coverage', () => {
  const customSet = new Set<string>(CUSTOM_ORG_REWRITE_TABLES);

  const allTables = Object.values(schema).filter(
    (v) => v instanceof PgTable,
  ) as PgTable<any>[];
  const tableByName = new Map(allTables.map((t) => [getTableName(t), t] as const));

  it('contains ticket_alert_links (the known no-device_id org-denormalized table)', () => {
    expect(CUSTOM_ORG_REWRITE_TABLES).toContain('ticket_alert_links');
  });

  it('contains time_entries and ticket_parts (Phase 3 billing rows, no device_id column)', () => {
    expect(CUSTOM_ORG_REWRITE_TABLES).toContain('time_entries');
    expect(CUSTOM_ORG_REWRITE_TABLES).toContain('ticket_parts');
  });

  it('contains ticket_attachments (W08: org_id denormalized from tickets, no device_id)', () => {
    expect(CUSTOM_ORG_REWRITE_TABLES).toContain('ticket_attachments');
  });

  it('contains ticket_outbox (#4743: org_id denormalized from tickets, no device_id)', () => {
    expect(CUSTOM_ORG_REWRITE_TABLES).toContain('ticket_outbox');
  });

  it('contains ticket_email_links (#4643: org_id denormalized from tickets, no device_id)', () => {
    expect(CUSTOM_ORG_REWRITE_TABLES).toContain('ticket_email_links');
  });

  it('is disjoint from the generic denorm, device-managed, and intentional-exclusion lists', () => {
    const overlapping = [
      ...deviceOrgDenormalizedTables.filter((t) => customSet.has(t)).map(
        (t) => `${t} (also in getDeviceOrgDenormalizedTables())`,
      ),
      ...deviceCascadeDeleteTables.filter((t) => customSet.has(t)).map(
        (t) => `${t} (also in getDeviceCascadeDeleteTables())`,
      ),
      ...DEVICE_DETACH_DEVICE_ID_TABLES.filter((t) => customSet.has(t)).map(
        (t) => `${t} (also in DEVICE_DETACH_DEVICE_ID_TABLES)`,
      ),
      ...[...INTENTIONALLY_NO_ORG_ID].filter((t) => customSet.has(t)).map(
        (t) => `${t} (also in INTENTIONALLY_NO_ORG_ID)`,
      ),
    ];
    expect(
      overlapping,
      `CUSTOM_ORG_REWRITE_TABLES must be disjoint from the generic move-org ` +
        `lists — a table is rewritten by exactly one path. If the table has a ` +
        `device_id column it belongs in getDeviceOrgDenormalizedTables(), not here.`,
    ).toEqual([]);
  });

  it('only lists tables that exist with an org_id column and WITHOUT a device_id column', () => {
    const invalid: string[] = [];

    for (const name of CUSTOM_ORG_REWRITE_TABLES) {
      const table = tableByName.get(name);
      if (!table) {
        invalid.push(`${name} (table no longer exists in the schema)`);
        continue;
      }
      const cols = getColumns(table);
      if (!cols.some((c) => c.name === 'org_id')) {
        invalid.push(`${name} (has no org_id column — nothing to rewrite)`);
      }
      if (cols.some((c) => c.name === 'device_id')) {
        invalid.push(
          `${name} (has a device_id column — move it to getDeviceOrgDenormalizedTables(); ` +
            `the generic loop can reach it)`,
        );
      }
    }

    expect(invalid, `Stale or misplaced entries in CUSTOM_ORG_REWRITE_TABLES (core.ts).`).toEqual([]);
  });
});

/**
 * ALERT_CHILD_ORG_REWRITE_TABLES (#4867) — the alert-axis sibling of the
 * ticket-axis CUSTOM_ORG_REWRITE_TABLES block above.
 *
 * These tables denormalize `org_id` and hang off `alerts`, but have NO
 * `device_id` column, so the generic getDeviceOrgDenormalizedTables() loop in
 * moveOrg.ts cannot reach them — and neither can the DB-side
 * breeze_cascade_device_org_id() trigger, which discovers its table set BY the
 * device_id column (`breeze_device_child_orgid_tables()`). Each gets a
 * dedicated hand-written UPDATE keyed on the alert (or the correlation group)
 * instead.
 *
 * Unlike the ticket-axis list, the expected membership here is DERIVED from
 * the schema rather than hand-enumerated: any org-scoped table that references
 * `alerts` (directly, or one hop through another such table) without carrying
 * its own device_id belongs in this list, so the next alert child cannot
 * repeat #4867 by skipping both paths. `ticket_alert_links` is the one derived
 * name that is deliberately NOT here — it is the ticket axis's row and is
 * already rewritten by CUSTOM_ORG_REWRITE_TABLES.
 *
 * LIMIT OF THIS GUARD (#5005 review): the derivation walks
 * `getTableConfig(table).foreignKeys`, which sees only the FKs DECLARED in the
 * Drizzle schema — not the ones that exist solely in a migration. Nothing in
 * this repo forces the two to agree: `pnpm db:check-drift` compares the schema
 * against the migrations' DDL for columns, but drizzle-kit does not surface a
 * migration-only FK as drift the schema must adopt (the same gap
 * `aiAlertVerdicts.supersededBy`'s DEFERRABLE note and
 * `deviceMtlsCertificates`' composite FK already call out from the other
 * direction). So a future alert child whose only link to `alerts` is an FK
 * added in raw SQL — or one that reaches alerts through an untyped uuid column
 * with no FK at all — is invisible here and will be missed exactly the way
 * #4867 was. When adding such a table, add it to ALERT_CHILD_ORG_REWRITE_TABLES
 * by hand; the `stale` assertion below will then flag it, which is the prompt
 * to declare the FK in the Drizzle schema too.
 */
describe('ALERT_CHILD_ORG_REWRITE_TABLES coverage (#4867)', () => {
  const alertChildSet = new Set<string>(ALERT_CHILD_ORG_REWRITE_TABLES);
  const customSet = new Set<string>(CUSTOM_ORG_REWRITE_TABLES);

  const allTables = Object.values(schema).filter(
    (v) => v instanceof PgTable,
  ) as PgTable<any>[];
  const tableByName = new Map(allTables.map((t) => [getTableName(t), t] as const));

  /** org-scoped (has org_id) and NOT reachable by the generic device loop. */
  const isOrgScopedWithoutDeviceId = (table: PgTable<any>): boolean => {
    const cols = getColumns(table);
    return cols.some((c) => c.name === 'org_id') && !cols.some((c) => c.name === 'device_id');
  };

  const referencesTable = (table: PgTable<any>, targets: ReadonlySet<string>): boolean =>
    getTableConfig(table).foreignKeys.some((fk) => targets.has(getTableName(fk.reference().foreignTable)));

  /**
   * Org-scoped tables that reference `alerts` but are NOT alert children: for
   * these, `alert_id` is an OUTPUT pointer to the alert the row RAISED, not the
   * row's tenancy axis.
   *
   *  - `log_correlations` belongs to its org's log-correlation RULE and
   *    aggregates logs across MANY devices (`affected_devices` jsonb).
   *  - `network_change_events` belongs to its org+site network BASELINE
   *    (`baseline_id`, `site_id` both NOT NULL).
   *
   * Neither may follow one device's alert into another org — that would hand
   * the source org's log/network history to an org that owns a single device
   * out of the many the row summarises. (The mirror image of
   * `alert_correlation_members`, which describes exactly ONE alert and so has
   * no org-level meaning without it.)
   *
   * Their `alert_id` does become a cross-org pointer after a move. That is
   * benign and deliberately left alone here: both are plain single-column FKs
   * with no composite tenant leg, and every dereference runs under RLS, so the
   * pointer resolves to nothing rather than leaking — the same fail-closed
   * staleness #4867 describes, on the other side of the link.
   */
  const ALERT_PRODUCERS_NOT_CHILDREN: ReadonlySet<string> = new Set([
    'log_correlations',
    'network_change_events',
  ]);

  // A composite alert/org FK with ON UPDATE CASCADE follows the alert
  // inside breeze_cascade_device_org_id(); an application rewrite is neither
  // needed nor desirable. Unlike producer exclusions, derive this from DDL.
  const followsAlertOrgByForeignKey = (table: PgTable<any>): boolean =>
    getTableConfig(table).foreignKeys.some((fk) => {
      const ref = fk.reference();
      return fk.onUpdate === 'cascade' && getTableName(ref.foreignTable) === 'alerts'
        && ref.columns.some((column, index) => column.name === 'org_id' && ref.foreignColumns[index]?.name === 'org_id')
        && ref.columns.some((column, index) => column.name === 'alert_id' && ref.foreignColumns[index]?.name === 'id');
    });

  it('derives alert refs as database-restamped through the composite alert/org FK', () => {
    expect(followsAlertOrgByForeignKey(schema.alertExternalRefs)).toBe(true);
  });

  function deriveAlertChildOrgTables(): string[] {
    const direct = allTables
      .filter((t) => isOrgScopedWithoutDeviceId(t) && referencesTable(t, new Set(['alerts'])) && !followsAlertOrgByForeignKey(t))
      .map(getTableName)
      .filter((name) => !customSet.has(name) && !ALERT_PRODUCERS_NOT_CHILDREN.has(name));
    const directSet = new Set(direct);
    // One hop further, so a future child keyed only on `group_id` (with no
    // alert_id of its own) is still caught.
    const indirect = allTables
      .filter((t) => {
        const name = getTableName(t);
        return !directSet.has(name) && isOrgScopedWithoutDeviceId(t) && referencesTable(t, directSet);
      })
      .map(getTableName);
    return [...direct, ...indirect].sort();
  }

  it('still describes the tables it excludes as alert PRODUCERS, not alert children', () => {
    // Guards the exclusion set above against rot: if one of these ever stops
    // matching the producer shape (drops alert_id, gains a device_id, or is
    // deleted), the exclusion is stale and must be revisited rather than left
    // to silently suppress a real alert child.
    const stale = [...ALERT_PRODUCERS_NOT_CHILDREN].filter((name) => {
      const table = tableByName.get(name);
      return !table || !isOrgScopedWithoutDeviceId(table) || !referencesTable(table, new Set(['alerts']));
    });
    expect(
      stale,
      `These ALERT_PRODUCERS_NOT_CHILDREN entries no longer match the producer shape (org_id, no ` +
        `device_id, an FK to alerts) — remove them from the exclusion set, or re-check whether they ` +
        `now belong in ALERT_CHILD_ORG_REWRITE_TABLES: ${stale.join(', ')}`,
    ).toEqual([]);
  });

  it('covers every org-scoped alert child the generic loop and the DB trigger both cannot reach', () => {
    const derived = deriveAlertChildOrgTables();
    expect(
      derived,
      'sanity: the derived set should at least contain the three tables #4867 was filed for',
    ).toEqual(expect.arrayContaining([
      'ai_alert_verdicts',
      'alert_correlation_groups',
      'alert_correlation_members',
    ]));

    const missing = derived.filter((name) => !alertChildSet.has(name));
    expect(
      missing,
      `These tables are org-scoped, hang off \`alerts\`, and have no device_id column, so neither ` +
        `getDeviceOrgDenormalizedTables() nor breeze_cascade_device_org_id() can re-stamp them on a ` +
        `device org-move — their rows would stay under the SOURCE org while their alert reads the ` +
        `TARGET's (#4867). Add each to ALERT_CHILD_ORG_REWRITE_TABLES in core.ts AND a dedicated ` +
        `UPDATE in moveOrg.ts. If the table only POINTS at an alert it raised (its tenancy axis is ` +
        `something else — a rule, a baseline, a ticket), add it to ALERT_PRODUCERS_NOT_CHILDREN ` +
        `in this block instead, with the reason.\n\n` +
        `Missing: ${missing.join(', ')}`,
    ).toEqual([]);

    const stale = [...alertChildSet].filter((name) => !derived.includes(name));
    expect(
      stale,
      `These entries no longer match the derived alert-child shape (dropped org_id, gained a ` +
        `device_id, or stopped referencing alerts) — remove them from ALERT_CHILD_ORG_REWRITE_TABLES ` +
        `or move them to the list that fits: ${stale.join(', ')}`,
    ).toEqual([]);
  });

  it('is ordered group -> member -> verdict, the order moveOrg.ts issues them in', () => {
    // Load-bearing for TWO reasons, and the first is a lock order (#5005
    // review): the correlation job (services/alertCorrelationGroups.ts) writes
    // the GROUP then its MEMBERS on every pass, so a mover taking them the
    // other way round forms an AB-BA with a concurrent correlation pass and
    // loses one side to 40P01. Second, the data dependency runs the same way:
    // the member statement and the verdict statement's group leg both read
    // alert_correlation_groups.org_id as re-stamped by the group statement,
    // whose own "does this group still span two orgs?" guard reads
    // alerts.org_id from the generic loop — never members.org_id.
    // moveOrg.test.ts pins the real statement sequence to this array.
    expect(ALERT_CHILD_ORG_REWRITE_TABLES).toEqual([
      'alert_correlation_groups',
      'alert_correlation_members',
      'ai_alert_verdicts',
    ]);
  });

  it('is disjoint from every other move-org list', () => {
    const overlapping = [
      ...deviceOrgDenormalizedTables.filter((t) => alertChildSet.has(t)).map(
        (t) => `${t} (also in getDeviceOrgDenormalizedTables())`,
      ),
      ...deviceCascadeDeleteTables.filter((t) => alertChildSet.has(t)).map(
        (t) => `${t} (also in getDeviceCascadeDeleteTables())`,
      ),
      ...DEVICE_DETACH_DEVICE_ID_TABLES.filter((t) => alertChildSet.has(t)).map(
        (t) => `${t} (also in DEVICE_DETACH_DEVICE_ID_TABLES)`,
      ),
      ...CUSTOM_ORG_REWRITE_TABLES.filter((t) => alertChildSet.has(t)).map(
        (t) => `${t} (also in CUSTOM_ORG_REWRITE_TABLES — the ticket axis already rewrites it)`,
      ),
      ...[...INTENTIONALLY_NO_ORG_ID].filter((t) => alertChildSet.has(t)).map(
        (t) => `${t} (also in INTENTIONALLY_NO_ORG_ID)`,
      ),
    ];
    expect(
      overlapping,
      `ALERT_CHILD_ORG_REWRITE_TABLES must be disjoint from the other move-org lists — a table is ` +
        `rewritten by exactly one path.`,
    ).toEqual([]);
  });

  it('only lists tables that exist with an org_id column and WITHOUT a device_id column', () => {
    const invalid: string[] = [];

    for (const name of ALERT_CHILD_ORG_REWRITE_TABLES) {
      const table = tableByName.get(name);
      if (!table) {
        invalid.push(`${name} (table no longer exists in the schema)`);
        continue;
      }
      const cols = getColumns(table);
      if (!cols.some((c) => c.name === 'org_id')) {
        invalid.push(`${name} (has no org_id column — nothing to rewrite)`);
      }
      if (cols.some((c) => c.name === 'device_id')) {
        invalid.push(
          `${name} (has a device_id column — move it to getDeviceOrgDenormalizedTables(); ` +
            `the generic loop can reach it)`,
        );
      }
    }

    expect(invalid, `Stale or misplaced entries in ALERT_CHILD_ORG_REWRITE_TABLES (core.ts).`).toEqual([]);
  });

  it('moveOrg.ts issues a hand-written org_id rewrite per entry', () => {
    // The list is data; this proves the route consumes it (the same gap the
    // DEVICE_SITE_DENORMALIZED_TABLES note above calls out).
    const src = readFileSync(fileURLToPath(new URL('../../services/deviceOrgMove/moveDeviceOrgInTransaction.ts', import.meta.url)), 'utf8');
    const missing = ALERT_CHILD_ORG_REWRITE_TABLES.filter(
      (name) => !new RegExp(`UPDATE \\$\\{sql\\.identifier\\('${name}'\\)\\}[^]*?SET org_id`).test(src),
    );
    expect(
      missing,
      `moveOrg.ts has no \`UPDATE \${sql.identifier('<table>')} ... SET org_id\` statement for these ` +
        `ALERT_CHILD_ORG_REWRITE_TABLES entries — the list is not self-applying: ${missing.join(', ')}`,
    ).toEqual([]);
  });
});

/**
 * Ticket-axis org-denormalization completeness (#5783 W01).
 *
 * TICKET_ORG_DENORMALIZED_TABLES drives moveTicketOrg's rewrite loop, and
 * CUSTOM_ORG_REWRITE_TABLES drives the device mover's hand-written statements.
 * ticketOrgMoveLockOrder.test.ts asserts only that the two lists AGREE — it has
 * never asserted that either is COMPLETE. A new ticket-child table that
 * denormalizes org_id and is left out of both therefore fails at runtime, on an
 * admin action, with a cross-tenant row left behind and nothing red in CI.
 *
 * This derives the expected membership from the Drizzle schema instead: every
 * table carrying BOTH ticket_id and org_id must be in
 * TICKET_ORG_DENORMALIZED_TABLES or in the documented exemption set below.
 * Same shape as the ALERT_CHILD_ORG_REWRITE_TABLES guard above, and the same
 * lesson as the cascade-list history: contract tests 5/5, code review 0/5.
 *
 * This block lives here rather than in ticketOrgMoveLockOrder.test.ts (a
 * deliberate deviation from spec #5783 §9): that file's header makes being
 * schema-free and DB-free a stated property, while this one already imports the
 * Drizzle schema and already carries a structurally identical guard. Both run
 * in the Test API unit job, so the CI outcome is identical.
 */
describe('TICKET_ORG_DENORMALIZED_TABLES completeness (#5783)', () => {
  const allTables = Object.values(schema).filter(
    (v) => v instanceof PgTable,
  ) as PgTable<any>[];

  /** Every Drizzle-declared table carrying BOTH a `ticket_id` and an `org_id` column. */
  function ticketAndOrgScopedTableNames(): string[] {
    return allTables
      .filter((t) => {
        const cols = getColumns(t);
        return cols.some((c) => c.name === 'ticket_id') && cols.some((c) => c.name === 'org_id');
      })
      .map(getTableName)
      .sort();
  }

  /**
   * Tables with both columns that deliberately do NOT move with their ticket.
   * Each entry is a ruling already written down in moveTicketOrg's own source,
   * not a TODO.
   */
  const INTENTIONALLY_NOT_REWRITTEN = new Set<string>([
    // ai_agent_runs (#4642): moveTicketOrg DETACHES the pointer
    // (`ticketId: null`) instead — the run belongs to the org that ran it and
    // is `leave-for-erasure` in the merge registry.
    'ai_agent_runs',
    // ai_operator_task_targets (recipe library E2, #6167) carries ticket_id +
    // org_id but is EXEMPT from TICKET_ORG_DENORMALIZED_TABLES /
    // CUSTOM_ORG_REWRITE_TABLES: its org_id is its task's immutable org_id, so
    // re-stamping it on a ticket move would 23503 against
    // ai_operator_task_targets_task_org_fk. moveTicketOrg detaches ticket_id
    // instead (services/ticketService.ts). It also has a device_id column,
    // which CUSTOM_ORG_REWRITE_TABLES explicitly excludes.
    'ai_operator_task_targets',
    // device_vulnerabilities (#4645): org_id is the DEVICE's org and a device
    // never moves as a side effect of a ticket move, so moveTicketOrg detaches
    // the remediation-ticket pointer rather than re-stamping the finding.
    'device_vulnerabilities',
    // Issued billing history stays stamped with the org that was billed. Its
    // ticket_id FK is ON DELETE SET NULL, so a move never orphans it.
    // (Excluded from the device axis for the identical reason.)
    'invoice_lines',
    // service_deliverable_occurrences (#5573 W02): moveTicketOrg REFUSES the
    // move outright when a ticket is pinned to an occurrence, before the ticket
    // UPDATE — so there is no cross-org row to re-stamp.
    'service_deliverable_occurrences',
    // ticket_drafts rows are DELETED by moveTicketOrg, not re-stamped: their
    // run_id is composite-FK'd to ai_agent_runs(id, org_id) and the run stays
    // in the source org, so re-stamping org_id would trade one 23503 for
    // another. Drafts are ephemeral by design (db/schema/ticketDrafts.ts).
    'ticket_drafts',
  ]);

  it('every table with both ticket_id and org_id is rewritten or documented as exempt', () => {
    const withBoth = ticketAndOrgScopedTableNames();
    // Proves the enumerator actually sees the schema: a silently-empty
    // enumerator would make every assertion below vacuously green.
    expect(
      withBoth.length,
      'the schema enumerator found no ticket+org scoped tables at all — it is broken, not the lists',
    ).toBeGreaterThan(5);

    const registered = new Set<string>(TICKET_ORG_DENORMALIZED_TABLES);
    const missing = withBoth.filter(
      (name) => !registered.has(name) && !INTENTIONALLY_NOT_REWRITTEN.has(name),
    );
    expect(
      missing,
      'A table denormalizing org_id from its ticket is in NEITHER ' +
        'TICKET_ORG_DENORMALIZED_TABLES (services/ticketOrgMoveLockOrder.ts) nor the ' +
        'documented exemption set. Left as-is it strands cross-tenant rows on an org move ' +
        'with no CI signal. Add it to that list AND to CUSTOM_ORG_REWRITE_TABLES ' +
        '(routes/devices/core.ts) with its own hand-written UPDATE in ' +
        `routes/devices/moveOrg.ts, or add it here with the ruling that exempts it.\n\n` +
        `Missing: ${missing.join(', ')}`,
    ).toEqual([]);
  });

  it('names no exemption that no longer has both columns', () => {
    const withBoth = new Set(ticketAndOrgScopedTableNames());
    const stale = [...INTENTIONALLY_NOT_REWRITTEN].filter((name) => !withBoth.has(name));
    expect(
      stale,
      `exemption names a table that no longer has both ticket_id and org_id — drop it: ${stale.join(', ')}`,
    ).toEqual([]);
  });

  it('ticket_checklist_items is registered on both axes', () => {
    // The table this guard was added for. Named explicitly so a regression
    // says what broke rather than just "arrays differ".
    expect([...TICKET_ORG_DENORMALIZED_TABLES]).toContain('ticket_checklist_items');
    expect([...CUSTOM_ORG_REWRITE_TABLES]).toContain('ticket_checklist_items');
  });
});

/**
 * Mirror of the org_id coverage block, for `site_id`.
 *
 * Both write paths that change `devices.site_id` — `POST /devices/:id/move-org`
 * (cross-org move) and `PATCH /devices/:id` (same-org site change) — must
 * rewrite `site_id` on every table in DEVICE_SITE_DENORMALIZED_TABLES inside
 * the same transaction, otherwise child rows stay pinned to the OLD site
 * after the parent device has moved.
 *
 * The list currently contains `elevation_requests`. The drift detector below
 * ensures any future schema PR that adds a `site_id` column to another
 * device-id-scoped table fails CI until the table is added to
 * DEVICE_SITE_DENORMALIZED_TABLES in core.ts.
 *
 * NOTE this detector only guards the CONSTANT against the schema — it cannot
 * verify the route handlers actually consume the constant. Handler-level
 * propagation is covered by behavior tests: moveOrg.test.ts (move-org path)
 * and core.permissions.test.ts (PATCH path).
 */
describe('DEVICE_SITE_DENORMALIZED_TABLES coverage', () => {
  const siteDenormSet = new Set<string>(DEVICE_SITE_DENORMALIZED_TABLES);

  const allTables = Object.values(schema).filter(
    (v) => v instanceof PgTable,
  ) as PgTable<any>[];

  it('includes every table that has both a device_id and a site_id column', () => {
    const missing: string[] = [];

    for (const table of allTables) {
      const name = getTableName(table);
      // Skip the devices table itself — it owns site_id, doesn't denormalize it.
      if (name === 'devices') continue;
      // A table whose org attribution deliberately stays with its source
      // record must retain its site snapshot too; invoice_line_devices is the
      // only such table that currently carries site_id.
      if (name === 'invoice_line_devices') continue;
      // device_ownership_epochs.site_id is the site at epoch START (display
      // only, spec §4.1) and the table is append-only — a site move must
      // never rewrite it (#8203).
      if (name === 'device_ownership_epochs') continue;

      const cols = getColumns(table);
      const hasDeviceId = cols.some((c) => c.name === 'device_id');
      const hasSiteId = cols.some((c) => c.name === 'site_id');
      if (hasDeviceId && hasSiteId && !siteDenormSet.has(name)) {
        missing.push(name);
      }
    }

    expect(
      missing,
      `These tables have BOTH a device_id and a site_id column but are missing ` +
        `from DEVICE_SITE_DENORMALIZED_TABLES in core.ts. Cross-site moves ` +
        `via POST /devices/:id/move-org will strand their rows under the OLD ` +
        `site_id. Add them to DEVICE_SITE_DENORMALIZED_TABLES.\n\nMissing: ${missing.join(', ')}`,
    ).toEqual([]);
  });

  it('only lists tables that still exist in the schema with both columns', () => {
    const tableByName = new Map(allTables.map((t) => [getTableName(t), t] as const));
    const stale: string[] = [];

    for (const name of DEVICE_SITE_DENORMALIZED_TABLES) {
      const table = tableByName.get(name);
      if (!table) {
        stale.push(`${name} (table no longer exists)`);
        continue;
      }
      const cols = getColumns(table);
      const hasDeviceId = cols.some((c) => c.name === 'device_id');
      const hasSiteId = cols.some((c) => c.name === 'site_id');
      if (!hasDeviceId || !hasSiteId) {
        stale.push(`${name} (missing ${!hasDeviceId ? 'device_id' : ''}${!hasDeviceId && !hasSiteId ? ' and ' : ''}${!hasSiteId ? 'site_id' : ''})`);
      }
    }

    expect(
      stale,
      `These entries in DEVICE_SITE_DENORMALIZED_TABLES are stale — remove them ` +
        `or fix the schema.`,
    ).toEqual([]);
  });
});

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../migrations/', import.meta.url));

/**
 * Newest migration that (re)defines breeze_cascade_device_org_id(), resolved
 * the same way autoMigrate applies files — filename `localeCompare` order,
 * last definition wins — and sliced down to that function's body so an
 * unrelated `UPDATE public.ai_agent_runs` elsewhere in the same file (e.g. a
 * scripted backfill) cannot stand in for a statement the body dropped.
 *
 * Resolved dynamically rather than by hardcoded filename so a later migration
 * replacing the function again cannot leave this contract silently asserting
 * a superseded definition. `CREATE FUNCTION` is matched as well as
 * `CREATE OR REPLACE FUNCTION`: a DROP + plain CREATE redefinition counts.
 */
const DEFINES_CASCADE_FN = /CREATE (OR REPLACE )?FUNCTION (public\.)?breeze_cascade_device_org_id/;

let cachedCascadeFn: { name: string; body: string } | undefined;

function newestCascadeFunctionBody(): { name: string; body: string } {
  if (cachedCascadeFn) return cachedCascadeFn;
  const definitions = readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d{4}-.*\.sql$/.test(name))
    .sort((a, b) => a.localeCompare(b))
    .filter((name) => DEFINES_CASCADE_FN.test(readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8')));
  const name = definitions.at(-1);
  expect(name, 'no migration defines breeze_cascade_device_org_id()').toBeTruthy();

  const src = readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8');
  const body = src.match(
    /CREATE (?:OR REPLACE )?FUNCTION (?:public\.)?breeze_cascade_device_org_id[\s\S]*?\n\$\$;/,
  );
  expect(
    body,
    `${name} matched the function-definition pattern but its "AS $$ ... $$;" body could not be sliced out`,
  ).toBeTruthy();

  cachedCascadeFn = { name: name!, body: body![0] };
  return cachedCascadeFn;
}

/**
 * ai_agent_runs run-lineage detach coverage (#3828 branch-review blocker 2).
 *
 * ai_agent_runs deliberately does NOT follow the device on a cross-org move
 * (owner decision 2026-08-23 — see CORE_DEVICE_ORG_DENORMALIZED_TABLES'
 * comment above): run history stays with the SOURCE org, and moveOrg.ts
 * instead severs every FK column that points at a row which DOES move with
 * the device (either the device row itself, or a table returned by
 * getDeviceOrgDenormalizedTables()). Left un-severed, such a column would
 * point across tenants the moment its target is re-stamped to the
 * destination org — exactly the bug this blocker fixes for
 * `anomaly_incident_id`.
 *
 * The detach is duplicated in two places that must stay in sync: moveOrg.ts's
 * UPDATEs and breeze_cascade_device_org_id()'s identical UPDATEs (the DB-side
 * trigger, for direct-SQL/non-route callers). Each site needs TWO statements,
 * not one: `WHERE device_id = <moved>` cannot reach `ticket_id`, because
 * ticket-triggered runs are device-less (trigger_kind 'ticket' stamps
 * ticket_id and leaves device_id NULL), so ticket_id is severed by its own
 * `WHERE ticket_id IN (SELECT id FROM tickets WHERE device_id = <moved>)`
 * statement — the same join shape the ticket_attachments / time_entries /
 * ticket_parts org rewrites already use (#4215).
 *
 * This block derives the expected column set from the ai_agent_runs schema's
 * own FK columns — not a hand-maintained list — and checks BOTH halves of each
 * `UPDATE ai_agent_runs` statement at each site: which columns it nulls AND
 * which predicate it nulls them under. Presence alone is not enough — folding
 * `ticket_id = NULL` back into the device-keyed statement re-introduces #4215
 * (it would null nothing on a device-less run) while still satisfying a plain
 * set-equality check. So the next FK added to this table can neither skip both
 * detach sites the way anomaly_incident_id (#3828) did, nor be severed under a
 * predicate that cannot reach it the way ticket_id (#4215) was.
 *
 * Scope limits worth knowing:
 *  - This guards the DEVICE-move axis only. `moveTicketOrg`
 *    (services/ticketService.ts) moves a TICKET between orgs of the same
 *    partner and does NOT sever ai_agent_runs.ticket_id — same
 *    cross-tenant-pointer class, different axis, and (unlike ticket_drafts /
 *    action_intents there) it does not self-announce via a composite tenant FK,
 *    since ai_agent_runs.ticket_id is a plain single-column FK. Still open.
 *  - Both detach statements are org-blind, by inheritance from the device-keyed
 *    one: a run that already lives in the TARGET org and names the moved ticket
 *    is severed too, even though the pointer would have become legitimate
 *    post-move. Accepted — severing run lineage is the point.
 */
describe('ai_agent_runs run-lineage detach coverage', () => {
  const runsCfg = getTableConfig(aiAgentRuns);
  const denormTableSet = new Set<string>(getDeviceOrgDenormalizedTables());

  // Columns that reference the run's OWN identity, not a row that moves WITH
  // the device — must stay untouched by device-lineage detach.
  const NOT_DEVICE_LINEAGE: ReadonlySet<string> = new Set(['agent_id', 'org_id']);

  // Columns a run can carry while its OWN device_id is NULL, so the device-keyed
  // predicate can never reach them: they must be severed by a statement that
  // joins through their own table instead. `ticket_id` is the known member —
  // trigger_kind 'ticket' runs are device-less (#4215).
  const UNREACHABLE_FROM_DEVICE_ID: ReadonlySet<string> = new Set(['ticket_id']);

  interface RunUpdate {
    setClause: string;
    whereClause: string;
  }

  function deriveExpectedDetachColumns(): string[] {
    const expected: string[] = [];
    for (const fk of runsCfg.foreignKeys) {
      const ref = fk.reference();
      const [column] = ref.columns;
      if (!column) continue;
      if (NOT_DEVICE_LINEAGE.has(column.name)) continue;
      const foreignTableName = getTableName(ref.foreignTable);
      const isDeviceLineage = foreignTableName === 'devices' || denormTableSet.has(foreignTableName);
      if (!isDeviceLineage) continue;
      expected.push(column.name);
    }
    return expected.sort();
  }

  /**
   * Every `UPDATE <tableRef> SET ... WHERE ...` statement in `src`, split into
   * its SET and WHERE halves. `notTerminator` is the character class that ends
   * a statement at this site: a closing backtick for a Drizzle sql`` template,
   * a semicolon for SQL.
   */
  function runUpdateStatements(src: string, tableRef: string, notTerminator: string): RunUpdate[] {
    const re = new RegExp(`UPDATE ${tableRef}\\s+SET ([\\s\\S]*?)\\s*WHERE (${notTerminator}*)`, 'g');
    return [...src.matchAll(re)].map((m) => ({ setClause: m[1]!, whereClause: m[2]!.trim() }));
  }

  function detachedColumns(updates: RunUpdate[]): string[] {
    // `<col> = NULL` inside a SET clause (bulk org_id rewrites use
    // `= <param>`, never `= NULL`, so they cannot be confused for a detach).
    const columns = new Set<string>();
    for (const { setClause } of updates) {
      for (const m of setClause.matchAll(/\b([a-z_]+)\s*=\s*NULL\b/g)) columns.add(m[1]!);
    }
    return [...columns].sort();
  }

  /**
   * Asserts every derived column is severed exactly once, under a predicate
   * that can actually reach the rows carrying it.
   */
  function expectDetachShape(
    updates: RunUpdate[],
    site: string,
    deviceKeyed: RegExp,
    ticketJoin: RegExp,
  ): void {
    for (const column of deriveExpectedDetachColumns()) {
      const carriers = updates.filter((u) =>
        new RegExp(`\\b${column}\\s*=\\s*NULL\\b`).test(u.setClause),
      );
      expect(
        carriers,
        `${site}: expected exactly one statement to null ${column}, found ${carriers.length}`,
      ).toHaveLength(1);
      const { whereClause } = carriers[0]!;
      if (UNREACHABLE_FROM_DEVICE_ID.has(column)) {
        expect(
          whereClause,
          `${site}: ${column} is severed under "${whereClause}". A run can carry ${column} with a NULL device_id, so a device-keyed predicate reaches none of those rows — sever it through its own table's join instead (#4215).`,
        ).toMatch(ticketJoin);
      } else {
        expect(
          whereClause,
          `${site}: ${column} must be severed by the device-keyed statement, not "${whereClause}"`,
        ).toMatch(deviceKeyed);
      }
    }
  }

  const moveOrgSource = () =>
    readFileSync(fileURLToPath(new URL('../../services/deviceOrgMove/moveDeviceOrgInTransaction.ts', import.meta.url)), 'utf8');

  it('sanity: the derived expected set is non-empty and contains every device-lineage column', () => {
    const expected = deriveExpectedDetachColumns();
    expect(expected.length).toBeGreaterThan(0);
    expect(expected).toEqual(
      expect.arrayContaining([
        'device_id',
        'alert_id',
        'session_id',
        'anomaly_incident_id',
        'ticket_id',
      ]),
    );
  });

  it('moveOrg.ts detaches exactly the derived run-lineage columns', () => {
    const updates = runUpdateStatements(moveOrgSource(), 'ai_agent_runs', '[^`]');
    expect(
      updates.length,
      'moveOrg.ts no longer has any "UPDATE ai_agent_runs SET ... WHERE ..." statement — update this test if the statement shape changed intentionally',
    ).toBeGreaterThan(0);

    expect(detachedColumns(updates)).toEqual(deriveExpectedDetachColumns());
  });

  it('moveOrg.ts severs each column under a predicate that reaches it (#4215)', () => {
    expectDetachShape(
      runUpdateStatements(moveOrgSource(), 'ai_agent_runs', '[^`]'),
      'moveOrg.ts',
      /^device_id = \$\{deviceId\}::uuid$/,
      /^ticket_id IN \(SELECT id FROM tickets WHERE device_id = \$\{deviceId\}::uuid\)$/,
    );
  });

  it('breeze_cascade_device_org_id() detaches exactly the derived run-lineage columns', () => {
    const { name, body } = newestCascadeFunctionBody();
    const updates = runUpdateStatements(body, 'public\\.ai_agent_runs', '[^;]');
    expect(
      updates.length,
      `${name} redefines breeze_cascade_device_org_id() but its body has no ai_agent_runs detach statement`,
    ).toBeGreaterThan(0);

    expect(
      detachedColumns(updates),
      `${name} is the newest definition of breeze_cascade_device_org_id() and its ai_agent_runs detach has drifted from moveOrg.ts / the schema's FK columns`,
    ).toEqual(deriveExpectedDetachColumns());
  });

  it('breeze_cascade_device_org_id() severs each column under a predicate that reaches it (#4215)', () => {
    const { name, body } = newestCascadeFunctionBody();
    expectDetachShape(
      runUpdateStatements(body, 'public\\.ai_agent_runs', '[^;]'),
      name,
      /^device_id = NEW\.id$/,
      /^ticket_id IN \(SELECT id FROM public\.tickets WHERE device_id = NEW\.id\)$/,
    );
  });
});

/**
 * action_intents.scope_device_id detach coverage (P2-2 review round 1,
 * Important 2, #4189).
 *
 * Same cross-tenant-pointer class as the ai_agent_runs run-lineage detach
 * above: `action_intents.scope_device_id` is a typed target-scope pointer
 * (migrations/2026-09-23-ai-agents-scheduled-sweeps.sql) that must not keep
 * naming a device once that device moves to a different org. Unlike the
 * ai_agent_runs columns, this is a single column gated to LIVE statuses only
 * (see actionIntents.ts's schema comment for why terminal-status intents are
 * left alone) — a source-text regex assertion on the WHERE clause, not a
 * schema-FK-derived set, since there is only the one column to check.
 *
 * MIRRORED INTO breeze_cascade_device_org_id() SINCE #4454. P2-2 review round 1
 * scoped the original fix to the moveOrg route only, leaving the DB-side
 * trigger — the path every direct-SQL / non-route caller takes, orgMerge's
 * `devices` repoint included — able to move a device out from under a LIVE
 * intent while that intent kept naming it. That is the same documented hole the
 * ai_agent_runs `ticket_id` gap was carried as until #4215 closed it in both
 * sites, and it is closed the same way here. Both sites are asserted below, so
 * a future edit that fixes one and forgets the other goes red.
 *
 * The two cases below are STATIC source assertions and prove only that the
 * statement is present and correctly gated. That the statement actually matches
 * rows — through FORCE ROW LEVEL SECURITY on action_intents, past the
 * `action_intents_block_content_update()` immutability trigger, and past
 * `action_intents_scope_device_chk` — needs a real server and lives in
 * `src/__tests__/integration/deviceMoveOrgIntentScopeTombstone.integration.test.ts`.
 */
describe('action_intents.scope_device_id detach coverage', () => {
  it('moveOrg.ts tombstones scope_device_id for the moved device, scoped to live statuses', () => {
    const moveOrgPath = fileURLToPath(new URL('../../services/deviceOrgMove/moveDeviceOrgInTransaction.ts', import.meta.url));
    const src = readFileSync(moveOrgPath, 'utf8');

    const match = src.match(
      /UPDATE action_intents SET scope_device_id = NULL\s+WHERE scope_device_id = \$\{deviceId\}::uuid\s+AND status IN \(([^)]+)\)/,
    );
    expect(
      match,
      'moveOrg.ts no longer has the expected "UPDATE action_intents SET scope_device_id = NULL ... WHERE scope_device_id = ... AND status IN (...)" statement — update this test if the statement shape changed intentionally',
    ).toBeTruthy();

    // Assert the WHERE's status filter, not just that some UPDATE ran — a
    // detach that fired unconditionally (e.g. dropping the status filter)
    // would tombstone a COMPLETED intent's historical target too, which the
    // schema comment explicitly says must not happen.
    const statuses = match![1]!
      .split(',')
      .map((s) => s.trim().replace(/^'|'$/g, ''));
    expect(statuses.sort()).toEqual(['approved', 'executing', 'pending_approval']);
  });

  it('breeze_cascade_device_org_id() mirrors the tombstone, scoped to the same live statuses (#4454)', () => {
    const { name, body } = newestCascadeFunctionBody();

    const match = body.match(
      /UPDATE public\.action_intents\s+SET scope_device_id = NULL\s+WHERE scope_device_id = NEW\.id\s+AND status IN \(([^)]+)\)/,
    );
    expect(
      match,
      `${name} is the newest definition of breeze_cascade_device_org_id() and its body has no "UPDATE public.action_intents SET scope_device_id = NULL WHERE scope_device_id = NEW.id AND status IN (...)" statement — a device org-move that bypasses the moveOrg route would leave a LIVE intent pointing at a device now in another tenant (#4454)`,
    ).toBeTruthy();

    // Same reasoning as the route assertion above: an unconditional detach
    // would rewrite a COMPLETED intent's historical target.
    const statuses = match![1]!
      .split(',')
      .map((s) => s.trim().replace(/^'|'$/g, ''));
    expect(
      statuses.sort(),
      `${name}'s action_intents tombstone has drifted from moveOrg.ts's status gate`,
    ).toEqual(['approved', 'executing', 'pending_approval']);
  });

  // A CONVENTION guard, not a behavioural one — worth being honest about.
  // `action_intents` is not returned by breeze_device_child_orgid_tables() (its
  // device pointer is `scope_device_id`, not `device_id`), so the generic loop
  // cannot reach these rows and moving the statement after it would not change
  // what the trigger does today. What this pins is that the trigger's internal
  // order keeps mirroring moveOrg.ts's, which is the property that made the
  // tickets requester detach — where placement IS load-bearing, because the
  // re-stamp is the statement that trips its constraint — easy to get right.
  it('places the tombstone BEFORE the generic device-child org re-stamp loop', () => {
    const { name, body } = newestCascadeFunctionBody();
    const tombstone = body.indexOf('UPDATE public.action_intents');
    const loop = body.indexOf('breeze_device_child_orgid_tables()');
    expect(tombstone, `${name}: no action_intents tombstone found`).toBeGreaterThan(-1);
    expect(loop, `${name}: no device-child re-stamp loop found`).toBeGreaterThan(-1);
    expect(
      tombstone,
      `${name}: the action_intents tombstone must run before the generic re-stamp loop, mirroring moveOrg.ts's internal order`,
    ).toBeLessThan(loop);
  });
});

/**
 * action_intents.scope_ticket_id detach coverage (#4792).
 *
 * Worse version of the scope_device_id gap above: `tickets` IS returned by
 * breeze_device_child_orgid_tables(), so the generic re-stamp loop rewrites
 * tickets.org_id for every ticket bound to the moved device.
 * `action_intents_scope_ticket_org_fk` (composite FK (scope_ticket_id, org_id)
 * -> tickets(id, org_id), DEFERRABLE INITIALLY IMMEDIATE, no ON UPDATE clause)
 * does not gate on status, so ANY remaining scope_ticket_id pointer — live or
 * terminal — 23503s the instant the loop's own tickets UPDATE runs, aborting
 * the whole move. Unlike scope_device_id this is unconditional: no status
 * filter, matching moveTicketOrg's identical ticket-axis detach
 * (services/ticketService.ts).
 *
 * Both sites are asserted below, same "a future edit that fixes one and
 * forgets the other goes red" contract as the scope_device_id block above.
 *
 * These are STATIC source assertions only. That the statement actually
 * matches rows and the move no longer 23503s needs a real server and lives in
 * `src/__tests__/integration/deviceMoveOrgTicketScopeTombstone.integration.test.ts`.
 */
describe('action_intents.scope_ticket_id detach coverage (#4792)', () => {
  it('moveOrg.ts tombstones scope_ticket_id for tickets bound to the moved device, all statuses', () => {
    const moveOrgPath = fileURLToPath(new URL('../../services/deviceOrgMove/moveDeviceOrgInTransaction.ts', import.meta.url));
    const src = readFileSync(moveOrgPath, 'utf8');

    const match = src.match(
      /UPDATE action_intents SET scope_ticket_id = NULL\s+WHERE scope_ticket_id IN \(SELECT id FROM tickets WHERE device_id = \$\{deviceId\}::uuid\)/,
    );
    expect(
      match,
      'moveOrg.ts no longer has the expected "UPDATE action_intents SET scope_ticket_id = NULL ... WHERE scope_ticket_id IN (SELECT id FROM tickets WHERE device_id = ...)" statement — update this test if the statement shape changed intentionally',
    ).toBeTruthy();

    // Unlike scope_device_id, this FK does not gate on status — a status
    // filter here would leave a terminal-status intent's pointer in place to
    // 23503 on the very next unrelated UPDATE. Assert the absence explicitly
    // so a copy-paste of the scope_device_id statement (which DOES filter by
    // status) is caught.
    expect(
      match![0],
      'the scope_ticket_id tombstone must be unconditional (no status filter) — action_intents_scope_ticket_org_fk does not gate on status',
    ).not.toMatch(/status/i);
  });

  it('breeze_cascade_device_org_id() mirrors the tombstone, unconditionally (#4792)', () => {
    const { name, body } = newestCascadeFunctionBody();

    const match = body.match(
      /UPDATE public\.action_intents\s+SET scope_ticket_id = NULL\s+WHERE scope_ticket_id IN \(SELECT id FROM public\.tickets WHERE device_id = NEW\.id\)/,
    );
    expect(
      match,
      `${name} is the newest definition of breeze_cascade_device_org_id() and its body has no "UPDATE public.action_intents SET scope_ticket_id = NULL WHERE scope_ticket_id IN (SELECT id FROM public.tickets WHERE device_id = NEW.id)" statement — a device org-move that bypasses the moveOrg route (e.g. orgMerge's raw UPDATE devices) would 23503 on action_intents_scope_ticket_org_fk and abort the move whenever the device has a ticket-scoped intent (#4792)`,
    ).toBeTruthy();

    expect(
      match![0],
      `${name}'s action_intents scope_ticket_id tombstone must be unconditional (no status filter), matching moveOrg.ts`,
    ).not.toMatch(/status/i);
  });

  it('places the tombstone BEFORE the generic device-child org re-stamp loop (load-bearing: tickets IS in that loop)', () => {
    const { name, body } = newestCascadeFunctionBody();
    const tombstone = body.indexOf('SET scope_ticket_id = NULL');
    const loop = body.indexOf('breeze_device_child_orgid_tables()');
    expect(tombstone, `${name}: no scope_ticket_id tombstone found`).toBeGreaterThan(-1);
    expect(loop, `${name}: no device-child re-stamp loop found`).toBeGreaterThan(-1);
    expect(
      tombstone,
      `${name}: the scope_ticket_id tombstone must run before the generic re-stamp loop — unlike scope_device_id's placement (a convention guard only), THIS ordering is load-bearing: tickets IS in breeze_device_child_orgid_tables(), so the loop's own tickets UPDATE is the statement that trips action_intents_scope_ticket_org_fk if the tombstone hasn't run first`,
    ).toBeLessThan(loop);
  });

  // moveOrg.ts's OWN copy of this statement is just as load-bearing as the
  // trigger's: `tickets` is in getDeviceOrgDenormalizedTables(), which the
  // route's "Rewrite the denormalized org_id" loop below iterates too. A
  // reorder that moved the route's UPDATE below that loop would 23503 in
  // exactly the same way the trigger would, but nothing short of the (slower,
  // integration-job-only) real-Postgres test would have caught it without
  // this check.
  it('moveOrg.ts places its own tombstone BEFORE the denormalized-table re-stamp loop', () => {
    const moveOrgPath = fileURLToPath(new URL('../../services/deviceOrgMove/moveDeviceOrgInTransaction.ts', import.meta.url));
    const src = readFileSync(moveOrgPath, 'utf8');
    const tombstone = src.indexOf('UPDATE action_intents SET scope_ticket_id = NULL');
    // NOT a bare `indexOf('getDeviceOrgDenormalizedTables()')` — that also
    // matches the top-of-file `import { getDeviceOrgDenormalizedTables, ... }`
    // statement, which always precedes everything. Anchor on the actual loop.
    const loop = src.indexOf('for (const table of getDeviceOrgDenormalizedTables())');
    expect(tombstone, 'moveOrg.ts: no scope_ticket_id tombstone found').toBeGreaterThan(-1);
    expect(loop, 'moveOrg.ts: no getDeviceOrgDenormalizedTables() loop found').toBeGreaterThan(-1);
    expect(
      tombstone,
      'moveOrg.ts: the scope_ticket_id tombstone must run before the getDeviceOrgDenormalizedTables() loop — that loop is what re-stamps tickets.org_id and trips action_intents_scope_ticket_org_fk if the tombstone has not run first',
    ).toBeLessThan(loop);
  });
});

/**
 * device_vulnerabilities.ticket_id detach coverage (#4645, device axis).
 *
 * `device_vulnerabilities` IS returned by breeze_device_child_orgid_tables()
 * / getDeviceOrgDenormalizedTables(), so the generic re-stamp loop already
 * moves a finding's org_id to the destination org unconditionally — the
 * finding always travels with its device. Its remediation ticket does not:
 * `POST /vulnerabilities/tickets` (routes/vulnerabilities.ts) creates the
 * ticket org-scoped only and never sets tickets.device_id, so the SAME loop
 * (which also re-stamps `tickets` for any ticket bound to the moved device)
 * never reaches it — it stays behind in the source org.
 *
 * Unlike scope_ticket_id above, `ticket_id` is a PLAIN single-column FK
 * (`ON DELETE SET NULL`, not composite tenant-FK'd), so this is a tenancy-
 * hygiene detach, not a 23503-avoidance one — and the ORDERING requirement is
 * the OPPOSITE of scope_ticket_id's: this statement must run AFTER the
 * generic loop, not before, because it compares against the referenced
 * ticket's ACTUAL (possibly just-restamped) org_id. Checked before the loop,
 * a ticket bound to the SAME moving device (still holding its stale source
 * org_id at that point) would be wrongly nulled even though it is about to
 * become valid once the loop restamps it.
 *
 * These are STATIC source assertions only. That the statement actually
 * matches rows (and correctly SPARES a same-device-bound ticket) against a
 * real server lives in
 * `src/__tests__/integration/deviceMoveOrgVulnerabilityTicketDetach.integration.test.ts`.
 * The ticket-axis twin (moveTicketOrg's own detach, services/ticketService.ts)
 * has no SQL trigger counterpart and is covered only by
 * `src/__tests__/integration/ticket-move-org.integration.test.ts`.
 */
describe('device_vulnerabilities.ticket_id detach coverage (#4645)', () => {
  it('moveOrg.ts detaches a stale ticket_id, keyed off the ticket\'s own (post-restamp) org_id', () => {
    const moveOrgPath = fileURLToPath(new URL('../../services/deviceOrgMove/moveDeviceOrgInTransaction.ts', import.meta.url));
    const src = readFileSync(moveOrgPath, 'utf8');

    const match = src.match(
      /UPDATE device_vulnerabilities dv SET ticket_id = NULL\s+FROM tickets t\s+WHERE dv\.device_id = \$\{deviceId\}::uuid\s+AND dv\.ticket_id = t\.id\s+AND t\.org_id IS DISTINCT FROM \$\{targetOrgId\}::uuid/,
    );
    expect(
      match,
      'moveOrg.ts no longer has the expected device_vulnerabilities.ticket_id detach statement — update this test if the statement shape changed intentionally',
    ).toBeTruthy();
  });

  it('breeze_cascade_device_org_id() mirrors the detach', () => {
    const { name, body } = newestCascadeFunctionBody();

    const match = body.match(
      /UPDATE public\.device_vulnerabilities dv\s+SET ticket_id = NULL\s+FROM public\.tickets t\s+WHERE dv\.device_id = NEW\.id\s+AND dv\.ticket_id = t\.id\s+AND t\.org_id IS DISTINCT FROM NEW\.org_id/,
    );
    expect(
      match,
      `${name} is the newest definition of breeze_cascade_device_org_id() and its body has no device_vulnerabilities.ticket_id detach statement — a device org-move that bypasses the moveOrg route (e.g. orgMerge's raw UPDATE devices) would leave a stale cross-org ticket_id on every finding whose device moves (#4645)`,
    ).toBeTruthy();
  });

  it('places the detach AFTER the generic device-child org re-stamp loop (load-bearing: reversed from scope_ticket_id)', () => {
    const { name, body } = newestCascadeFunctionBody();
    const detach = body.indexOf('UPDATE public.device_vulnerabilities dv');
    const loop = body.indexOf('breeze_device_child_orgid_tables()');
    expect(detach, `${name}: no device_vulnerabilities.ticket_id detach found`).toBeGreaterThan(-1);
    expect(loop, `${name}: no device-child re-stamp loop found`).toBeGreaterThan(-1);
    expect(
      detach,
      `${name}: the device_vulnerabilities.ticket_id detach must run AFTER the generic re-stamp loop — it compares against the referenced ticket's post-restamp org_id, so checking earlier would see a same-device-bound ticket's stale SOURCE org and wrongly null a link that the loop is about to make valid`,
    ).toBeGreaterThan(loop);
  });

  it('moveOrg.ts places its own detach AFTER the denormalized-table re-stamp loop', () => {
    const moveOrgPath = fileURLToPath(new URL('../../services/deviceOrgMove/moveDeviceOrgInTransaction.ts', import.meta.url));
    const src = readFileSync(moveOrgPath, 'utf8');
    const detach = src.indexOf('UPDATE device_vulnerabilities dv SET ticket_id = NULL');
    const loop = src.indexOf('for (const table of getDeviceOrgDenormalizedTables())');
    expect(detach, 'moveOrg.ts: no device_vulnerabilities.ticket_id detach found').toBeGreaterThan(-1);
    expect(loop, 'moveOrg.ts: no getDeviceOrgDenormalizedTables() loop found').toBeGreaterThan(-1);
    expect(
      detach,
      'moveOrg.ts: the device_vulnerabilities.ticket_id detach must run AFTER the getDeviceOrgDenormalizedTables() loop — see the trigger-ordering comment above for why this is reversed from scope_ticket_id',
    ).toBeGreaterThan(loop);
  });
});

/**
 * device_group_memberships cross-org detach coverage (#3182).
 *
 * `device_group_memberships` is tenant-scoped by its own `org_id` column
 * alone; nothing tied its `group_id` to that same org. A cross-org device move
 * PRODUCED the resulting forged shape, because the table qualifies for
 * `breeze_device_child_orgid_tables()`'s auto-discovery and so had its org_id
 * re-stamped to the target org while its group_id kept naming the SOURCE org's
 * group. Two system-context readers then dereferenced those rows by group_id.
 *
 * The structural fix is the deferred group-owner trigger (#10521 W1) plus
 * the composite device FK `(device_id, org_id) -> devices(id, org_id)`,
 * which means memberships must be DELETED on a move rather than
 * re-stamped, before the generic re-stamp loop that would otherwise 23503.
 *
 * The DEVICE-axis FK's deferrability is the one non-stylistic detail here and
 * is pinned below: it references `devices(id, org_id)`, so the `UPDATE devices
 * SET org_id` statement fires its RI check as an AFTER-row constraint trigger
 * on `devices` — the same queue, at the same moment, as
 * `breeze_cascade_device_org_id()`, whose detach is what makes the check pass.
 * Same-timing AFTER-row triggers run in trigger-NAME order, which no migration
 * controls, so INITIALLY DEFERRED (not IMMEDIATE) is what actually makes the
 * move deterministic. A BEFORE trigger cannot substitute: memberships carry
 * `breeze_touch_devices_after_membership_delete`, which UPDATEs `devices`, so
 * deleting them before the row update aborts with SQLSTATE 27000.
 *
 * These are STATIC source assertions only. That the move actually stops
 * 23503ing, that the rows really disappear, and that the merge fence spares
 * them all need a real server and live in
 * `src/__tests__/integration/deviceGroupMembershipTenantFks.integration.test.ts`.
 */
describe('device_group_memberships cross-org detach coverage (#3182)', () => {
  const membershipFkStatements = () =>
    readdirSync(MIGRATIONS_DIR)
      .filter((name) => /^\d{4}-.*\.sql$/.test(name))
      .map((name) => readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8'))
      .join('\n');

  it('pins the deferred membership owner trigger', () => {
    const migrations = readdirSync(MIGRATIONS_DIR)
      .filter((name) => /^\d{4}-.*\.sql$/.test(name))
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({ name, body: readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8') }));
    const latest = [...migrations].reverse().find(({ body }) =>
      /CREATE CONSTRAINT TRIGGER device_group_memberships_group_owner_check\b/.test(body));
    expect(latest, 'no migration creates the membership owner trigger (#10521 W1)').toBeDefined();
    const statement = latest!.body.match(
      /CREATE CONSTRAINT TRIGGER device_group_memberships_group_owner_check[\s\S]*?;/,
    )![0].replace(/\s+/g, ' ');
    expect(statement).toContain('DEFERRABLE INITIALLY DEFERRED');
    expect(statement).toContain('FOR EACH ROW');
    expect(migrations.some(({ name, body }) => name.localeCompare(latest!.name) >= 0
      && /DROP CONSTRAINT IF EXISTS device_group_memberships_group_org_fk\b/.test(body)),
    'the replacement must drop the group-axis composite FK in the same or a later migration').toBe(true);
  });

  it('declares the device-axis composite FK INITIALLY DEFERRED, not IMMEDIATE', () => {
    const match = membershipFkStatements().match(
      /ADD CONSTRAINT device_group_memberships_device_org_fk[\s\S]{0,400}?;/,
    );
    expect(match, 'no migration adds device_group_memberships_device_org_fk (#3182)').toBeTruthy();
    const ddl = match![0].replace(/\s+/g, ' ');
    expect(ddl).toContain('REFERENCES public.devices (id, org_id)');
    expect(
      ddl,
      'device_group_memberships_device_org_fk must be INITIALLY DEFERRED: it references devices(id, org_id), so `UPDATE devices SET org_id` fires its RI check in the SAME after-row queue as breeze_cascade_device_org_id(), whose detach is what makes the check pass — and same-timing after-row triggers run in trigger-NAME order, which this migration does not control. IMMEDIATE would leave every cross-org device move riding on that coincidence',
    ).toContain('DEFERRABLE INITIALLY DEFERRED');
  });

  it('breeze_cascade_device_org_id() detaches the memberships before the generic re-stamp loop', () => {
    const { name, body } = newestCascadeFunctionBody();
    const detach = body.indexOf('DELETE FROM public.device_group_memberships WHERE device_id = NEW.id');
    const loop = body.indexOf('breeze_device_child_orgid_tables()');
    expect(
      detach,
      `${name} is the newest definition of breeze_cascade_device_org_id() and its body has no device_group_memberships detach — a device org-move that bypasses the moveOrg route (e.g. orgMerge's raw UPDATE devices) would re-stamp memberships onto a SOURCE-org group and 23503 on device_group_memberships_group_owner_check (#10521 W1)`,
    ).toBeGreaterThan(-1);
    expect(
      detach,
      `${name}: the device_group_memberships detach must run BEFORE the generic re-stamp loop — the loop creates the invalid owner checked by the deferred trigger`,
    ).toBeLessThan(loop);
  });

  it('skips the detach while the source org is fenced for a merge', () => {
    const { name, body } = newestCascadeFunctionBody();
    const detachIdx = body.indexOf('DELETE FROM public.device_group_memberships');
    expect(detachIdx, `${name}: no device_group_memberships detach found`).toBeGreaterThan(-1);
    const guarded = body.slice(Math.max(0, detachIdx - 400), detachIdx);
    expect(
      guarded.replace(/\s+/g, ' '),
      `${name}: the detach must be skipped when the SOURCE org is status='merging' — a merge moves devices AND their groups to the same survivor org together (orgMergeRegistry REPOINT_TABLES) and the memberships must survive it`,
    ).toMatch(/o\.id = OLD\.org_id AND o\.status::text = 'merging'/);
  });

  it('moveOrg.ts mirrors the detach, before its own re-stamp loop', () => {
    const moveOrgPath = fileURLToPath(new URL('../../services/deviceOrgMove/moveDeviceOrgInTransaction.ts', import.meta.url));
    const src = readFileSync(moveOrgPath, 'utf8');
    const detach = src.indexOf('DELETE FROM device_group_memberships WHERE device_id =');
    const loop = src.indexOf('for (const table of getDeviceOrgDenormalizedTables())');
    expect(detach, 'moveOrg.ts: no device_group_memberships detach found (#3182)').toBeGreaterThan(-1);
    expect(
      detach,
      'moveOrg.ts: the device_group_memberships detach must run BEFORE the getDeviceOrgDenormalizedTables() loop, mirroring the trigger\'s internal order',
    ).toBeLessThan(loop);
  });

  it('keeps device_group_memberships in the denormalized re-stamp list as a backstop', () => {
    expect(
      deviceOrgDenormalizedTables,
      'device_group_memberships stays in getDeviceOrgDenormalizedTables(): the loop UPDATE matches nothing once the detach above has run, and is retained as the backstop for any devices.org_id writer that reaches the loop without it (#3182)',
    ).toContain('device_group_memberships');
  });
});

/**
 * device_group_admissions follow memberships on a device org move (#13824).
 *
 * An admission is a person's decision about a device record in its org. A
 * move ends it: `breeze_cascade_device_org_id()` deletes the rows next to the
 * membership detach, inside the same merge fence and before the generic
 * re-stamp loop, and the device-axis composite FK is INITIALLY DEFERRED for
 * the same reason the membership one is. Static source assertions; the live
 * behaviour is in `deviceGroupAdmissionsTenancy.integration.test.ts`.
 */
describe('device_group_admissions device org move coverage (#13824)', () => {
  const migrations = () => readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d{4}-.*\.sql$/.test(name))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({ name, body: readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8') }));

  it('declares the device-axis composite FK INITIALLY DEFERRED and the owner trigger deferred', () => {
    const all = migrations().map(({ body }) => body).join('\n');
    const fk = all.match(/CONSTRAINT device_group_admissions_device_org_fk FOREIGN KEY \(device_id, org_id\)\s+REFERENCES public\.devices \(id, org_id\)[^,;)]*/);
    expect(fk, 'no migration declares device_group_admissions_device_org_fk').toBeTruthy();
    expect(fk![0].replace(/\s+/g, ' ')).toContain('REFERENCES public.devices (id, org_id) DEFERRABLE INITIALLY DEFERRED');
    const trigger = all.match(/CREATE CONSTRAINT TRIGGER device_group_admissions_group_owner_check[\s\S]*?;/);
    expect(trigger, 'no migration creates the admission owner trigger').toBeTruthy();
    expect(trigger![0].replace(/\s+/g, ' ')).toContain('DEFERRABLE INITIALLY DEFERRED');
  });

  it('breeze_cascade_device_org_id() deletes the admissions inside the merge fence, before the generic re-stamp loop', () => {
    const { name, body } = newestCascadeFunctionBody();
    const detach = body.indexOf('DELETE FROM public.device_group_admissions WHERE device_id = NEW.id');
    const loop = body.indexOf('breeze_device_child_orgid_tables()');
    expect(detach, `${name}: no device_group_admissions delete in the newest breeze_cascade_device_org_id()`).toBeGreaterThan(-1);
    expect(detach, `${name}: the admissions delete must run before the generic re-stamp loop`).toBeLessThan(loop);
    const membershipDetach = body.indexOf('DELETE FROM public.device_group_memberships WHERE device_id = NEW.id');
    const fenceEnd = body.indexOf('END IF;', membershipDetach);
    expect(detach, `${name}: the admissions delete belongs in the membership detach's merge fence`).toBeGreaterThan(membershipDetach);
    expect(detach).toBeLessThan(fenceEnd);
    const secondPass = body.indexOf('DELETE FROM public.device_group_admissions dga');
    expect(secondPass, `${name}: no admissions second pass after the generic loop`).toBeGreaterThan(loop);
  });

  it('the move engine deletes the admissions itself, before the org flip that fires the trigger', () => {
    const src = readFileSync(fileURLToPath(new URL('../../services/deviceOrgMove/moveDeviceOrgInTransaction.ts', import.meta.url)), 'utf8');
    const detach = src.indexOf('await deleteDeviceAdmissions(tx, deviceId)');
    const flip = src.indexOf('.update(devices)\n    .set({\n      orgId: targetOrgId');
    const loop = src.indexOf('for (const table of getDeviceOrgDenormalizedTables())');
    expect(detach, 'moveDeviceOrgInTransaction.ts: no admissions delete found').toBeGreaterThan(-1);
    expect(flip, 'moveDeviceOrgInTransaction.ts: the org flip was not found').toBeGreaterThan(-1);
    expect(detach, 'the admissions delete must run before the flip, or the trigger ends them without an audit row').toBeLessThan(flip);
    expect(detach).toBeLessThan(loop);
    // The engine runs inside its callers' savepoints and retries, so it returns
    // the ended rows and the callers audit them once the move is final.
    expect(src, 'moveDeviceOrgInTransaction.ts must not register the admission audit itself').not.toContain('auditEndedAdmissions(');
    for (const caller of ['../../routes/devices/moveOrg.ts', '../../services/unassignedPool/assignParkedDevice.ts']) {
      const body = readFileSync(fileURLToPath(new URL(caller, import.meta.url)), 'utf8');
      expect(body, `${caller} audits the admissions the move ended`).toContain("auditEndedAdmissions(");
    }
  });

  it('keeps device_group_admissions in the denormalized re-stamp list as a backstop', () => {
    expect(deviceOrgDenormalizedTables).toContain('device_group_admissions');
  });
});

/**
 * #4622 — `manual_assets` cross-org detach.
 *
 * `manual_assets` is org-scoped hand-entered inventory that may point at the
 * agent device an engineer later installed, through the composite FK
 * `(linked_device_id, org_id) -> devices(id, org_id)`. It has NO `device_id`
 * column, so the generic re-stamp loop cannot reach it, and it is deliberately
 * absent from `CORE_DEVICE_ORG_DENORMALIZED_TABLES` — a link-only table is not
 * device-managed, and the "all listed tables are also device-managed"
 * assertion above would report it as an orphan.
 *
 * Once the device leaves the org the link is not merely stale but
 * unrepresentable, so the route nulls it. Placement is load-bearing and
 * STRICTER than the `device_group_memberships` precedent above:
 * `device_group_memberships_device_org_fk` is DEFERRABLE INITIALLY DEFERRED, so
 * its detach may sit after the `devices` row flip.
 * `manual_assets_linked_device_org_fk` is DEFERRABLE INITIALLY IMMEDIATE (the
 * CLAUDE.md default for a composite FK referencing an `org_id` column), so its
 * referential check fires at the end of the `UPDATE devices SET org_id`
 * statement itself — a detach placed after that flip is already too late and
 * the move aborts with 23503. Hence: BEFORE the devices update, not merely
 * before the loop.
 *
 * No mirror in `breeze_cascade_device_org_id()`: that trigger runs in the same
 * after-row queue as the IMMEDIATE RI check, so its ordering relative to the
 * check is decided by trigger name and could not be relied on. The only other
 * writer of `devices.org_id` is the org merge, which runs `SET CONSTRAINTS ALL
 * DEFERRED` and re-points `manual_assets` wholesale via `orgMergeRegistry`
 * REPOINT_TABLES — a merge must NOT detach.
 *
 * These are STATIC source assertions. That the move really stops 23503ing is
 * proved against live Postgres in
 * `src/__tests__/integration/manualAssetsRls.integration.test.ts`.
 */
describe('manual_assets cross-org detach coverage (#4622)', () => {
  const moveOrgSource = () =>
    readFileSync(fileURLToPath(new URL('../../services/deviceOrgMove/moveDeviceOrgInTransaction.ts', import.meta.url)), 'utf8');

  it('moveOrg.ts nulls manual_assets.linked_device_id for the moved device', () => {
    expect(moveOrgSource()).toMatch(
      /UPDATE manual_assets SET linked_device_id = NULL\s+WHERE linked_device_id = \$\{deviceId\}::uuid/,
    );
  });

  it('places the detach BEFORE the generic denormalized re-stamp loop', () => {
    const src = moveOrgSource();
    const detach = src.indexOf('UPDATE manual_assets SET linked_device_id = NULL');
    const loop = src.indexOf('for (const table of getDeviceOrgDenormalizedTables())');
    expect(detach, 'moveOrg.ts: no manual_assets detach found (#4622)').toBeGreaterThan(-1);
    expect(detach).toBeLessThan(loop);
  });

  it('places the detach BEFORE the devices row flip (the IMMEDIATE FK check fires there)', () => {
    const src = moveOrgSource();
    const detach = src.indexOf('UPDATE manual_assets SET linked_device_id = NULL');
    const flip = src.indexOf('.update(devices)');
    expect(flip, 'moveOrg.ts: no devices row flip found').toBeGreaterThan(-1);
    expect(
      detach,
      'manual_assets_linked_device_org_fk is INITIALLY IMMEDIATE, so its check fires at the end of the `UPDATE devices SET org_id` statement — a detach after the flip is too late and the move 23503s',
    ).toBeLessThan(flip);
  });

  it('declares the link FK composite and DEFERRABLE INITIALLY IMMEDIATE', () => {
    const ddl = readdirSync(MIGRATIONS_DIR)
      .filter((name) => /^\d{4}-.*\.sql$/.test(name))
      .map((name) => readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8'))
      .join('\n')
      .match(/ADD CONSTRAINT manual_assets_linked_device_org_fk[\s\S]{0,400}?;/);
    expect(ddl, 'no migration adds manual_assets_linked_device_org_fk (#4622)').toBeTruthy();
    const flat = ddl![0].replace(/\s+/g, ' ');
    expect(flat).toContain('REFERENCES devices(id, org_id)');
    expect(
      flat,
      'the org merge runs SET CONSTRAINTS ALL DEFERRED and re-points parent and child org_id in separate statements; orgLifecycleFoundations.integration.test.ts rejects any non-deferrable FK referencing a parent org_id',
    ).toContain('DEFERRABLE INITIALLY IMMEDIATE');
  });

  it('is not registered as an org-denormalized table (link-only, not device-managed)', () => {
    expect(DEVICE_ORG_DENORMALIZED_TABLES).not.toContain('manual_assets');
    expect(deviceOrgDenormalizedTables).not.toContain('manual_assets');
  });
});

// ============================================================================
// #5022 W01 Task 13 — the device-move AI-origin detach, route-local mirror.
//
// `script_executions` IS re-stamped to the target org (it is in
// CORE_DEVICE_ORG_DENORMALIZED_TABLES), but `ai_agent_runs` deliberately is NOT
// and `ai_sessions` is re-stamped only when device-bound. So a moved execution
// can end up pointing at a session or run in a DIFFERENT tenant.
// ============================================================================
describe('device move severs cross-tenant AI origin pointers (#5022 W01)', () => {
  const moveOrgPath = fileURLToPath(new URL('../../services/deviceOrgMove/moveDeviceOrgInTransaction.ts', import.meta.url));

  it('moveOrg nulls ai_session_id and ai_agent_run_id on script_executions', () => {
    const src = readFileSync(moveOrgPath, 'utf8');

    expect(
      src.replace(/\s+/g, ' '),
      'a moved execution would otherwise point at a session or run in the SOURCE tenant',
    ).toMatch(/UPDATE script_executions SET ai_session_id = NULL, ai_agent_run_id = NULL/);
  });

  it('RETAINS ai_initiator_kind — the fact survives the move, the pointer does not', () => {
    const src = readFileSync(moveOrgPath, 'utf8');

    expect(src).not.toMatch(/SET[^;]*ai_initiator_kind\s*=\s*NULL/);
  });

  it('the trigger half carries the same statement, so a direct org_id UPDATE is covered too', () => {
    const ddl = readdirSync(MIGRATIONS_DIR)
      .filter((name) => /^\d{4}-.*\.sql$/.test(name))
      .map((name) => readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8'))
      .join('\n')
      .replace(/\s+/g, ' ');

    expect(
      ddl,
      'breeze_cascade_device_org_id() must mirror the route, or a fix-up script that writes devices.org_id directly strands a cross-tenant pointer',
    ).toMatch(/UPDATE public\.script_executions SET ai_session_id = NULL, ai_agent_run_id = NULL/);
  });
});

/**
 * ticket_links (#7900 W02) — the one ticket child the schema-derived
 * completeness check above CANNOT see: it has two ticket legs
 * (source_ticket_id, target_ticket_id) and no literal `ticket_id`, so it is
 * neither re-stamped nor discovered. A link whose ticket moves would leave
 * legs in two orgs, which its composite FKs forbid, so BOTH movers delete
 * every link touching a moved ticket and defer both FKs by name (the device
 * axis re-stamps tickets.org_id inside the devices UPDATE trigger, long
 * before its child tail runs). Pinned statically here because a missing
 * leg or a missing deferral only fails on a real move of a linked ticket.
 */
describe('ticket_links on both org movers (#7900 W02)', () => {
  const flat = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8').replace(/\s+/g, ' ');
  const sources = [
    ['moveTicketOrg', flat('../../services/ticketService.ts')],
    ['moveDeviceOrgInTransaction', flat('../../services/deviceOrgMove/moveDeviceOrgInTransaction.ts')],
  ] as const;

  it('the schema gives ticket_links two ticket legs and no ticket_id (why discovery misses it)', () => {
    const cols = getTableConfig(schema.ticketLinks).columns.map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['org_id', 'source_ticket_id', 'target_ticket_id']));
    expect(cols).not.toContain('ticket_id');
  });

  for (const [axis, src] of sources) {
    it(`${axis} defers both ticket_links FKs by name`, () => {
      // The executed statements only (sql`…` templates), not prose comments.
      const setConstraints = src.match(/sql`SET CONSTRAINTS [^`]* DEFERRED`/g) ?? [];
      expect(setConstraints.length).toBeGreaterThan(0);
      for (const stmt of setConstraints) {
        expect(stmt).toContain('ticket_links_source_org_fk');
        expect(stmt).toContain('ticket_links_target_org_fk');
      }
    });

    it(`${axis} deletes links on BOTH legs of a moved ticket`, () => {
      const del = src.match(/DELETE FROM ticket_links WHERE [^`]*/)?.[0] ?? '';
      expect(del).toMatch(/source_ticket_id/);
      expect(del).toMatch(/target_ticket_id/);
      expect(del).toMatch(/RETURNING/);
    });
  }
});
