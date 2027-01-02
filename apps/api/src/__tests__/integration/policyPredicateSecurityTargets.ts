/**
 * The security, backup, compliance and agent run tables as targets of
 * policyPredicateDifferential.integration.test.ts. Listed after the device
 * detail tables, whose seed creates the devices.
 */
import { fixedId, rowId, TENANT_OFFSET, u, type Step, type Target, type Tenant, type Tenants } from './policyPredicateDifferentialModel';
import { deviceTarget, MERGED_DEVICE, MOVED_DEVICE, type DeviceTable } from './policyPredicateDeviceTargets';
import { orgClauseControls, special, type ClauseControl } from './policyPredicateNetworkTargets';

// Table numbers of the fixed ids.
const NO = {
  posture: 61, threats: 62, backupJobs: 63, backupConfigs: 64, elevation: 65, findings: 66, scans: 67, agentStatus: 68,
  compliance: 69, patchCompliance: 70, runs: 71, agents: 72, inventory: 73, mergeEvents: 74,
} as const;
const securityTarget = (d: DeviceTable) => deviceTarget({ ...d, onMergedDevice: true });
const ABC: Tenant[] = ['A', 'B', 'C'];
const parent = (no: number, k: Tenant) => fixedId(no, TENANT_OFFSET[k] + 1);
const perTenant = (row: (k: Tenant) => string) => ABC.map(row).join(', ');

export const SECURITY_POSTURE_SNAPSHOTS = securityTarget({
  name: 'security_posture_snapshots', no: NO.posture,
  cols: 'id, org_id, device_id, overall_score, risk_level, patch_compliance_score, encryption_score, av_health_score, '
    + 'firewall_score, open_ports_score, password_policy_score, os_currency_score, admin_exposure_score, recommendations',
  row: (t, id, device, k, label) => `(${u(id)}, ${u(t.org[k])}, ${u(device)}, 90, 'low', 90, 90, 90, 90, 90, 90, 90, 90, '["${label}"]')`,
  inPlaceSet: `overall_score = 40, risk_level = 'high'`,
  againSet: 'overall_score = overall_score - 1',
});

export const SECURITY_THREATS = securityTarget({
  name: 'security_threats', no: NO.threats,
  cols: 'id, org_id, device_id, provider, threat_name, severity, status, detected_at',
  row: (t, id, device, k, label) => `(${u(id)}, ${u(t.org[k])}, ${u(device)}, 'windows_defender', '${label}', 'high', 'detected', '2026-01-01')`,
  inPlaceSet: `status = 'quarantined', resolved_at = now()`,
  againSet: `threat_name = threat_name || ' again'`,
});

export const BACKUP_JOBS = securityTarget({
  name: 'backup_jobs', no: NO.backupJobs,
  cols: 'id, org_id, device_id, config_id, status, error_log',
  row: (t, id, device, k, label) => `(${u(id)}, ${u(t.org[k])}, ${u(device)}, ${u(parent(NO.backupConfigs, k))}, 'running', '${label}')`,
  moveToo: (to) => `config_id = ${u(parent(NO.backupConfigs, to))}`,
  inPlaceSet: `status = 'completed', completed_at = now()`,
  againSet: `error_log = error_log || ' again'`,
  before: (t) => [
    'INSERT INTO public.backup_configs (id, org_id, name, type, provider, provider_config) VALUES '
    + perTenant((k) => `(${u(parent(NO.backupConfigs, k))}, ${u(t.org[k])}, 'ppd ${k}', 'file', 'local', '{}')`),
  ],
});

// Its guard refuses a move; the devices triggers move the rows of a merge.
const elevationRow = (t: Tenants, id: string, device: string, k: Tenant, label: string) =>
  `(${u(id)}, ${u(t.org[k])}, ${u(device)}, 'uac_intercept', 'ppd', '${label}', 'setup.exe', 1)`;
export const ELEVATION_REQUESTS = securityTarget({
  name: 'elevation_requests', no: NO.elevation, immovable: true,
  cols: 'id, org_id, device_id, flow_type, subject_username, reason, target_executable_path, device_epoch',
  row: elevationRow,
  inPlaceSet: `status = 'denied', denial_reason = 'updated'`,
  againSet: `reason = reason || ' again'`,
  before: (t) => [
    'INSERT INTO public.elevation_requests (id, org_id, device_id, flow_type, subject_username, reason, target_executable_path, device_epoch) VALUES '
    + elevationRow(t, rowId(NO.elevation, 'C', 'keep'), t.device.C, 'C', 'C keep'),
  ],
  extra: () => [
    { name: 'update C row in place', kind: 'update', sql: `UPDATE public.elevation_requests SET reason = 'updated' WHERE id = ${u(rowId(NO.elevation, 'C', 'keep'))} RETURNING id` },
    { name: 'delete C row', kind: 'delete', sql: `DELETE FROM public.elevation_requests WHERE id = ${u(rowId(NO.elevation, 'C', 'keep'))} RETURNING id`, undo: true },
  ],
});

/** Organization C merged into B, with C kept for its privileged-access history. */
export const SEED_MERGED_HISTORY = (t: Tenants): string[] => [
  `INSERT INTO public.org_merge_events (id, partner_id, loser_org_id, loser_org_name, survivor_org_id, summary)
   VALUES (${u(fixedId(NO.mergeEvents, 1))}, ${u(t.partner2)}, ${u(t.org.C)}, 'ppd C', ${u(t.org.B)}, '{}')`,
  `INSERT INTO public.org_evidence_holds (loser_org_id, partner_id, survivor_org_id, merge_event_id, reason)
   VALUES (${u(t.org.C)}, ${u(t.partner2)}, ${u(t.org.B)}, ${u(fixedId(NO.mergeEvents, 1))}, 'pam_evidence')`,
];

export const SENSITIVE_DATA_FINDINGS = securityTarget({
  name: 'sensitive_data_findings', no: NO.findings,
  cols: 'id, org_id, device_id, scan_id, file_path, data_type, pattern_id, risk',
  row: (t, id, device, k, label) => `(${u(id)}, ${u(t.org[k])}, ${u(device)}, ${u(parent(NO.scans, k))}, '${label}', 'pii', 'ppd', 'high')`,
  moveToo: (to) => `scan_id = ${u(parent(NO.scans, to))}`,
  inPlaceSet: `risk = 'low'`,
  againSet: `file_path = file_path || ' again'`,
  before: (t) => [
    'INSERT INTO public.sensitive_data_scans (id, org_id, device_id) VALUES '
    + perTenant((k) => `(${u(parent(NO.scans, k))}, ${u(t.org[k])}, ${u(t.device[k])})`),
  ],
});

export const SECURITY_AGENT_DEVICE_STATUS = securityTarget({
  name: 'security_agent_device_status', no: NO.agentStatus, perDevice: true,
  cols: 'id, org_id, device_id, vendor, state, detail',
  row: (t, id, device, k, label) => `(${u(id)}, ${u(t.org[k])}, ${u(device)}, 'huntress', 'gap', '${label}')`,
  inPlaceSet: `state = 'covered', state_changed_at = now()`,
  againSet: `detail = detail || ' again'`,
});

// A row has no organization column: its policies look its device up.
const MOVED_ROWS = `id IN (${(['A', 'B'] as Tenant[]).map((k) => u(special(NO.compliance, 101, k))).join(', ')})`;
export const AUTOMATION_POLICY_COMPLIANCE = securityTarget({
  name: 'automation_policy_compliance', no: NO.compliance,
  cols: 'id, device_id, config_item_name, status',
  row: (_t, id, device, _k, label) => `(${u(id)}, ${u(device)}, '${label}', 'pending')`,
  byDevice: {
    orgOf: '(SELECT d.org_id FROM public.devices d WHERE d.id = x.device_id)',
    tenantOf: (row, t) => ABC.find((k) => row.device_id === t.device[k] || row.device_id === MOVED_DEVICE(k))
      ?? (row.device_id === MERGED_DEVICE ? 'A' : 'other'),
  },
  inPlaceSet: `status = 'compliant', last_checked_at = now()`,
  againSet: 'remediation_attempts = remediation_attempts + 1',
  extra: () => [
    { name: 'read the moved devices\' rows', kind: 'read', sql: `SELECT config_item_name FROM public.automation_policy_compliance WHERE ${MOVED_ROWS} ORDER BY id` },
    {
      name: 'multi-row update the moved devices\' rows', kind: 'update',
      sql: `WITH u AS (UPDATE public.automation_policy_compliance SET details = '{}' WHERE ${MOVED_ROWS} RETURNING id, config_item_name) SELECT * FROM u ORDER BY id`,
    },
  ],
});

export const DEVICE_PATCH_COMPLIANCE = securityTarget({
  name: 'device_patch_compliance', no: NO.patchCompliance, perDevice: true, keyedByDevice: true,
  cols: 'device_id, org_id, dirty_seq, exceptions',
  row: (t, _id, device, k, label) => `(${u(device)}, ${u(t.org[k])}, 1, '["${label}"]')`,
  inPlaceSet: 'os_awaiting = 1, evaluated_at = now()',
  againSet: 'os_awaiting = COALESCE(os_awaiting, 0) + 1',
  reportSet: 'exceptions = excluded.exceptions, evaluated_at = now()',
});

// The organization of a run never changes: its guard refuses that update.
export const AI_AGENT_RUNS = securityTarget({
  name: 'ai_agent_runs', no: NO.runs, policies: 1, immovable: true,
  cols: 'id, org_id, device_id, agent_id, trigger_kind, dedupe_key, mode_at_start, policy_snapshot, summary',
  row: (t, id, device, k, label) =>
    `(${u(id)}, ${u(t.org[k])}, ${u(device)}, ${u(parent(NO.agents, k))}, 'manual', 'ppd-${id}', 'shadow', '{}', '${label}')`,
  inPlaceSet: `status = 'completed', finished_at = now()`,
  againSet: `summary = summary || ' again'`,
  before: (t) => [
    `SELECT set_config('breeze.scope', 'system', true)`,
    'INSERT INTO public.ai_agents (id, org_id, kind, name, provisioned_by) VALUES '
    + perTenant((k) => `(${u(parent(NO.agents, k))}, ${u(t.org[k])}, 'triage', 'ppd ${k}', 'ppd')`),
  ],
});

/** Its one policy holds both clauses, with the system scope beside the helper. */
export const runClauseControls = (wrong: string): ClauseControl[] =>
  orgClauseControls(AI_AGENT_RUNS.table, wrong).map((c) => ({
    ...c, install: c.install.replace(/breeze_org_isolation_\w+/, 'ai_agent_runs_isolation'),
  }));

// Every table's row on the merged device, with the organization it is in.
export const MERGE_STEP = 'multi-row organization merge of an A device into B';
const mergeStep = (t: Tenants): Step => ({
  name: MERGE_STEP, kind: 'update', undo: true,
  sql: [
    'SET CONSTRAINTS ALL DEFERRED',
    `SET LOCAL breeze.ownership_change_cause = 'org_merge'`,
    `UPDATE public.devices SET org_id = ${u(t.org.B)}, site_id = ${u(t.site.B)} WHERE id = ${u(MERGED_DEVICE)}`,
    SECURITY_TARGETS.map((x) => `SELECT '${x.table}' AS tbl, ${x.orgOf ?? 'x.org_id'} AS org_id FROM ${x.table} x WHERE ${
      x === AI_AGENT_RUNS ? `x.id = ${u(fixedId(NO.runs, 200))}` : `x.device_id = ${u(MERGED_DEVICE)}`}`).join(' UNION ALL '),
    'SET CONSTRAINTS ALL IMMEDIATE',
  ],
});

export const SOFTWARE_INVENTORY_STATE = securityTarget({
  name: 'device_software_inventory_state', no: NO.inventory, perDevice: true, keyedByDevice: true,
  cols: 'device_id, org_id, visible_item_count, visible_digest',
  row: (t, _id, device, k, label) => `(${u(device)}, ${u(t.org[k])}, 1, '${label}')`,
  inPlaceSet: `visible_item_count = 2, confirmed_at = now()`,
  againSet: 'visible_item_count = visible_item_count + 1',
  reportSet: 'visible_digest = excluded.visible_digest, updated_at = now()',
  extra: (_insert, t) => [mergeStep(t)],
});

export const SECURITY_TARGETS: Target[] = [
  SECURITY_POSTURE_SNAPSHOTS, SECURITY_THREATS, BACKUP_JOBS, ELEVATION_REQUESTS, SENSITIVE_DATA_FINDINGS, SECURITY_AGENT_DEVICE_STATUS,
  AUTOMATION_POLICY_COMPLIANCE, DEVICE_PATCH_COMPLIANCE, AI_AGENT_RUNS, SOFTWARE_INVENTORY_STATE,
];
