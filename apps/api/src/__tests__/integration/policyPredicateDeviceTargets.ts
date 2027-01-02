/**
 * The device detail tables as targets of
 * policyPredicateDifferential.integration.test.ts: device_hardware,
 * device_network, device_group_memberships, remote_sessions, security_status,
 * script_executions and device_reliability, with the statements the product
 * runs on them.
 */
import {
  fixedId, ORG_TENANT, rowId, SEEDED, TENANT_OFFSET, u, type Step, type Target, type Tenant, type Tenants,
} from './policyPredicateDifferentialModel';
import { AB, blindSteps, special } from './policyPredicateNetworkTargets';

// Table numbers of the fixed ids.
const NO = {
  devices: 50, hardware: 51, network: 52, memberships: 53, groups: 54, sessions: 55, users: 56, security: 57,
  executions: 58, scripts: 59, reliability: 60,
} as const;

// Four of the tables hold one row per device, so each of their rows has a
// device of its own, with the row's number. Beside the numbers of the roles:
const MOVED = 6;
const UPSERT_MOVED = 7;
const MULTI = { A: 61, B: 62 } as const;
const MERGED = 200;
const BLIND = 70;
const NEW = { A: 71, B: 72 } as const;
const ABC: Tenant[] = ['A', 'B', 'C'];
const deviceNo = (n: number) => fixedId(NO.devices, n);
const DEVICE_ROWS: Array<[number, Tenant]> = [
  ...ABC.flatMap((k) => [1, 2, 3, 4, 5, MOVED, UPSERT_MOVED].map((n): [number, Tenant] => [TENANT_OFFSET[k] + n, k])),
  ...AB.flatMap((k) => [MULTI, NEW].map((x): [number, Tenant] => [x[k as 'A' | 'B'], k])),
  [MERGED, 'A'],
];
const seedDevices = (t: Tenants) =>
  'INSERT INTO public.devices (id, org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version) VALUES '
  + DEVICE_ROWS.map(([n, k]) =>
    `(${u(deviceNo(n))}, ${u(t.org[k])}, ${u(t.site[k])}, 'ppd-agent-${deviceNo(n)}', 'ppd-detail-${n}', 'windows', '11', 'amd64', '2.0.0')`).join(', ');

// The device the devices script moves to the other organization.
export const MOVED_DEVICE = (k: Tenant) => rowId(6, k, 'move');
// The device of organization A that the merge script moves to B.
export const MERGED_DEVICE = deviceNo(MERGED);

export interface DeviceTable {
  name: string;
  no: number;
  // One row per device; `id` identifies the row unless the device does.
  perDevice?: boolean;
  keyedByDevice?: boolean;
  cols: string;
  row(t: Tenants, id: string, device: string, k: Tenant, label: string): string;
  // Policies that call the helper; four when absent.
  policies?: number;
  // For a table with no org_id column, whose rows belong to their device's organization.
  byDevice?: Pick<Target, 'tenantOf' | 'orgOf'>;
  immovable?: boolean;
  // What a move sets beside org_id and device_id.
  moveToo?(to: Tenant): string;
  inPlaceSet: string;
  againSet: string;
  // What an agent's report overwrites when the device already has a row.
  reportSet?: string;
  before?(t: Tenants): string[];
  // Also seed a row on MERGED_DEVICE.
  onMergedDevice?: boolean;
  extra?(insert: (n: number, k: Tenant) => string, t: Tenants): Step[];
}

export function deviceTarget(d: DeviceTable): Target {
  const table = `public.${d.name}`;
  const key = d.keyedByDevice ? 'device_id' : 'id';
  const id = (n: number) => (d.keyedByDevice ? deviceNo(n) : fixedId(d.no, n));
  const device = (t: Tenants, n: number, k: Tenant) => (d.perDevice ? deviceNo(n) : t.device[k]);
  const row = (t: Tenants, n: number, k: Tenant, label: string) => d.row(t, id(n), device(t, n, k), k, label);
  const insertInto = `INSERT INTO ${table} (${d.cols}) VALUES `;
  const moveTo = (t: Tenants, to: Tenant, n: number) =>
    `${d.byDevice ? '' : `org_id = ${u(t.org[to])}, `}device_id = ${u(device(t, TENANT_OFFSET[to] + n, to))}${d.moveToo ? `, ${d.moveToo(to)}` : ''}`;
  const upsert = (t: Tenants, what: string, rowNo: number, k: Tenant, n: number, set = d.reportSet!): Step => ({
    name: `upsert ${what}`, kind: 'upsert',
    sql: `${insertInto}${d.row(t, fixedId(d.no, rowNo), deviceNo(n), k, 'upserted')} ON CONFLICT (device_id) DO UPDATE SET ${set} RETURNING ${d.cols}`,
  });
  return {
    table,
    no: d.no,
    key,
    cols: d.cols,
    policies: d.policies ?? 4,
    id: (tenant, role) => (d.keyedByDevice ? rowId(NO.devices, tenant, role) : rowId(d.no, tenant, role)),
    tenantOf: ORG_TENANT,
    ...d.byDevice,
    immovable: d.immovable,
    seed: (t) => [
      ...(d.before?.(t) ?? []),
      insertInto
      + SEEDED.map(([k, r]) => row(t, Number(rowId(d.no, k, r).slice(-8)), k, `${k} ${r}`)).join(', ')
      + AB.map((k) => `, ${d.row(t, special(d.no, 101, k), MOVED_DEVICE(k), k, `${k} on moved device`)}`).join('')
      + (d.onMergedDevice ? `, ${d.row(t, fixedId(d.no, MERGED), MERGED_DEVICE, 'A', 'A on merged device')}` : ''),
    ],
    insert: (t, rowKey, k) => insertInto + row(t, Number(rowKey.slice(-8)), k, `inserted ${k}`),
    moveSet: (t, to) => moveTo(t, to, MOVED),
    inPlaceSet: d.inPlaceSet,
    extra: (t) => [
      ...(d.reportSet ? [
        upsert(t, 'onto own A row', 50, 'A', TENANT_OFFSET.A + 1),
        upsert(t, 'with A values onto B row', 51, 'A', TENANT_OFFSET.B + 1),
        upsert(t, 'with B values onto B row', 52, 'B', TENANT_OFFSET.B + 1),
        upsert(t, 'moving A row to B', 53, 'A', TENANT_OFFSET.A + 3, moveTo(t, 'B', UPSERT_MOVED)),
        upsert(t, 'new A key', 54, 'A', NEW.A),
        upsert(t, 'new B key', 55, 'B', NEW.B),
      ] : []),
      ...(d.extra?.((n, k) => insertInto + row(t, n, k, 'added'), t) ?? []),
      {
        name: 'multi-row insert into A and B', kind: 'insert',
        sql: `${insertInto}${row(t, MULTI.A, 'A', 'multi A')}, ${row(t, MULTI.B, 'B', 'multi B')} RETURNING ${d.cols}`,
      },
      {
        name: 'multi-row update of every visible row', kind: 'update',
        sql: `WITH u AS (UPDATE ${table} SET ${d.againSet} RETURNING ${d.cols}) SELECT * FROM u ORDER BY ${key}`,
      },
      ...blindSteps(t, table, (rowKey, k) => insertInto + row(t, Number(rowKey.slice(-8)), k, 'blind'), id(BLIND),
        d.inPlaceSet, d.byDevice ? `device_id = ${u(t.device.B)}` : `org_id = ${u(t.org.B)}`),
    ],
  };
}

const groupOf = (k: Tenant) => fixedId(NO.groups, TENANT_OFFSET[k] + 1);
const userOf = (k: Tenant) => fixedId(NO.users, TENANT_OFFSET[k] + 1);
const scriptOf = (k: Tenant) => fixedId(NO.scripts, TENANT_OFFSET[k] + 1);

export const DEVICE_HARDWARE = deviceTarget({
  name: 'device_hardware', no: NO.hardware, perDevice: true, keyedByDevice: true,
  cols: 'device_id, org_id, cpu_model',
  row: (t, _id, device, k, label) => `(${u(device)}, ${u(t.org[k])}, '${label}')`,
  inPlaceSet: `cpu_model = 'updated', ram_total_mb = 16384, updated_at = now()`,
  againSet: `cpu_model = cpu_model || ' again'`,
  reportSet: 'cpu_model = excluded.cpu_model, updated_at = now()',
  // First of these targets: its seed also creates the devices of all seven.
  before: (t) => [seedDevices(t)],
});

export const DEVICE_NETWORK = deviceTarget({
  name: 'device_network', no: NO.network,
  cols: 'id, org_id, device_id, interface_name, ip_address',
  row: (t, id, device, k, label) => `(${u(id)}, ${u(t.org[k])}, ${u(device)}, '${label}', '192.0.2.1')`,
  inPlaceSet: `ip_address = '192.0.2.2', updated_at = now()`,
  againSet: `interface_name = interface_name || ' again'`,
});

export const DEVICE_GROUP_MEMBERSHIPS = deviceTarget({
  name: 'device_group_memberships', no: NO.memberships, perDevice: true, keyedByDevice: true,
  cols: 'device_id, org_id, group_id, added_by, is_pinned',
  row: (t, _id, device, k) => `(${u(device)}, ${u(t.org[k])}, ${u(groupOf(k))}, 'manual', false)`,
  moveToo: (to) => `group_id = ${u(groupOf(to))}`,
  inPlaceSet: 'is_pinned = true',
  againSet: 'is_pinned = NOT is_pinned',
  before: (t) => [
    `INSERT INTO public.device_groups (id, org_id, name) VALUES ${ABC.map((k) => `(${u(groupOf(k))}, ${u(t.org[k])}, 'ppd ${k}')`).join(', ')}`,
  ],
  extra: (insert) => AB.map((k): Step => {
    const add = `${insert(NEW[k as 'A' | 'B'], k)} ON CONFLICT DO NOTHING RETURNING device_id`;
    return { name: `add the ${k} device to its group twice`, kind: 'insert', sql: [add, add] };
  }),
});

export const REMOTE_SESSIONS = deviceTarget({
  name: 'remote_sessions', no: NO.sessions,
  cols: 'id, org_id, device_id, user_id, type, status, error_message',
  row: (t, id, device, k, label) => `(${u(id)}, ${u(t.org[k])}, ${u(device)}, ${u(userOf(k))}, 'terminal', 'active', '${label}')`,
  inPlaceSet: `status = 'disconnected', ended_at = now(), end_reason = 'ended_by_user'`,
  againSet: `error_message = error_message || ' again'`,
  before: (t) => [
    `INSERT INTO public.users (id, partner_id, email, name) VALUES `
    + ABC.map((k) => `(${u(userOf(k))}, ${u(k === 'A' ? t.partner1 : t.partner2)}, 'ppd-${k.toLowerCase()}@example.test', 'ppd ${k}')`).join(', '),
  ],
});

export const SECURITY_STATUS = deviceTarget({
  name: 'security_status', no: NO.security, perDevice: true,
  cols: 'id, org_id, device_id, provider, provider_version',
  row: (t, id, device, k, label) => `(${u(id)}, ${u(t.org[k])}, ${u(device)}, 'windows_defender', '${label}')`,
  inPlaceSet: `provider_version = 'updated', threat_count = 1, updated_at = now()`,
  againSet: `provider_version = provider_version || ' again'`,
  reportSet: 'provider_version = excluded.provider_version, updated_at = now()',
});

export const SCRIPT_EXECUTIONS = deviceTarget({
  name: 'script_executions', no: NO.executions,
  cols: 'id, org_id, device_id, script_id, status, stdout',
  row: (t, id, device, k, label) => `(${u(id)}, ${u(t.org[k])}, ${u(device)}, ${u(scriptOf(k))}, 'running', '${label}')`,
  moveToo: (to) => `script_id = ${u(scriptOf(to))}`,
  inPlaceSet: `status = 'completed', exit_code = 0, stdout = 'updated', completed_at = now()`,
  againSet: `stdout = stdout || ' again'`,
  before: (t) => [
    `INSERT INTO public.scripts (id, org_id, name, os_types, language, content) VALUES `
    + ABC.map((k) => `(${u(scriptOf(k))}, ${u(t.org[k])}, 'ppd ${k}', ARRAY['windows'], 'powershell', 'exit 0')`).join(', '),
  ],
});

export const DEVICE_RELIABILITY = deviceTarget({
  name: 'device_reliability', no: NO.reliability, perDevice: true, keyedByDevice: true,
  cols: 'device_id, org_id, reliability_score, uptime_score, crash_score, hang_score, service_failure_score, '
    + 'hardware_error_score, uptime_7d, uptime_30d, uptime_90d, trend_direction, top_issues',
  row: (t, _id, device, k, label) =>
    `(${u(device)}, ${u(t.org[k])}, 90, 90, 90, 90, 90, 90, 99, 99, 99, 'stable', '["${label}"]')`,
  inPlaceSet: `reliability_score = 50, trend_direction = 'degrading', computed_at = now()`,
  againSet: 'reliability_score = reliability_score - 1',
  reportSet: 'reliability_score = excluded.reliability_score, top_issues = excluded.top_issues, computed_at = now()',
});

export const DEVICE_TARGETS: Target[] = [
  DEVICE_HARDWARE, DEVICE_NETWORK, DEVICE_GROUP_MEMBERSHIPS, REMOTE_SESSIONS, SECURITY_STATUS, SCRIPT_EXECUTIONS, DEVICE_RELIABILITY,
];

/** The row the target has on the device of `k` that the devices script moves. */
export const onMovedDevice = (target: Target, k: Tenant) =>
  (target.key === 'device_id' ? MOVED_DEVICE(k) : special(target.no, 101, k));
