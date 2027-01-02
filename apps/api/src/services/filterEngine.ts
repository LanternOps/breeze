import { and, eq, ne, or, not, gt, gte, lt, lte, like, ilike, inArray, isNull, isNotNull, sql, SQL } from 'drizzle-orm';
import { db } from '../db';
import { readPriorMs } from '../db/lockTimeout';
import { sqlTextArray, sqlUuidArray, sqlValue } from '../db/sqlValues';
import { pgErrorCode } from '../utils/pgErrors';
import { PG_UUID_REGEX } from '../utils/uuid';
import { devices, deviceCustomFieldValues, deviceHardware, deviceHardwareHealth, deviceNetwork, deviceSoftware, deviceGroups, deviceGroupMemberships, deviceWarranty, softwareInventory } from '../db/schema';
import { isSampleColumn, latestSampleSelect } from './metricsStore';
import type {
  FilterOperator,
  FilterCondition,
  FilterValue,
  FilterConditionGroup,
  FilterEvaluationResult,
  FilterPreviewResult,
  FilterPreviewDevice
} from '@breeze/shared/types/filters';
import { softwareVersionValueSchema } from '@breeze/shared/validators';
import { logShippingFailingPredicate } from './logShippingFailingPredicate';
import { machineWideSoftware } from './softwareInventoryScope';
import { normalizeSoftwareVersion } from './softwareVersionCompare';
import {
  FILTER_FIELDS,
  getAllFilterableFields,
  getCustomFieldKey,
  getFieldDefinition,
  getFieldsByCategory,
  validateFilterDefinition,
} from './filterFieldCatalog';
export { FILTER_FIELDS, getAllFilterableFields, getFieldDefinition, getFieldsByCategory };
export type {
  FilterOperator,
  FilterFieldCategory,
  FilterFieldType,
  FilterFieldDefinition,
  FilterCondition,
  FilterValue,
  FilterConditionGroup,
  FilterEvaluationResult,
  FilterPreviewResult,
  FilterPreviewDevice
} from '@breeze/shared/types/filters';

// ============================================
// Field Definitions
// ============================================

// Escape LIKE/ILIKE wildcards in a user value so `%` and `_` match literally
// (default ESCAPE is backslash). Without this a value of `%` matches every row
// — a matching-semantics surprise, not injection (issue #1044, item 1).
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}


// ============================================
// Field provenance (server-controlled vs. agent-reported vs. execution-refused)
// ============================================
//
// Field-provenance tiering (denylist): a device's own agent sets the value
// of most filter fields on its next heartbeat/enrollment/scan report.
// Refusing every agent-reported field as an execution-target rule (the
// earlier default-deny-all pass) is over-broad: it silently breaks ordinary,
// documented dynamic groups such as "Windows Servers with >90% disk"
// (`apps/docs/src/content/docs/features/device-groups.mdx`), whose fields
// (`osType`, `metrics.diskPercent`) there is nothing to gain by misreporting —
// the device already runs that OS and reports its own real disk usage.
//
// So field provenance is tiered:
//   1. SERVER-CONTROLLED — never set by the device's own agent at all
//      (admin/hierarchy assignment, or a server-stamped timestamp).
//   2. AGENT-REPORTED, LOW TARGETING VALUE — the agent sets these, but they
//      describe the device's own observed state (what OS it runs, its
//      hardware/network facts, current metrics, software inventory). Misreporting
//      these moves the device into no group that grants it more than it
//      already has on itself. ALLOWED as execution-target rules.
//   3. AGENT-REPORTED, HIGH TARGETING VALUE — free-text identity/labeling
//      fields (hostname, self-reported version strings) and structured
//      fields real fleets commonly use to grant elevated targeting
//      (deviceRole/tags-style naming-convention filters, `custom.*` values,
//      which are also writable by device-run scripts — see
//      `services/customFields/scriptWriteBack.ts`). The device's own report
//      sets these to any string, so they do not decide execution targeting.
//      REFUSED by default as execution-target rules.
//
// The table below is the record of each field's real write path, checked
// against the current route/heartbeat code (not assumed from the field name):
//
// | Field                         | Write path checked                                             | Tier              |
// |--------------------------------|-----------------------------------------------------------------|-------------------|
// | orgId/siteId/groupId           | admin assignment only                                            | server-controlled |
// | enrolledAt/lastSeenAt/          | server-stamped on request receipt                                | server-controlled |
// | quarantinedAt/daysSince*        |                                                                   |                   |
// | hostname                       | `routes/agents/heartbeat.ts` writes `data.hostname` unconditionally | refused        |
// | displayName                    | not set by any agent-authenticated route today (admin-only field-set) — refused anyway: any future agent write path lands closed by default | refused |
// | tags                           | no agent-authenticated route writes `devices.tags` today (admin `routes/tags.ts` / session `PATCH devices` only), but it is reachable through the general `devices:write` API-key surface a device-run script can hold | refused |
// | deviceRole                     | agent-reported `data.deviceRole` is written by `heartbeat.ts` and by the in-place re-enrollment of both enrollment paths (`enrollmentDeviceWrite.ts` `reenrollDeviceSet`), both through `resolveAgentReportedDeviceRole` (`services/agentReportedDeviceRole.ts`): flips into or out of a privileged role are withheld, a report of `unknown` (or none) keeps a stored real role, and only a role the agent set itself (`deviceRoleSource = 'auto'`) follows the report; non-privileged transitions are still agent-set. A new device's first role is its enrollment report. Network discovery (`jobs/discoveryWorker.ts`) writes the role only onto a role it owns or `auto` + `unknown`, and never moves a device into or out of a privileged role | refused |
// | deviceFunction                 | written only through `services/deviceFunction.ts`: the fleet-design apply (`routes/fleetDesign.ts`, `requireDevicesWrite` + `requireMfa()`), PUT `/devices/:id/function` (`devices:write` + MFA) and the AI `manage_device_function:set` (W13 #6783: supervised, MFA, AGENT_HUMAN_ONLY_ACTIONS) — admin-approved writes, never a device or agent write path | allowed (admin-gated, not agent-set) |
// | custom.*                       | `routes/devices/customFieldValues.ts` (`devices:write` API key) and `services/customFields/scriptWriteBack.ts` (device-run script write-back) both write per-definition custom field values | refused |
// | lastUser/helperVersion/agentVersion | free-text strings the agent reports every heartbeat            | refused           |
// | osType/osVersion/osBuild/architecture | agent-reported OS facts (`heartbeat.ts`)                    | allowed           |
// | hardware.*/network.*           | agent-reported inventory/network facts                          | allowed           |
// | warranty.status                | `services/warrantySync.ts`: vendor lookup keyed on the agent-reported serial, admin CSV import, or an agent-owned source; a coverage fact like hardware.* | allowed |
// | metrics.*                      | agent-reported metrics                                          | allowed           |
// | software.installed/notInstalled/version/vendor | agent inventory scan (`software_inventory`) — self-reported; the agent supplies every entry (same shape as custom.*), unlike an OS/hardware fact the device cannot simply choose to misreport | refused |
// | hostsWorkloads/workloadRuntimes | agent-reported workload runtime detection (`devices.hosts_workloads` / `workload_runtimes`, denormalised from the agent's workload inventory report); the device supplies every value, so a fabricated "docker host" claim must not decide execution targeting | refused |
// | status/watchdogStatus/isHeadless/uptimeSeconds/lastSeenIp | agent-reported device state         | allowed           |
// | patches.pending/alerts.critical/system.rebootRequired | derived server-side signals, not a raw agent string | allowed |
// | logShippingFailing             | derived from the agent's own heartbeat `logShipping` report (`devices.log_shipping_*`, #8607); the device chooses what it reports, so it can opt itself in or out of the set at will | refused |
// | hasBrokenInstall               | an open `device_broken_installs` row (#14129), opened from the agent's own install-outcome report (`missing`); the device can report its way into the set | refused |
//
// A per-group acknowledged override (letting an admin explicitly accept a
// self-reported field for one specific group) is intentionally NOT built
// here.

const SERVER_CONTROLLED_FILTER_FIELDS: ReadonlySet<string> = new Set([
  // Hierarchy — assigned by an admin action (org/site assignment, static
  // group membership), never by the device itself.
  'orgId',
  'siteId',
  'groupId',
  // Enrollment/lifecycle timestamps recorded by the server the moment it
  // observes the event; the device controls WHEN it contacts the server, not
  // the content of what gets stamped.
  'enrolledAt',
  'lastSeenAt',
  'quarantinedAt',
  'daysSinceEnrolled',
  'daysSinceLastSeen',
]);

/** Agent-reported fields with real targeting value — see the table above. */
const EXECUTION_REFUSED_AGENT_FIELDS: ReadonlySet<string> = new Set([
  'hostname',
  'displayName',
  'tags',
  'deviceRole',
  'lastUser',
  'helperVersion',
  'agentVersion',
  // self-reported inventory scan (an "approved software installed"
  // execution-target group depends on the device's own report, the same way a
  // custom.* value does).
  'software.installed',
  'software.notInstalled',
  'software.version',
  'software.vendor',
  // agent-reported workload runtime detection (#8193) — fabricable by the device.
  'hostsWorkloads',
  'workloadRuntimes',
  // agent-reported log-shipping health (#8611): an observational signal the
  // device's own heartbeat drives — never an execution-targeting key.
  'logShippingFailing',
  // #14129: an open broken-install record is opened from the agent's own
  // install-outcome report, so the device can put itself in the set.
  'hasBrokenInstall',
]);

export function isAgentReportedFilterField(fieldKey: string): boolean {
  return !SERVER_CONTROLLED_FILTER_FIELDS.has(fieldKey);
}

/** The subset of `fieldsUsed` that a device's own agent can set the value of (any tier). */
export function getAgentReportedFieldsUsed(fieldsUsed: readonly string[]): string[] {
  return fieldsUsed.filter(isAgentReportedFilterField);
}

/**
 * True when this field's value comes from the device's own report and carries
 * execution-targeting value (tier 3, "refused"). `custom.*` is
 * always refused regardless of key, since any custom field can be marked
 * script-writable. Every other field not explicitly named here is treated as
 * low-targeting-value agent-reported (tier 2, "allowed") or server-controlled
 * (tier 1) — this is a denylist, not an allowlist: a field
 * added to `FILTER_FIELDS` later defaults to ALLOWED unless deliberately
 * added to `EXECUTION_REFUSED_AGENT_FIELDS` above.
 */
export function isExecutionRefusedFilterField(fieldKey: string): boolean {
  if (getCustomFieldKey(fieldKey)) return true;
  return EXECUTION_REFUSED_AGENT_FIELDS.has(fieldKey);
}

/** The subset of `fieldsUsed` that make a dynamic group's rules unsafe as an execution target. */
export function getExecutionRefusedFieldsUsed(fieldsUsed: readonly string[]): string[] {
  return fieldsUsed.filter(isExecutionRefusedFilterField);
}

// ============================================
// SQL Query Builder
// ============================================

type ColumnRef = ReturnType<typeof devices.id.getSQL> | SQL<unknown>;

function getColumnForField(field: string): { table: 'devices' | 'hardware' | 'network' | 'metrics' | 'software' | 'groups'; column: string; computed?: SQL<unknown> } {
  // #6854: the health rollup lives in device_hardware_health, not
  // device_hardware, so it must be claimed before the `hardware.` prefix.
  // Scalar subquery: device_id is that table's PK, and a device with no report
  // yields NULL, which no enum comparison matches.
  if (field === 'hardware.health') {
    return {
      table: 'hardware',
      column: 'health',
      computed: sql`(SELECT ${deviceHardwareHealth.health}::text FROM ${deviceHardwareHealth} WHERE ${deviceHardwareHealth.deviceId} = ${devices.id})`
    };
  }

  // #9863: device_warranty holds at most one row per device subject (partial
  // unique index on device_id; manual-asset rows have device_id NULL), so the
  // scalar subquery yields one value. No row reads as 'unknown' — the word the
  // Warranty card and list column use for "no coverage data" — so the filter
  // can find devices whose warranty was never looked up. Cast to text so the
  // comparison never feeds a raw user value to the pg enum.
  if (field === 'warranty.status') {
    return {
      table: 'devices',
      column: 'warrantyStatus',
      computed: sql`COALESCE((SELECT ${deviceWarranty.status}::text FROM ${deviceWarranty} WHERE ${deviceWarranty.deviceId} = ${devices.id}), ${'unknown'})`
    };
  }

  // Handle prefixed fields
  if (field.startsWith('hardware.')) {
    return { table: 'hardware', column: field.replace('hardware.', '') };
  }
  if (field.startsWith('network.')) {
    return { table: 'network', column: field.replace('network.', '') };
  }
  if (field.startsWith('metrics.')) {
    return { table: 'metrics', column: field.replace('metrics.', '') };
  }
  if (field.startsWith('software.')) {
    return { table: 'software', column: field.replace('software.', '') };
  }
  if (field.startsWith('custom.')) {
    const customField = getCustomFieldKey(field);
    if (!customField) {
      throw new Error(`Invalid custom field key: ${field}`);
    }
    // Reads the normalized table rather than jsonb_extract_path_text on
    // devices.custom_fields (#3257 W05): the (org_id, field_key, value_text)
    // index makes this a lookup instead of a per-row jsonb scan. The projection
    // still exists, so nothing else in this file changes — and the returned
    // shape is identical text, so every operator in `applyOperator` behaves as
    // it did.
    //
    // LIMIT 1 is belt-and-braces, not load-bearing. (device_id, definition_id)
    // is unique; W02's two partial unique indexes and W03's anti-shadow trigger
    // together mean at most ONE definition with a given field_key is visible to
    // any org; and the coherence trigger enforces visibility on every write. So
    // (device_id, field_key) is single-valued and the subquery returns one row.
    //
    // It is kept because those guards can be disarmed (the test suite does it to
    // forge legacy shapes). Degrading to an arbitrary pick among duplicates is
    // strictly better here than a "more than one row returned by a subquery"
    // error, which would abort every smart-group evaluation, deployment-target
    // resolution and dynamic-group recompute that touches the affected org —
    // a fleet-wide outage from one corrupt row. An ORDER BY would make the pick
    // deterministic but no more correct, at the cost of implying the duplicate
    // state is expected.
    //
    // No org predicate here on purpose: the outer query already pins
    // devices.org_id, the correlation is on devices.id, and this expression is
    // evaluated under the caller's RLS context where the table's own
    // breeze_has_org_access(org_id) policy applies.
    return {
      table: 'devices',
      column: 'customFields',
      computed: sql`(
        SELECT COALESCE(
                 v.value_text,
                 v.value_number::text,
                 v.value_bool::text,
                 v.value_date::text
               )
          FROM ${deviceCustomFieldValues} v
         WHERE v.device_id = ${devices.id}
           AND v.field_key = ${customField}
         LIMIT 1)`
    };
  }

  // #3166: the agent reports Go's `runtime.GOARCH` verbatim (`amd64`, `arm64`,
  // `386`) and enrollment stores it untranslated, but this field advertises the
  // friendlier `x64` / `x86` / `arm64`. A condition of `architecture equals x64`
  // was therefore compared against a column literally containing `amd64` and
  // matched nothing — on one live instance every device stores `amd64`, so the
  // x64 option could never match anything at all. `arm64` worked only because
  // Go's spelling happens to equal the enum's.
  //
  // Projecting the column into the advertised vocabulary (rather than mapping
  // the value) fixes every operator at once — equals, notEquals, in, notIn,
  // contains — instead of special-casing equality and leaving the rest broken.
  // It also needs no migration and no change to what agents send: stored data
  // stays raw GOARCH, which is what the agent actually knows.
  //
  // Historical spellings are folded in too, so a device enrolled by any agent
  // version lands in the right bucket. Anything unrecognised passes through
  // lower-cased rather than being swallowed, so a new architecture is still
  // filterable by its raw name instead of silently matching nothing.
  if (field === 'architecture') {
    return {
      table: 'devices',
      column: 'architecture',
      computed: sql`CASE lower(${devices.architecture})
        WHEN 'amd64' THEN 'x64'
        WHEN 'x86_64' THEN 'x64'
        WHEN 'x64' THEN 'x64'
        WHEN '386' THEN 'x86'
        WHEN 'i386' THEN 'x86'
        WHEN 'x86' THEN 'x86'
        WHEN 'arm64' THEN 'arm64'
        WHEN 'aarch64' THEN 'arm64'
        ELSE lower(${devices.architecture})
      END`
    };
  }

  // Computed fields
  if (field === 'daysSinceLastSeen') {
    return {
      table: 'devices',
      column: 'lastSeenAt',
      computed: sql`EXTRACT(EPOCH FROM (NOW() - ${devices.lastSeenAt})) / 86400`
    };
  }
  if (field === 'daysSinceEnrolled') {
    return {
      table: 'devices',
      column: 'enrolledAt',
      computed: sql`EXTRACT(EPOCH FROM (NOW() - ${devices.enrolledAt})) / 86400`
    };
  }
  if (field === 'groupId') {
    return { table: 'groups', column: 'groupId' };
  }

  // Default to devices table
  return { table: 'devices', column: field };
}

/**
 * SQL mirror of normalizeSoftwareVersion: first capture is the complete numeric
 * prefix (Postgres ARE supports the non-capturing inner group), then drop only
 * whole trailing zero segments. numeric[] keeps long build numbers exact and
 * compares lexicographically after that normalization. No prefix yields NULL.
 * Trims as JS `trim()` does (`jsTrimSql`).
 */
export function softwareVersionKeySql(expr: SQL<unknown>): SQL<unknown> {
  return sql`string_to_array(regexp_replace(substring(${jsTrimSql(expr)} from '^[vV]?([0-9]+(?:\\.[0-9]+)*)'), '(\\.0+)+$', ''), '.')::numeric[]`;
}

/** `btrim` of the whitespace JS `String.prototype.trim()` removes, tabs and Unicode spaces included. */
export function jsTrimSql(expr: SQL<unknown>): SQL<unknown> {
  const trimChars = sql.raw("'\u0009\u000A\u000B\u000C\u000D\u0020\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF'");
  return sql`btrim(${expr}, ${trimChars})`;
}

export interface FilterCompileOptions {
  /**
   * `software.*` conditions ignore the programs that a user installed for
   * themselves (#15396). Set wherever the filter decides what a device gets: a
   * person installs and removes these without an administrator, so they must not
   * move the device into or out of a group. The device list leaves it unset and
   * finds them.
   */
  machineSoftwareOnly?: boolean;
}

export function buildConditionSQL(condition: FilterCondition, options: FilterCompileOptions = {}): SQL<unknown> {
  const { field, operator, value } = condition;

  // Virtual boolean predicates resolved as self-contained EXISTS subqueries.
  // The outer query selects from `devices` only (no joins), so each correlates
  // on devices.id and needs no join. The chip bar emits `equals 'yes'`/`'no'`;
  // the advanced builder may send a real boolean — treat false/'no'/'false' as
  // the negative, and `notEquals` flips the polarity.
  if (field === 'patches.pending' || field === 'alerts.critical' || field === 'system.rebootRequired' || field === 'networkIsolation.active' || field === 'hasBrokenInstall') {
    let inner: SQL<unknown>;
    if (field === 'hasBrokenInstall') {
      // #14129: an app went missing after an update and is still missing
      // (device_broken_installs_open_uq: at most one open row per package).
      inner = sql`EXISTS (SELECT 1 FROM device_broken_installs WHERE device_id = ${devices.id} AND status = 'open')`;
    } else if (field === 'networkIsolation.active') {
      // Matches device_network_isolations_one_unresolved_uniq, including local releases awaiting acknowledgement.
      inner = sql`EXISTS (SELECT 1 FROM device_network_isolations WHERE device_id = ${devices.id} AND state NOT IN ('released', 'expired', 'failed', 'uninstalled'))`;
    } else if (field === 'patches.pending') {
      inner = sql`EXISTS (SELECT 1 FROM device_patches WHERE device_id = ${devices.id} AND status = 'pending')`;
    } else if (field === 'alerts.critical') {
      inner = sql`EXISTS (SELECT 1 FROM alerts WHERE device_id = ${devices.id} AND status = 'active' AND severity = 'critical')`;
    } else {
      // OS-level flag persisted from the agent heartbeat. Intentionally
      // broader than the old patch_job_results subquery: matches reboots
      // from any cause, so the filter agrees with the "Reboot pending"
      // badge. (Spec 2026-06-11-pending-reboot-indicator-design.md)
      inner = sql`${devices.pendingReboot} = true`;
    }
    const negative = value === false || value === 'no' || value === 'false';
    const negate = (operator === 'notEquals') !== negative;
    return negate ? sql`NOT (${inner})` : inner;
  }

  // #8611: same yes/no polarity as the virtual booleans above, over a
  // devices-only predicate shared with /devices/stats. The positive form is
  // emitted bare so the partial index devices_log_shipping_failing_idx stays
  // usable; the negative is COALESCEd because the predicate is NULL (not
  // false) on rows that break the stored-state invariants, and "not failing"
  // must still include them.
  if (field === 'logShippingFailing') {
    const inner = logShippingFailingPredicate();
    const negative = value === false || value === 'no' || value === 'false';
    const negate = (operator === 'notEquals') !== negative;
    return negate ? sql`NOT COALESCE(${inner}, false)` : inner;
  }

  const fieldInfo = getColumnForField(field);
  // Refused here too (#14387): some callers compile without validateFilter,
  // and Postgres would otherwise fail the whole query on the value.
  const unreadable = unreadableColumnValueMessage(field, operator, value);
  if (unreadable) throw new FilterValueError(unreadable);

  // Installed-software predicates use an EXISTS subquery against
  // software_inventory — the table the agent inventory ingest actually
  // populates (device_software is unused). `software.notInstalled` is the
  // negation of `software.installed`. Self-contained, so no outer join.
  if (fieldInfo.table === 'software') {
    const installed = options.machineSoftwareOnly
      ? sql`${softwareInventory.deviceId} = ${devices.id} AND ${machineWideSoftware()}`
      : sql`${softwareInventory.deviceId} = ${devices.id}`;
    if (field === 'software.version') {
      const parsed = softwareVersionValueSchema.safeParse(value);
      if (!parsed.success) throw new FilterValueError('software.version requires a non-empty name and version');
      // A target with no numeric prefix keys to NULL and would match nothing
      // silently; refuse it here too, since some callers skip validateFilter.
      if (normalizeSoftwareVersion(parsed.data.version) === null) {
        throw new FilterValueError('software.version version must start with a number, for example 10.0.5');
      }
      const actual = softwareVersionKeySql(sql`${softwareInventory.version}`);
      const expected = softwareVersionKeySql(sql`${parsed.data.version}::text`);
      let comparison: SQL<unknown>;
      switch (operator) {
        case 'below': comparison = sql`${actual} < ${expected}`; break;
        case 'atLeast': comparison = sql`${actual} >= ${expected}`; break;
        case 'equals': comparison = sql`${actual} = ${expected}`; break;
        default: throw new FilterValueError(`Unsupported software.version operator: ${operator}`);
      }
      return sql`EXISTS (SELECT 1 FROM ${softwareInventory} WHERE ${installed} AND lower(${softwareInventory.name}) = lower(${parsed.data.name}) AND ${comparison})`;
    }
    if (field === 'software.vendor') {
      if (typeof value !== 'string') throw new FilterValueError('software.vendor requires a string');
      let match: SQL<unknown>;
      switch (operator) {
        case 'contains': match = sql`${softwareInventory.vendor} ILIKE ${'%' + escapeLikePattern(value) + '%'}`; break;
        case 'equals': match = sql`lower(${softwareInventory.vendor}) = lower(${value})`; break;
        default: throw new FilterValueError(`Unsupported software.vendor operator: ${operator}`);
      }
      return sql`EXISTS (SELECT 1 FROM ${softwareInventory} WHERE ${installed} AND ${match})`;
    }
    const positive = field === 'software.installed';
    let match: SQL<unknown>;
    switch (operator) {
      case 'contains':
      case 'notContains':
        match = sql`${softwareInventory.name} ILIKE ${'%' + escapeLikePattern(String(value)) + '%'}`;
        break;
      case 'equals':
        match = sql`${softwareInventory.name} = ${String(value)}`;
        break;
      case 'in':
      case 'hasAny': {
        if (!Array.isArray(value) || value.length === 0) return sql`TRUE`;
        // Explicit IN list — an ANY($1) array binding inside EXISTS doesn't
        // infer the text[] cast and errors with "malformed array literal".
        const names = (value as unknown[]).map((v) => sql`${String(v)}`);
        match = sql`${softwareInventory.name} IN (${sql.join(names, sql`, `)})`;
        break;
      }
      case 'hasAll': {
        if (!Array.isArray(value) || value.length === 0) return sql`TRUE`;
        const all = (value as unknown[])
          .map((v) => sql`EXISTS (SELECT 1 FROM ${softwareInventory} WHERE ${installed} AND ${softwareInventory.name} = ${String(v)})`)
          .reduce((acc, part) => sql`${acc} AND ${part}`);
        return positive ? all : sql`NOT (${all})`;
      }
      default:
        throw new Error(`Unsupported software operator: ${operator}`);
    }
    const inner = sql`EXISTS (SELECT 1 FROM ${softwareInventory} WHERE ${installed} AND ${match})`;
    // notContains is its own negation regardless of installed/notInstalled.
    if (operator === 'notContains') return sql`NOT (${inner})`;
    return positive ? inner : sql`NOT (${inner})`;
  }

  // Resolve the field to a predicate. Device columns (and computed
  // expressions) compare directly; related tables are reached via correlated
  // subqueries so the list query stays `FROM devices` with no joins (no row
  // multiplication, no pagination/RLS interaction). This closes the long-
  // standing "we'd add the joins here" gap — hardware/network/metrics/group
  // filters previously errored (unjoined table / unsupported).
  if (fieldInfo.computed) {
    const known = pgEnumValuesForField(field);
    const message = known && unknownEnumValueMessage(field, known, operator, value);
    if (message) throw new FilterValueError(message);
    return applyOperator(dayCountSql(field, operator, fieldInfo.computed), operator, value);
  }
  // #14329: ILIKE has no operator for a text[] column (Postgres 42883).
  if (field === 'tags' && operator === 'contains') {
    return tagsContainsSQL(sql`${devices.tags}`, value);
  }
  // Array semantics for the workload runtime array: the scalar fallback for
  // `contains` is ILIKE (errors on varchar[]), and a bare JS array interpolated
  // into sql`` becomes a row tuple, not an array, so build ARRAY[...] explicitly.
  if (field === 'workloadRuntimes' && (operator === 'contains' || operator === 'hasAny' || operator === 'hasAll')) {
    const items = (Array.isArray(value) ? value : [value]).map((v) => sql`${String(v)}`);
    // An empty selection (a just-added chip) is no constraint, as for software.installed.
    if (items.length === 0) return sql`TRUE`;
    const arr = sql`ARRAY[${sql.join(items, sql`, `)}]::varchar[]`;
    return operator === 'hasAny'
      ? sql`${devices.workloadRuntimes} && ${arr}`
      : sql`${devices.workloadRuntimes} @> ${arr}`;
  }
  // The generic isEmpty/isNotEmpty compare against '{}'::text[], which has no
  // operator for a varchar[] column (Postgres 42883).
  if (field === 'workloadRuntimes' && (operator === 'isEmpty' || operator === 'isNotEmpty')) {
    return operator === 'isEmpty'
      ? sql`cardinality(${devices.workloadRuntimes}) = 0`
      : sql`cardinality(${devices.workloadRuntimes}) > 0`;
  }
  if (fieldInfo.table === 'devices') {
    const col = devices[fieldInfo.column as keyof typeof devices];
    if (!col) {
      throw new Error(`Unknown device field: ${fieldInfo.column}`);
    }
    assertKnownEnumValues(col, field, operator, value);
    return applyOperator(sql`${col}`, operator, value);
  }
  if (fieldInfo.table === 'hardware') {
    const col = deviceHardware[fieldInfo.column as keyof typeof deviceHardware];
    if (!col) {
      throw new Error(`Unknown hardware field: ${fieldInfo.column}`);
    }
    assertKnownEnumValues(col, field, operator, value);
    // device_hardware is 1:1 with devices (device_id is PK).
    return sql`EXISTS (SELECT 1 FROM ${deviceHardware} WHERE ${deviceHardware.deviceId} = ${devices.id} AND ${applyOperator(sql`${col}`, operator, value)})`;
  }
  if (fieldInfo.table === 'network') {
    const col = deviceNetwork[fieldInfo.column as keyof typeof deviceNetwork];
    if (!col) {
      throw new Error(`Unknown network field: ${fieldInfo.column}`);
    }
    assertKnownEnumValues(col, field, operator, value);
    // device_network is 1:many (interfaces); EXISTS = "any interface matches".
    return sql`EXISTS (SELECT 1 FROM ${deviceNetwork} WHERE ${deviceNetwork.deviceId} = ${devices.id} AND ${applyOperator(sql`${col}`, operator, value)})`;
  }
  if (fieldInfo.table === 'metrics') {
    if (!isSampleColumn(fieldInfo.column)) {
      throw new Error(`Unknown metrics field: ${fieldInfo.column}`);
    }
    // Samples are a time series: filter on the device's latest one.
    return applyOperator(sql`(${latestSampleSelect(devices.id, [fieldInfo.column])})`, operator, value);
  }
  if (fieldInfo.table === 'groups') {
    // Membership test against device_group_memberships. group_id is a uuid
    // column, so a value that is not a UUID (a group NAME saved into a filter,
    // #8760) can match no row: drop it here rather than let Postgres raise
    // 22P02 and fail the whole filter.
    const ids = (Array.isArray(value) ? value : [value])
      .filter((v): v is string => typeof v === 'string' && PG_UUID_REGEX.test(v));
    const negated = operator === 'notEquals' || (operator === 'notIn' && Array.isArray(value));
    if (negated) {
      // #9179: group exclusion. A device in no group (or with no matching
      // id) must match, hence NOT EXISTS rather than a negated join.
      if (ids.length === 0) return sql`TRUE`;
      const items = ids.map((id) => sqlValue(id));
      return sql`NOT EXISTS (SELECT 1 FROM ${deviceGroupMemberships} WHERE ${deviceGroupMemberships.deviceId} = ${devices.id} AND ${deviceGroupMemberships.groupId} IN (${sql.join(items, sql`, `)}))`;
    }
    if (operator === 'equals' || (operator === 'in' && Array.isArray(value))) {
      if (ids.length === 0) return sql`FALSE`;
      // Explicit IN list, not `= ANY(${value})`: postgres.js binds a JS array
      // as a row tuple, so a one-element list reached Postgres as a bare string
      // and failed with "malformed array literal" (#8760). Same reason as the
      // `in` case in applyOperator below.
      const items = ids.map((id) => sqlValue(id));
      return sql`EXISTS (SELECT 1 FROM ${deviceGroupMemberships} WHERE ${deviceGroupMemberships.deviceId} = ${devices.id} AND ${deviceGroupMemberships.groupId} IN (${sql.join(items, sql`, `)}))`;
    }
    throw new Error(`Unsupported operator for groupId: ${operator}`);
  }
  throw new Error(`Unsupported table: ${fieldInfo.table}`);
}

/** Why a `tags contains` value is refused (#14329). */
export const TAGS_CONTAINS_VALUE_MESSAGE = 'tags contains takes one text value';

/**
 * The text a `tags contains` value reads as (#14329), or null when it is not
 * one text. One text is a string, or a list of exactly one string; the empty
 * string is a text (it matches every row with at least one tag). Anything else
 * (a nested list, null, an object, a number, a boolean, an empty list, several
 * items) is null. Validation (`validateFilter`, the device list's
 * `operandShapeError`) and compilation (`tagsContainsSQL`) all read the value
 * here, so they cannot disagree.
 */
export function tagsContainsText(value: unknown): string | null {
  const item = Array.isArray(value) && value.length === 1 ? value[0] : value;
  return typeof item === 'string' ? item : null;
}

/**
 * `tags contains` (#14329) on any text-array tags expression: true when at
 * least one tag contains the text, ignoring case, with the same pattern
 * (wildcards escaped) as the scalar `contains`. NULL or empty tags unnest to
 * no rows, so they never match. A value that is not one text
 * ({@link tagsContainsText}) is refused, never compiled. Exported for the
 * device list's network and manual asset classes
 * (services/deviceListQuery/classes.ts).
 */
export function tagsContainsSQL(tags: SQL<unknown>, value: FilterValue): SQL<unknown> {
  const text = tagsContainsText(value);
  if (text === null) throw new FilterValueError(TAGS_CONTAINS_VALUE_MESSAGE);
  return sql`EXISTS (SELECT 1 FROM unnest(${tags}) AS tag(value) WHERE tag.value ILIKE ${'%' + escapeLikePattern(text) + '%'})`;
}

/**
 * A filter value the engine refuses to compile (#8773 sweep): today, a value
 * outside a pg enum column's set. Thrown instead of letting Postgres raise an
 * opaque 22P02 ("invalid input value for enum os_type") 500. validateFilter
 * reports the same condition up front, so the preview and group write routes
 * answer 400; this throw covers callers that evaluate without validating
 * (group membership turns it into GroupEvaluationError('engine_error')).
 */
export class FilterValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FilterValueError';
  }
}

const ENUM_CHECKED_OPERATORS: ReadonlySet<FilterOperator> = new Set(['equals', 'notEquals', 'in', 'notIn']);

// The pg enum values of a column, or undefined for a non-enum column (drizzle
// sets `enumValues` only on pgEnum columns, not on text/varchar).
function pgEnumValues(col: unknown): readonly string[] | undefined {
  const known = (col as { enumValues?: readonly string[] } | undefined)?.enumValues;
  return Array.isArray(known) ? known : undefined;
}

// Unknown values are refused, never dropped: dropping `osType notEquals
// "Windows"` (a case slip) would compile to match-everything and silently widen
// a script or deployment target to every device.
function unknownEnumValueMessage(field: string, known: readonly string[], operator: FilterOperator, value: FilterValue): string | null {
  if (!ENUM_CHECKED_OPERATORS.has(operator)) return null;
  const values = Array.isArray(value) ? (value as unknown[]) : [value];
  const unknown = values.find((v) => typeof v !== 'string' || !known.includes(v));
  if (unknown === undefined) return null;
  return `Unknown value ${shownValue(unknown)} for ${field}; expected one of ${known.join(', ')}`;
}

function assertKnownEnumValues(col: unknown, field: string, operator: FilterOperator, value: FilterValue): void {
  const known = pgEnumValues(col);
  if (!known) return;
  const message = unknownEnumValueMessage(field, known, operator, value);
  if (message) throw new FilterValueError(message);
}

// The pg enum values behind a filter field, if it maps straight onto an enum
// column of devices / device_hardware / device_network.
function pgEnumValuesForField(field: string): readonly string[] | undefined {
  // Computed over a pg enum column, so the enum still bounds the value set.
  if (field === 'warranty.status') return pgEnumValues(deviceWarranty.status);
  let info: ReturnType<typeof getColumnForField>;
  try {
    info = getColumnForField(field);
  } catch {
    return undefined; // unknown field: validateFilter reports it separately
  }
  if (info.computed) return undefined;
  if (info.table === 'devices') return pgEnumValues(devices[info.column as keyof typeof devices]);
  if (info.table === 'hardware') return pgEnumValues(deviceHardware[info.column as keyof typeof deviceHardware]);
  if (info.table === 'network') return pgEnumValues(deviceNetwork[info.column as keyof typeof deviceNetwork]);
  return undefined;
}

/**
 * How a typed column reads a filter value (#14387). Postgres raises 22P02,
 * 22007 or 22008 for a value its column cannot read (an empty site id, a word
 * for a number, a blank date), which failed the whole query with a 500. A
 * value Postgres reads keeps working: the checks below take every form the
 * columns' input functions take that the app or a stored rule can carry.
 */
type ColumnValueKind = 'id' | 'wholeNumber' | 'number' | 'dateTime' | 'yesNo';

// uuid_in: 32 hex digits, a hyphen allowed after any group of four, optionally in braces.
const PG_UUID_INPUT = /^(?:\{[0-9a-f]{4}(?:-?[0-9a-f]{4}){7}\}|[0-9a-f]{4}(?:-?[0-9a-f]{4}){7})$/i;
// int4in (Postgres 16): decimal, hex, octal or binary, an underscore allowed between digits.
const WHOLE_NUMBER_TEXT = /^\s*[+-]?(?:\d+(?:_\d+)*|0x[0-9a-f]+(?:_[0-9a-f]+)*|0o[0-7]+(?:_[0-7]+)*|0b[01]+(?:_[01]+)*)\s*$/i;
// The forms both numeric_in and float4in read, the special values included.
// One way to split any digit run: `\d+(?:\.\d*)?` cannot re-split it the way
// `\d+\.?\d*` could (security review, #14387).
const NUMBER_TEXT = /^\s*(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|nan|[+-]?infinity)\s*$/i;
// boolin: any unambiguous prefix of true/false/yes/no, on/off and 1/0, any case.
const PG_BOOLEAN_TEXT = /^\s*(?:t|tr|tru|true|y|ye|yes|on|1|f|fa|fal|fals|false|n|no|of|off|0)\s*$/i;
// Special date/time inputs Postgres reads that Date.parse does not.
const PG_DATE_WORDS = new Set(['now', 'today', 'tomorrow', 'yesterday', 'epoch', 'infinity', '-infinity']);
// Forms of a timestamp Postgres reads that Date.parse does not: a zone of two
// or four digits ("+05", "+0530"), ISO basic ("20260101T100000Z") and a zone
// name after the time ("2026-01-01 10:00 America/New_York").
const ISO_BASIC_DATE_TIME = /^(\d{4})(\d{2})(\d{2})(?:T?(\d{2})(\d{2})(\d{2})?(\.\d+)?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/i;
// A zone name ("America/New_York"), matched against the last blank-separated
// token alone (see `withoutZoneName`), never searched for across the text.
const ZONE_NAME = /^[a-z_]+(?:\/[a-z0-9_+-]+)+$/i;
// A zone of four digits ("+0530") or two ("+05") at the end of a time.
const SHORT_ZONE_FOUR_DIGITS = /([+-]\d{2})(\d{2})$/;
const SHORT_ZONE_TWO_DIGITS = /(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*[+-]\d{2})$/;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// The calendar date a text names, where it names one by numbers (ISO, ISO
// basic, slashes) or by a month name, so a day the month does not have can be
// refused: Date.parse rolls 30 February over into March, Postgres refuses it.
const NUMERIC_DATE = /^([+-]?\d{4})(?:([-/])(\d{1,2})\2(\d{1,2})|(\d{2})(\d{2}))(?!\d)/;
const MONTH_NAME_DATE = /^(?:[a-z]+,?\s+)?([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})\b|^(\d{1,2})\s+([a-z]{3})[a-z]*\.?,?\s+(\d{4})\b/i;

function namedCalendarDate(value: string): { year: number; month: number; day: number } | null {
  const numeric = NUMERIC_DATE.exec(value);
  if (numeric) {
    return { year: Number(numeric[1]), month: Number(numeric[3] ?? numeric[5]), day: Number(numeric[4] ?? numeric[6]) };
  }
  const named = MONTH_NAME_DATE.exec(value);
  if (!named) return null;
  const month = MONTHS.indexOf((named[1] ?? named[5])!.toLowerCase()) + 1;
  return month > 0 ? { year: Number(named[3] ?? named[6]), month, day: Number(named[2] ?? named[4]) } : null;
}

function isRealCalendarDate({ year, month, day }: { year: number; month: number; day: number }): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(Date.UTC(2000, month, 0)).getUTCDate() - (month === 2 && !isLeapYear(year) ? 1 : 0);
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** The text without a trailing zone name ("2026-01-01 10:00 America/New_York"). */
function withoutZoneName(value: string): string {
  let at = value.length;
  while (at > 0 && !/\s/.test(value[at - 1]!)) at--;
  if (at === 0 || !ZONE_NAME.test(value.slice(at))) return value;
  return value.slice(0, at).trimEnd();
}

function readsAsDateTime(text: string): boolean {
  const value = text.trim();
  if (value === '') return false;
  const calendar = namedCalendarDate(value);
  if (calendar && !isRealCalendarDate(calendar)) return false;
  if (PG_DATE_WORDS.has(value.toLowerCase()) || Number.isFinite(Date.parse(value))) return true;
  const basic = ISO_BASIC_DATE_TIME.exec(value);
  const normalized = basic
    ? `${basic[1]}-${basic[2]}-${basic[3]}${basic[4] ? `T${basic[4]}:${basic[5]}:${basic[6] ?? '00'}${basic[7] ?? ''}` : ''}${basic[8] ?? ''}`
    : withoutZoneName(value);
  const zoned = normalized
    .replace(SHORT_ZONE_FOUR_DIGITS, '$1:$2')
    .replace(SHORT_ZONE_TWO_DIGITS, '$1:00');
  return Number.isFinite(Date.parse(zoned));
}

/**
 * The longest text a typed column's value may be (security review, #14387).
 * Generous for every form the columns read (a uuid in braces is 38, a date and
 * time with a zone name well under 64), and measured before any pattern,
 * BigInt, Date.parse, trim or replace reads the value, in validation and
 * compilation alike. Each item of a list and each end of a range is measured.
 * Text columns are not measured here.
 */
export const MAX_COLUMN_VALUE_LENGTH = 128;

function tooLongForColumn(value: unknown): boolean {
  return typeof value === 'string' && value.length > MAX_COLUMN_VALUE_LENGTH;
}

// How a refused value is shown in a message: whole when short, else a short
// prefix and its length, so a message never carries a long value.
const SHOWN_VALUE_PREFIX = 32;
function shownValue(value: unknown): string {
  if (typeof value === 'string' && value.length > SHOWN_VALUE_PREFIX) {
    return `"${JSON.stringify(value.slice(0, SHOWN_VALUE_PREFIX)).slice(1, -1)}…" (${value.length} characters)`;
  }
  if (typeof value === 'string') return JSON.stringify(value);
  const text = JSON.stringify(value ?? null) ?? String(value);
  return text.length > SHOWN_VALUE_PREFIX ? `${text.slice(0, SHOWN_VALUE_PREFIX)}…` : text;
}

/**
 * The patterns the typed-column check runs, exported for the linear-time
 * tests. Each is anchored or fixed-width where it can repeat, and no two of
 * its quantifiers can take the same characters, so it scans in linear time
 * whatever the input; the length cap is the first protection, not the only one.
 */
export const COLUMN_VALUE_PATTERNS: Readonly<Record<string, RegExp>> = Object.freeze({
  PG_UUID_INPUT, WHOLE_NUMBER_TEXT, NUMBER_TEXT, PG_BOOLEAN_TEXT, ISO_BASIC_DATE_TIME,
  ZONE_NAME, SHORT_ZONE_FOUR_DIGITS, SHORT_ZONE_TWO_DIGITS, NUMERIC_DATE, MONTH_NAME_DATE,
});

const DURATION_UNITS: ReadonlySet<string> = new Set(['minutes', 'hours', 'days', 'weeks', 'months']);

const KIND_OF_COLUMN_TYPE: Record<string, ColumnValueKind> = {
  PgUUID: 'id',
  PgSmallInt: 'wholeNumber', PgInteger: 'wholeNumber', PgBigInt53: 'wholeNumber', PgBigInt64: 'wholeNumber',
  PgReal: 'number', PgDoublePrecision: 'number', PgNumeric: 'number',
  PgTimestamp: 'dateTime', PgTimestampString: 'dateTime', PgDate: 'dateTime', PgDateString: 'dateTime',
  PgBoolean: 'yesNo',
};

const VALUE_KIND_TEXT: Record<ColumnValueKind, string> = {
  id: 'an id',
  wholeNumber: 'a whole number',
  number: 'a number',
  dateTime: 'a date',
  yesNo: 'yes or no',
};

// The kind of value a field's column reads, or null for a field that reads any
// value (text, enums, arrays, the yes/no predicates that read a polarity word,
// software, group membership, custom fields).
// The kind, and for a column the SQL type its column declares (whole numbers
// take that type's range).
function columnValueType(field: string): { kind: ColumnValueKind; sqlType?: string } | null {
  const definition = getFieldDefinition(field);
  if (!definition || definition.category === 'custom') return null;
  let info: ReturnType<typeof getColumnForField>;
  try {
    info = getColumnForField(field);
  } catch {
    return null;
  }
  if (info.table === 'software' || info.table === 'groups') return null;
  const table = info.table === 'devices' ? devices : info.table === 'hardware' ? deviceHardware : info.table === 'network' ? deviceNetwork : null;
  if (!info.computed && table) {
    const col = table[info.column as keyof typeof table] as { columnType?: string; getSQLType?: () => string } | undefined;
    const kind = col?.columnType ? KIND_OF_COLUMN_TYPE[col.columnType] : undefined;
    if (kind) return { kind, sqlType: col?.getSQLType?.() };
  }
  // Computed expressions and the latest metric sample: the catalog type.
  if (definition.type === 'number') return { kind: 'number' };
  if (definition.type === 'date' || definition.type === 'datetime') return { kind: 'dateTime' };
  return null;
}

/**
 * The kind of value a field's column reads, or null for a field that reads
 * any value. For the request-rule check (`requestRule.ts`), which stores a
 * value in the kind its column reads (#14387).
 */
export function columnValueKind(field: string): ColumnValueKind | null {
  return columnValueType(field)?.kind ?? null;
}
export type { ColumnValueKind };

// Bits of the whole-number types Postgres declares; another type sets no range here.
const WHOLE_NUMBER_BITS: Record<string, bigint> = { smallint: 16n, integer: 32n, bigint: 64n };

/**
 * Whether a whole number fits the column's SQL type (`smallint`, `integer`,
 * `bigint`, as the column declares it), so a number its column cannot hold is
 * refused rather than failing in Postgres with "out of range". A value that is
 * not a whole number at all is `readsAs`'s to refuse.
 */
export function wholeNumberFitsColumn(sqlType: string | undefined, value: unknown): boolean {
  // Measured before anything reads it.
  if (tooLongForColumn(value)) return false;
  const bits = sqlType ? WHOLE_NUMBER_BITS[sqlType] : undefined;
  if (bits === undefined) return true;
  let n: bigint;
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) return true;
    n = BigInt(value);
  } else if (typeof value === 'string' && WHOLE_NUMBER_TEXT.test(value)) {
    const text = value.trim().replace(/_/g, '');
    const negative = text.startsWith('-');
    const digits = text.replace(/^[+-]/, '');
    n = BigInt(digits) * (negative ? -1n : 1n);
  } else {
    return true;
  }
  const limit = 1n << (bits - 1n);
  return n >= -limit && n < limit;
}

function readsAs(kind: ColumnValueKind, value: unknown): boolean {
  if (tooLongForColumn(value)) return false;
  switch (kind) {
    case 'id':
      return typeof value === 'string' && PG_UUID_INPUT.test(value);
    case 'wholeNumber':
      return (typeof value === 'number' && Number.isInteger(value)) || (typeof value === 'string' && WHOLE_NUMBER_TEXT.test(value));
    case 'number':
      return (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && NUMBER_TEXT.test(value));
    case 'dateTime':
      if (value instanceof Date) return Number.isFinite(value.getTime());
      return typeof value === 'string' && readsAsDateTime(value);
    case 'yesNo':
      return typeof value === 'boolean' || value === 0 || value === 1
        || (typeof value === 'string' && PG_BOOLEAN_TEXT.test(value));
  }
}

/** The scalars an operator hands its column, or null for an operator whose value is not a column value. */
// A value of the wrong shape for its operator (a list for greaterThan, a
// scalar for between) is not read here: the operand-shape checks word it.
function columnScalars(operator: FilterOperator, value: FilterValue): unknown[] | null {
  const isRecord = value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
  switch (operator) {
    case 'equals': case 'notEquals':
    case 'greaterThan': case 'greaterThanOrEquals': case 'lessThan': case 'lessThanOrEquals':
    case 'before': case 'after':
      // No value at all is the operand-shape checks' to word, as before.
      return Array.isArray(value) || isRecord || value === null || value === undefined ? null : [value];
    case 'in': case 'notIn':
      return Array.isArray(value) ? (value as unknown[]) : null;
    case 'between':
      return isRecord && 'from' in value && 'to' in value ? [value.from, value.to] : null;
    default:
      return null;
  }
}

/**
 * Why a condition's value cannot be read by its column, naming the field, or
 * null when it can (#14387). `validateFilter` reports it so the preview, the
 * device list and the group routes answer 400; `buildConditionSQL` throws it
 * as a FilterValueError for callers that compile without validating.
 */
function unreadableColumnValueMessage(field: string, operator: FilterOperator, value: FilterValue): string | null {
  const type = columnValueType(field);
  if (!type) return null;
  const { kind, sqlType } = type;
  if (operator === 'withinLast' || operator === 'notWithinLast') {
    if (!value || typeof value !== 'object' || !('amount' in value) || !('unit' in value)) return null;
    const { amount, unit } = value as { amount?: unknown; unit?: unknown };
    const long = [amount, unit].find(tooLongForColumn);
    if (long !== undefined) {
      return `${field} ${operator} takes an amount and a unit of at most ${MAX_COLUMN_VALUE_LENGTH} characters; ${shownValue(long)} is not one`;
    }
    const n = typeof amount === 'number' ? amount : typeof amount === 'string' && amount.trim() !== '' ? Number(amount) : Number.NaN;
    if (Number.isFinite(n) && n > 0 && typeof unit === 'string' && DURATION_UNITS.has(unit)) return null;
    return `${field} ${operator} takes an amount above 0 and a unit (minutes, hours, days, weeks or months)`;
  }
  const scalars = columnScalars(operator, value) ?? [];
  // Measured first, each list item and range end on its own.
  const long = scalars.findIndex(tooLongForColumn);
  if (long >= 0) {
    return `${field} ${operator} takes ${VALUE_KIND_TEXT[kind]} of at most ${MAX_COLUMN_VALUE_LENGTH} characters; ${shownValue(scalars[long])} is not one`;
  }
  const unread = scalars.findIndex((v) => !readsAs(kind, v));
  const outOfRange = kind === 'wholeNumber' && sqlType && unread < 0
    ? scalars.findIndex((v) => !wholeNumberFitsColumn(sqlType, v))
    : -1;
  if (outOfRange >= 0) {
    const limit = 1n << (WHOLE_NUMBER_BITS[sqlType!]! - 1n);
    return `${field} ${operator} takes a whole number from ${-limit} to ${limit - 1n}; ${shownValue(scalars[outOfRange])} is not one`;
  }
  const at = unread;
  if (at < 0) return null;
  return `${field} ${operator} takes ${VALUE_KIND_TEXT[kind]}; ${shownValue(scalars[at] ?? null)} is not one`;
}

/**
 * A day count is a fraction (27 minutes are 0.019 days), so "is 3" would match
 * almost nothing: for "is" and "is not" it counts whole days (#16141). The other
 * operators keep the fraction: "over 7" holds from the first moment after 7 days.
 */
export function dayCountSql(field: string, operator: FilterOperator, days: SQL<unknown>): SQL<unknown> {
  return (field === 'daysSinceLastSeen' || field === 'daysSinceEnrolled') && (operator === 'equals' || operator === 'notEquals')
    ? sql`FLOOR(${days})`
    : days;
}

// Build a SQL predicate applying an operator to a column expression. The
// expression may be a plain device column or a correlated subquery (related
// tables / latest-metric), so this stays purely about operator semantics.
//
// Every user-supplied scalar goes through `sqlValue` rather than being
// interpolated bare (#3369). `columnRef` is an arbitrary `SQL` expression, not
// a `Column`, so Drizzle has no encoder to consult and would hand postgres.js
// the raw JS object — for a `Date` that throws ERR_INVALID_ARG_TYPE at the
// driver's Bind step, and because the request runs inside a `begin()`
// transaction the throw escapes as an HTTP 500 rather than a handled error.
// `FilterValue` can carry a live `Date` from an internal caller. A request's
// rule no longer does: the shared schema coerces nothing, and the request-rule
// check (`requestRule.ts`) stores a Date as its ISO text (#14387).
//
// Exported for the device list's network and manual asset branches
// (services/deviceListQuery/classes.ts), which compare their own columns with
// the same operator semantics.
export function applyOperator(columnRef: SQL<unknown>, operator: FilterOperator, value: FilterValue): SQL<unknown> {
  switch (operator) {
    case 'equals':
      return sql`${columnRef} = ${sqlValue(value)}`;
    case 'notEquals':
      return sql`${columnRef} != ${sqlValue(value)}`;
    case 'greaterThan':
      return sql`${columnRef} > ${sqlValue(value)}`;
    case 'greaterThanOrEquals':
      return sql`${columnRef} >= ${sqlValue(value)}`;
    case 'lessThan':
      return sql`${columnRef} < ${sqlValue(value)}`;
    case 'lessThanOrEquals':
      return sql`${columnRef} <= ${sqlValue(value)}`;
    case 'contains':
      return sql`${columnRef} ILIKE ${'%' + escapeLikePattern(String(value)) + '%'}`;
    case 'notContains':
      return sql`${columnRef} NOT ILIKE ${'%' + escapeLikePattern(String(value)) + '%'}`;
    case 'startsWith':
      return sql`${columnRef} ILIKE ${escapeLikePattern(String(value)) + '%'}`;
    case 'endsWith':
      return sql`${columnRef} ILIKE ${'%' + escapeLikePattern(String(value))}`;
    case 'matches':
      return sql`${columnRef} ~ ${sqlValue(value)}`;
    case 'in':
      if (Array.isArray(value)) {
        // Empty IN matches nothing. Build an explicit IN list (each value bound
        // separately) rather than `= ANY($1)`: postgres.js interpolates a JS
        // array as a row tuple `($1, $2)`, which Postgres rejects with "op
        // ANY/ALL (array) requires array on right side". Mirrors the software
        // `in` path above.
        if (value.length === 0) return sql`FALSE`;
        const items = (value as unknown[]).map((v) => sqlValue(v));
        return sql`${columnRef} IN (${sql.join(items, sql`, `)})`;
      }
      throw new Error('Value must be array for "in" operator');
    case 'notIn':
      if (Array.isArray(value)) {
        // Empty NOT IN matches everything; otherwise an explicit NOT IN list
        // for the same reason as `in` above.
        if (value.length === 0) return sql`TRUE`;
        const items = (value as unknown[]).map((v) => sqlValue(v));
        return sql`${columnRef} NOT IN (${sql.join(items, sql`, `)})`;
      }
      throw new Error('Value must be array for "notIn" operator');
    // A bare `${value}` here bound the JS array as a row tuple `($1, $2)`, and
    // Postgres 500'd with "operator does not exist: text[] && record" (#8760
    // review). Bind a real text[] built from one parameter per element, the
    // same pattern as sqlUuidArray.
    case 'hasAny':
      if (Array.isArray(value)) {
        return sql`${columnRef} && ${sqlTextArray(value)}`;
      }
      throw new Error('Value must be array for "hasAny" operator');
    case 'hasAll':
      if (Array.isArray(value)) {
        return sql`${columnRef} @> ${sqlTextArray(value)}`;
      }
      throw new Error('Value must be array for "hasAll" operator');
    case 'isEmpty':
      return sql`${columnRef} = '{}'::text[]`;
    case 'isNotEmpty':
      return sql`${columnRef} != '{}'::text[]`;
    case 'isNull':
      return sql`${columnRef} IS NULL`;
    case 'isNotNull':
      return sql`${columnRef} IS NOT NULL`;
    case 'before':
      return sql`${columnRef} < ${sqlValue(value)}`;
    case 'after':
      return sql`${columnRef} > ${sqlValue(value)}`;
    case 'between':
      if (typeof value === 'object' && value !== null && 'from' in value && 'to' in value) {
        return sql`${columnRef} BETWEEN ${sqlValue(value.from)} AND ${sqlValue(value.to)}`;
      }
      throw new Error('Value must have from/to for "between" operator');
    case 'withinLast':
      if (typeof value === 'object' && value !== null && 'amount' in value && 'unit' in value) {
        const interval = getIntervalSQL(value.amount, value.unit);
        return sql`${columnRef} >= NOW() - ${interval}`;
      }
      throw new Error('Value must have amount/unit for "withinLast" operator');
    case 'notWithinLast':
      if (typeof value === 'object' && value !== null && 'amount' in value && 'unit' in value) {
        const interval = getIntervalSQL(value.amount, value.unit);
        return sql`${columnRef} < NOW() - ${interval}`;
      }
      throw new Error('Value must have amount/unit for "notWithinLast" operator');
    default:
      throw new Error(`Unsupported operator: ${operator}`);
  }
}

function getIntervalSQL(amount: number, unit: string): SQL<unknown> {
  const normalizedAmount = Number(amount);
  if (!Number.isFinite(normalizedAmount) || normalizedAmount <= 0) {
    throw new Error(`Invalid interval amount: ${amount}`);
  }

  switch (unit) {
    case 'minutes':
      return sql`${normalizedAmount} * INTERVAL '1 minute'`;
    case 'hours':
      return sql`${normalizedAmount} * INTERVAL '1 hour'`;
    case 'days':
      return sql`${normalizedAmount} * INTERVAL '1 day'`;
    case 'weeks':
      return sql`${normalizedAmount} * INTERVAL '1 week'`;
    case 'months':
      return sql`${normalizedAmount} * INTERVAL '1 month'`;
    default:
      throw new Error(`Invalid time unit: ${unit}`);
  }
}

export function buildGroupSQL(group: FilterConditionGroup, options: FilterCompileOptions = {}): SQL<unknown> {
  if (group.conditions.length === 0) {
    return sql`TRUE`;
  }

  const conditionSQLs = group.conditions.map(condition => {
    if ('operator' in condition && (condition.operator === 'AND' || condition.operator === 'OR')) {
      // It's a nested group
      return buildGroupSQL(condition as FilterConditionGroup, options);
    } else {
      // It's a single condition
      return buildConditionSQL(condition as FilterCondition, options);
    }
  });

  if (group.operator === 'AND') {
    return sql.join(conditionSQLs, sql` AND `);
  } else {
    return sql`(${sql.join(conditionSQLs, sql` OR `)})`;
  }
}

// ============================================
// Filter Evaluation Functions
// ============================================

export interface EvaluateFilterOptions extends FilterCompileOptions {
  orgId: string;
  limit?: number;
  offset?: number;
  /**
   * Site-axis allowlist (auth.allowedSiteIds). When provided (non-null), results
   * are additionally confined to these sites. RLS does NOT enforce the site
   * axis, so a site-restricted caller (org scope) MUST pass it — otherwise the
   * preview returns the whole org's devices regardless of site restriction.
   * Omit/null = unrestricted (system/partner scope and the dynamic-group /
   * deployment / automation back-ends, which run with no per-user site scope).
   * Empty array = caller has no accessible sites → matches nothing.
   * (#sec-review-1)
   */
  allowedSiteIds?: string[] | null;
  /**
   * Exact-device allowlist (`auth.allowedDeviceIds`), the axis that actually
   * bounds a preconfigured agent run (#6096). Independent of
   * `allowedSiteIds`: a device-bound run shares its site with every sibling
   * device, and a device-LESS analysis run carries this axis with no site
   * axis at all. `undefined`/`null` means unrestricted; `[]` matches nothing.
   */
  allowedDeviceIds?: readonly string[] | null;
  /**
   * Leave out removed (`status = 'decommissioned'`) devices (#9933). Set by
   * every dynamic-group path — preview, full evaluation and the per-device
   * twin — so group membership, which feeds policy and patch targeting, uses
   * the same population /devices shows. Opt-in rather than the default because
   * the generic filter preview also serves the device list's "show removed"
   * view, where removed devices are the point.
   */
  excludeDecommissioned?: boolean;
}

/** Options for {@link deviceMatchesFilter}; see EvaluateFilterOptions for each field. */
export type DeviceMatchesFilterOptions = Pick<EvaluateFilterOptions, 'excludeDecommissioned' | 'machineSoftwareOnly'>;

/**
 * Optional site-axis predicate for the devices query. See
 * EvaluateFilterOptions.allowedSiteIds.
 */
function siteScopeCondition(allowedSiteIds: string[] | null | undefined): SQL | undefined {
  if (allowedSiteIds == null) return undefined;
  if (allowedSiteIds.length === 0) return sql`false`;
  return inArray(devices.siteId, allowedSiteIds);
}

/**
 * Exact-device counterpart of {@link siteScopeCondition}. Same null/empty
 * semantics: absent means unrestricted, `[]` matches nothing.
 */
function deviceIdScopeCondition(allowedDeviceIds: readonly string[] | null | undefined): SQL | undefined {
  if (allowedDeviceIds == null) return undefined;
  if (allowedDeviceIds.length === 0) return sql`false`;
  return inArray(devices.id, [...allowedDeviceIds]);
}

function decommissionedScopeCondition(excludeDecommissioned: boolean | undefined): SQL | undefined {
  return excludeDecommissioned ? ne(devices.status, 'decommissioned') : undefined;
}

// The `matches` operator emits a Postgres regex (`~`). `MAX_REGEX_PATTERN_LENGTH`
// bounds the pattern's *size*, but not catastrophic backtracking — `(a+)+$` is six
// characters and still pathological — so a crafted short pattern could otherwise
// pin a worker (ReDoS). This caps the *execution time* of any filter query with a
// transaction-local statement_timeout, which the length cap cannot do on its own.
export const FILTER_QUERY_TIMEOUT_MS = 500;
/**
 * The same limit for one preview query that stands in for a query per org. Row
 * security on some tables costs time per row and accessible org, so a cheap
 * filter over hundreds of orgs can pass 500 ms, and asking each org in turn
 * then takes seconds.
 */
export const ALL_ORGS_PREVIEW_TIMEOUT_MS = 2000;

export type FilterQueryTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The bounded `statement_timeout` above cancelled the filter query (SQLSTATE
 * 57014). That is the guard working as designed — the filter is valid, it is
 * just too expensive — so callers translate this into a 4xx telling the user
 * to narrow it, never the 500 a raw `PostgresError` used to produce (#5181 /
 * BREEZE-2C). Any other SQLSTATE propagates untouched and keeps its 500.
 */
export class FilterQueryTimeoutError extends Error {
  /**
   * NOT named `code`. `pgErrorCode` (utils/pgErrors.ts) duck-types any error
   * with a string `.code`, checking the OUTER object before walking `.cause` —
   * so a `code` field here would shadow the real SQLSTATE sitting on the cause
   * and make `sentry.ts` tag the event `pg_code: 'filter_query_timeout'`
   * instead of `'57014'`, defeating the SQLSTATE grouping that tag exists for.
   * Any error class that wraps a Postgres error as its cause has to avoid the
   * name.
   */
  readonly errorCode = 'filter_query_timeout';
  constructor(options?: { cause?: unknown }) {
    super('Filter query exceeded its time budget', options);
  }
}

/**
 * Run a filter query under a bounded statement_timeout. Uses `db.transaction` so
 * the timeout applies whether the caller is inside the request's RLS transaction
 * (a SAVEPOINT that inherits the tenant GUCs) or on the bare connection pool (the
 * AI-fleet tool path runs outside the request db context). The DB role and RLS
 * posture are identical to running the query directly — this only adds the bound.
 * Queries MUST run on the passed `tx` (not the `db` proxy) so they execute inside
 * the transaction where the timeout is set.
 *
 * Exported for every caller that renders filter-engine SQL (`buildGroupSQL`)
 * outside this module, e.g. the `get_fleet_device_stats` AI tool (#12655): the
 * bound is the caller's to apply, so run the statements here. Catch
 * {@link FilterQueryTimeoutError} OUTSIDE this call, and do not start it beside
 * sibling statements in a `Promise.all` (it opens savepoints when a request
 * context is held; docs/agents/tenancy-rls.md). `timeoutMs`
 * defaults to {@link FILTER_QUERY_TIMEOUT_MS}.
 *
 * `run` may lower the limit further. The limit in force before the call is
 * back when it returns or throws.
 */
export async function withFilterStatementTimeout<T>(
  run: (tx: FilterQueryTx) => Promise<T>,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? FILTER_QUERY_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('withFilterStatementTimeout: timeoutMs must be a positive integer');
  }
  return db.transaction(async (tx) => {
    // Whole milliseconds (`pg_settings` reports this setting in its base unit),
    // so the restore below can carry it as an integer literal.
    const previousResult = await tx.execute(
      sql`select setting::bigint as prior_ms from pg_catalog.pg_settings where name = 'statement_timeout'`
    );
    const previousMs = readPriorMs(previousResult);
    // Nothing to put back means no way to keep the promise below: refuse
    // before any read rather than leave the bound, or no bound, in force.
    if (previousMs === null) {
      const rows = Array.isArray(previousResult) ? previousResult : (previousResult as { rows?: unknown[] }).rows;
      const got = (rows?.[0] as { prior_ms?: unknown } | undefined)?.prior_ms;
      throw new Error(
        `withFilterStatementTimeout: could not read the statement_timeout to restore (got ${rows ? `${typeof got} ${String(got)}` : 'no rows'})`
      );
    }
    await tx.execute(
      sql`select set_config('statement_timeout', ${`${timeoutMs}ms`}, true)`
    );
    try {
      // A savepoint of its own, so a statement `run` fails AND swallows (the
      // driver rethrows it when its scope ends) is still classified below.
      const result = await tx.transaction((queryTx) => run(queryTx));
      // Every read has finished. The restore runs under whatever limit `run`
      // left, as low as GROUP_CHECK_MIN_STATEMENT_MS (#12715), so it is one
      // `SET LOCAL` with nothing to bind and no function to call:
      //   - no parameters: postgres.js sends a statement with parameters that
      //     is not prepared on the connection (drizzle's `execute` does not
      //     prepare) as Parse/Describe/Flush, waits for the reply, then sends
      //     Bind/Execute, and the server's statement timer runs across that
      //     wait, so an event-loop stall here cancelled it. Without parameters
      //     it is one simple-protocol Query message, which the server parses
      //     and executes with no client round trip in between.
      //   - no function: `set_config` resolves through the search_path `run`
      //     may have changed; `SET` does not.
      // `previousMs` is an integer that readPriorMs range-checked, so the literal
      // cannot carry anything else.
      //
      // It stays inside this try: should even this be cancelled, that is still
      // a timeout and the check is refused, never passed (#12656). Only on
      // success: every throw rolls `tx` back, which reverts the limit, and a
      // statement sent on the way out could replace the error being reported.
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${previousMs}`));
      return result;
    } catch (error) {
      // Anything that is not a cancellation — a bad column, a lock error, a
      // dropped connection — is a real fault and keeps its existing 500 path.
      //
      // 57014 is `query_canceled`, and this function's own 500ms
      // `statement_timeout` is NOT its only source: `pg_cancel_backend()` and a
      // hot-standby recovery conflict raise it too. Discriminating further
      // would mean matching the driver's message text, which is localized by
      // `lc_messages` and so would silently stop matching on a differently
      // configured deployment — worse than the imprecision. The imprecision is
      // bounded and acceptable here: the window is 500ms wide (2 s for a preview over all orgs), the caller's
      // worst case is being told to narrow a filter that was actually
      // cancelled by an operator, and the event code's registry entry records
      // this caveat so triage does not read the warning as proof of a slow
      // filter. What it must never do is silently swallow a genuine fault, and
      // it does not — every other SQLSTATE still propagates untouched.
      if (pgErrorCode(error) === '57014') throw new FilterQueryTimeoutError({ cause: error });
      throw error;
    }
  });
}

/**
 * Evaluate a filter and return matching device IDs
 */
export async function evaluateFilter(
  filter: FilterConditionGroup,
  options: EvaluateFilterOptions
): Promise<FilterEvaluationResult> {
  const { orgId, limit, offset } = options;
  const siteScope = siteScopeCondition(options.allowedSiteIds);
  const deviceScope = deviceIdScopeCondition(options.allowedDeviceIds);
  const statusScope = decommissionedScopeCondition(options.excludeDecommissioned);

  // Determine which tables we need to join
  const fieldsUsed = extractFieldsFromFilter(filter);
  const needsHardwareJoin = fieldsUsed.some(f => f.startsWith('hardware.'));
  const needsNetworkJoin = fieldsUsed.some(f => f.startsWith('network.'));
  const needsMetricsJoin = fieldsUsed.some(f => f.startsWith('metrics.'));
  const needsSoftwareJoin = fieldsUsed.some(f => f.startsWith('software.'));
  const needsGroupsJoin = fieldsUsed.includes('groupId');

  // Build the WHERE clause
  const filterSQL = buildGroupSQL(filter, options);

  // Note: In a real implementation, we'd add the joins here
  // For now, we'll handle simple device-table-only queries
  // isEphemeral=false on every evaluation/preview query: Quick Support devices
  // are reachable via accessibleOrgIds by design, and must never be swept into
  // a dynamic device group.
  const results = await withFilterStatementTimeout(async (tx) =>
    tx
      .select({ id: devices.id })
      .from(devices)
      .where(and(eq(devices.orgId, orgId), eq(devices.isEphemeral, false), siteScope, deviceScope, statusScope, filterSQL))
  );

  return {
    deviceIds: results.map(r => r.id),
    totalCount: results.length,
    evaluatedAt: new Date()
  };
}

/**
 * {@link evaluateFilter} over several orgs in ONE statement (#12324): the
 * Alerts list applies the device filter on every page fetch, and a partner's
 * All-organizations view would otherwise run one query per accessible org each
 * time. Same scoping as evaluateFilter — `isEphemeral = false`, the site,
 * device and decommissioned axes — with the org axis widened to `orgIds`. The
 * caller must pass only orgs it has already authorized; RLS still applies. An
 * empty list matches nothing and issues no query.
 */
export async function evaluateFilterInOrgs(
  filter: FilterConditionGroup,
  options: Omit<EvaluateFilterOptions, 'orgId' | 'limit' | 'offset'> & { orgIds: readonly string[]; timeoutMs?: number }
): Promise<FilterEvaluationResult & { organizationCount: number }> {
  if (options.orgIds.length === 0) {
    return { deviceIds: [], totalCount: 0, organizationCount: 0, evaluatedAt: new Date() };
  }
  const siteScope = siteScopeCondition(options.allowedSiteIds);
  const deviceScope = deviceIdScopeCondition(options.allowedDeviceIds);
  const statusScope = decommissionedScopeCondition(options.excludeDecommissioned);
  const filterSQL = buildGroupSQL(filter, options);
  const results = await withFilterStatementTimeout(async (tx) =>
    tx
      .select({ id: devices.id, orgId: devices.orgId })
      .from(devices)
      .where(and(inArray(devices.orgId, [...options.orgIds]), eq(devices.isEphemeral, false), siteScope, deviceScope, statusScope, filterSQL)),
    { timeoutMs: options.timeoutMs }
  );
  return {
    deviceIds: results.map(r => r.id),
    totalCount: results.length,
    organizationCount: new Set(results.map(r => r.orgId)).size,
    evaluatedAt: new Date()
  };
}

/**
 * Evaluate a filter and return preview results with device details
 */
export async function evaluateFilterWithPreview(
  filter: FilterConditionGroup,
  options: EvaluateFilterOptions & { previewLimit?: number }
): Promise<FilterPreviewResult> {
  const { orgId, previewLimit = 10 } = options;
  const siteScope = siteScopeCondition(options.allowedSiteIds);
  const deviceScope = deviceIdScopeCondition(options.allowedDeviceIds);
  const statusScope = decommissionedScopeCondition(options.excludeDecommissioned);

  const filterSQL = buildGroupSQL(filter, options);

  const { countResult, previewDevices } = await withFilterStatementTimeout(async (tx) => {
    // Get count first
    const [countResult] = await tx
      .select({ count: sql<number>`count(*)` })
      .from(devices)
      .where(and(eq(devices.orgId, orgId), eq(devices.isEphemeral, false), siteScope, deviceScope, statusScope, filterSQL));

    // Get preview devices
    const previewDevices = await tx
      .select({
        id: devices.id,
        hostname: devices.hostname,
        displayName: devices.displayName,
        osType: devices.osType,
        status: devices.status,
        lastSeenAt: devices.lastSeenAt
      })
      .from(devices)
      .where(and(eq(devices.orgId, orgId), eq(devices.isEphemeral, false), siteScope, deviceScope, statusScope, filterSQL))
      .limit(previewLimit);

    return { countResult, previewDevices };
  });

  return {
    totalCount: Number(countResult?.count ?? 0),
    devices: previewDevices.map(d => ({
      id: d.id,
      hostname: d.hostname,
      displayName: d.displayName,
      osType: d.osType,
      status: d.status,
      lastSeenAt: d.lastSeenAt
    })),
    evaluatedAt: new Date()
  };
}

/**
 * {@link evaluateFilterWithPreview} over several orgs, in one count and one
 * sample query instead of a pair per org. Same scoping as
 * {@link evaluateFilterInOrgs}: the caller passes only orgs it has already
 * authorized, and RLS still applies. The sample is filled org by org in
 * `orgIds` order, as asking each org in turn would.
 *
 * Returns null when {@link ALL_ORGS_PREVIEW_TIMEOUT_MS} cancels it: each org
 * may still fit its own limit, so the caller asks them in turn.
 */
export async function evaluateFilterWithPreviewInOrgs(
  filter: FilterConditionGroup,
  options: Omit<EvaluateFilterOptions, 'orgId' | 'limit' | 'offset'> & { orgIds: readonly string[]; previewLimit?: number }
): Promise<{ totalCount: number; organizationCount: number; devices: Array<FilterPreviewDevice & { orgId: string }> } | null> {
  const { orgIds, previewLimit = 10 } = options;
  const filterSQL = buildGroupSQL(filter);
  const matching = (ids: readonly string[]) => and(
    inArray(devices.orgId, [...ids]),
    eq(devices.isEphemeral, false),
    siteScopeCondition(options.allowedSiteIds),
    deviceIdScopeCondition(options.allowedDeviceIds),
    decommissionedScopeCondition(options.excludeDecommissioned),
    filterSQL
  );
  try {
    return await withFilterStatementTimeout(async (tx) => {
      const counts = await tx
        .select({ orgId: devices.orgId, count: sql<number>`count(*)`.mapWith(Number) })
        .from(devices)
        .where(matching(orgIds))
        .groupBy(devices.orgId);
      const countByOrg = new Map(counts.map((row) => [row.orgId, row.count]));

      // The first orgs that together fill the sample.
      const sampleOrgIds: string[] = [];
      let filled = 0;
      for (const orgId of orgIds) {
        if (filled >= previewLimit) break;
        const count = countByOrg.get(orgId);
        if (!count) continue;
        sampleOrgIds.push(orgId);
        filled += count;
      }

      const sample = sampleOrgIds.length === 0 ? [] : await tx
        .select({
          id: devices.id,
          hostname: devices.hostname,
          displayName: devices.displayName,
          osType: devices.osType,
          status: devices.status,
          lastSeenAt: devices.lastSeenAt,
          orgId: devices.orgId
        })
        .from(devices)
        .where(matching(sampleOrgIds))
        // One org needs no order, and without it the read stops at the limit.
        .orderBy(...(sampleOrgIds.length > 1 ? [sql`array_position(${sqlUuidArray(sampleOrgIds)}, ${devices.orgId})`] : []))
        .limit(previewLimit);

      return {
        totalCount: counts.reduce((total, row) => total + row.count, 0),
        organizationCount: counts.length,
        devices: sample
      };
    }, { timeoutMs: ALL_ORGS_PREVIEW_TIMEOUT_MS });
  } catch (error) {
    if (!(error instanceof FilterQueryTimeoutError)) throw error;
    console.warn(`[filterPreview] preview over ${orgIds.length} orgs timed out; asking each org`);
    return null;
  }
}

/**
 * Check if a single device matches a filter
 */
export async function deviceMatchesFilter(
  deviceId: string,
  filter: FilterConditionGroup,
  options: DeviceMatchesFilterOptions = {}
): Promise<boolean> {
  const filterSQL = buildGroupSQL(filter, options);
  const statusScope = decommissionedScopeCondition(options.excludeDecommissioned);

  const [result] = await withFilterStatementTimeout(async (tx) =>
    tx
      .select({ id: devices.id })
      .from(devices)
      .where(and(eq(devices.id, deviceId), statusScope, filterSQL))
      .limit(1)
  );

  return Boolean(result);
}

/**
 * The most filters one statement of {@link deviceMatchesFilters} evaluates.
 * A chunk of the heaviest filter shapes plans far below `jit_above_cost`
 * (checked in groupMembership.parity.integration.test.ts), so JIT compile
 * time does not eat the chunk's statement limit.
 */
export const DEVICE_FILTER_CHUNK_SIZE = 25;

/**
 * SQLSTATE and Postgres's own message for a failed chunk: the innermost
 * error that carries a SQLSTATE. The driver's wrapper message, which holds the
 * statement and its bound filter values, is left out.
 */
export function describeChunkFailure(error: unknown): string {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    const { code, message } = current as { code?: unknown; message?: unknown };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return `${code} ${String(message ?? '')}`.trim();
    current = (current as { cause?: unknown }).cause;
  }
  return error instanceof Error ? error.name : typeof error;
}

export interface DeviceFilterMatches {
  /** Keys whose filter matches the device. */
  matched: Set<string>;
  /** Keys whose filter could not be evaluated, each with the error {@link deviceMatchesFilter} raised for it alone. */
  failed: Map<string, unknown>;
}

/**
 * One chunk's statement for {@link deviceMatchesFilters}: branch `i` has the
 * single-filter query's WHERE and LIMIT 1 for `wheres[i]` and selects `i` when
 * the device matches. `wheres` is non-empty and in chunk order; the caller
 * maps each returned index back to its filter. Exported for the plan-cost
 * check in groupMembership.parity.integration.test.ts.
 */
export function deviceFiltersChunkSQL(
  deviceId: string,
  wheres: readonly SQL<unknown>[],
  options: DeviceMatchesFilterOptions = {}
): SQL<unknown> {
  const statusScope = decommissionedScopeCondition(options.excludeDecommissioned);
  // The index is a literal from this loop, not caller input.
  return sql.join(
    wheres.map((where, i) => sql`(select ${sql.raw(String(i))} as k from ${devices} where ${and(eq(devices.id, deviceId), statusScope, where)} limit 1)`),
    sql` union all `
  );
}

/**
 * {@link deviceMatchesFilter} for many filters of one device (#13870), up to
 * DEVICE_FILTER_CHUNK_SIZE per statement. Each filter is one `UNION ALL`
 * branch with the single-filter query's WHERE (device, status scope, filter)
 * and LIMIT 1, selecting its index in the chunk. Postgres plans each branch as
 * it plans that query alone, so a filter fails or matches in a branch exactly
 * when it does alone. (A filter written into a select list instead is not
 * planned the same way: a `matches` pattern Postgres cannot compile fails the
 * single-filter query while planning, whatever the device row, but only fails
 * a select-list expression once a row reaches it.) Same caller DB context and
 * RLS, same tables read.
 *
 * Each chunk runs under FILTER_QUERY_TIMEOUT_MS, the limit one filter gets,
 * not a multiple of it. A chunk that fails for any reason (a filter Postgres
 * refuses, the time limit, a bind error) is evaluated again one filter at a
 * time through deviceMatchesFilter, so every error belongs to one filter and
 * the other filters keep their answers; a chunk that times out costs its own
 * limit plus up to one limit per filter evaluated again. A filter the engine
 * refuses to compile, or the only compilable filter of a chunk, is evaluated
 * alone; a compile refusal is recorded in `failed` with the same error. Every
 * statement runs through withFilterStatementTimeout, so a failure rolls back
 * only that statement (a savepoint when the caller holds a transaction).
 * Throws on a duplicate key.
 */
export async function deviceMatchesFilters(
  deviceId: string,
  filters: ReadonlyArray<{ key: string; filter: FilterConditionGroup }>,
  options: DeviceMatchesFilterOptions = {}
): Promise<DeviceFilterMatches> {
  const seen = new Set<string>();
  for (const { key } of filters) {
    if (seen.has(key)) throw new Error(`deviceMatchesFilters: duplicate key ${key}`);
    seen.add(key);
  }
  const result: DeviceFilterMatches = { matched: new Set(), failed: new Map() };
  const evaluateAlone = async (entry: { key: string; filter: FilterConditionGroup }) => {
    try {
      if (await deviceMatchesFilter(deviceId, entry.filter, options)) result.matched.add(entry.key);
    } catch (error) {
      result.failed.set(entry.key, error);
    }
  };
  for (let offset = 0; offset < filters.length; offset += DEVICE_FILTER_CHUNK_SIZE) {
    const compiled: Array<{ key: string; filter: FilterConditionGroup; where: SQL<unknown> }> = [];
    for (const entry of filters.slice(offset, offset + DEVICE_FILTER_CHUNK_SIZE)) {
      let where: SQL<unknown>;
      try {
        where = buildGroupSQL(entry.filter, options);
      } catch {
        await evaluateAlone(entry);
        continue;
      }
      compiled.push({ ...entry, where });
    }
    if (compiled.length === 1) await evaluateAlone(compiled[0]!);
    if (compiled.length <= 1) continue;
    const statement = deviceFiltersChunkSQL(deviceId, compiled.map(({ where }) => where), options);
    let rows: Array<{ k: unknown }>;
    try {
      rows = [...await withFilterStatementTimeout(async (tx) => tx.execute<{ k: unknown }>(statement))];
    } catch (error) {
      console.warn(`[filterEngine] ${compiled.length} filters for device ${deviceId} failed as one statement (${describeChunkFailure(error)}); evaluating each on its own`);
      for (const entry of compiled) await evaluateAlone(entry);
      continue;
    }
    for (const { k } of rows) {
      const entry = compiled[Number(k)];
      if (!entry) throw new Error(`deviceMatchesFilters: unexpected branch index ${String(k)}`);
      result.matched.add(entry.key);
    }
  }
  return result;
}

/**
 * Extract all field keys used in a filter (for optimization)
 */
export function extractFieldsFromFilter(filter: FilterConditionGroup | FilterCondition): string[] {
  const fields: string[] = [];

  if ('conditions' in filter) {
    // It's a group
    for (const condition of filter.conditions) {
      fields.push(...extractFieldsFromFilter(condition as FilterConditionGroup | FilterCondition));
    }
  } else if ('field' in filter) {
    // It's a single condition
    fields.push(filter.field);
  }

  return [...new Set(fields)]; // Remove duplicates
}

/**
 * Validate a filter structure
 */
export interface ValidateFilterOptions {
  /**
   * The rule is one already stored and read as it was accepted: a group's rule
   * read for targeting, a saved filter being converted, or the stored rule
   * sent back unchanged on a partner group or saved filter save. A value its
   * column cannot read is then left to evaluation, which refuses it as before,
   * so such a rule does not newly fail to load or be renamed (#14387). A rule
   * being written, previewed, or put into effect by the save (an org group's
   * rule, a static group made dynamic) is checked in full.
   */
  storedRule?: boolean;
}

export const SITE_EXCLUSION_EMPTY_MESSAGE = 'Choose at least one site to exclude';
const SITE_EXCLUSION_LIST_MESSAGE = 'siteId notIn takes a list of site ids';

export function validateFilter(
  filter: FilterConditionGroup | FilterCondition,
  options: ValidateFilterOptions = {},
): { valid: boolean; errors: string[] } {
  return validateFilterDefinition(filter, (condition) => {
    // Same check buildConditionSQL enforces, reported here so the preview and
    // group write routes answer 400 instead of failing at evaluation (#8773 sweep).
    if (condition.field === 'tags' && condition.operator === 'contains' && tagsContainsText(condition.value) === null) {
      return TAGS_CONTAINS_VALUE_MESSAGE;
    }
    // `siteId notIn []` compiles to TRUE (applyOperator): a rule holding it
    // would match every device its owner can see. A value that is not a list
    // would fail at compile with a plain Error (a 500). Both refused for stored
    // rules too; none can hold them, as the operator was not offered before #8957.
    if (condition.field === 'siteId' && condition.operator === 'notIn') {
      if (!Array.isArray(condition.value)) return SITE_EXCLUSION_LIST_MESSAGE;
      if (condition.value.length === 0) return SITE_EXCLUSION_EMPTY_MESSAGE;
    }
    const enumValues = pgEnumValuesForField(condition.field);
    return (enumValues && unknownEnumValueMessage(condition.field, enumValues, condition.operator, condition.value))
      // A value its column cannot read (an empty site id), #14387.
      || (options.storedRule ? null : unreadableColumnValueMessage(condition.field, condition.operator, condition.value))
      || null;
  });
}
