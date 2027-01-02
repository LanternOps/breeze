/**
 * The network asset tables as targets of
 * policyPredicateDifferential.integration.test.ts: sites, discovery_profiles,
 * discovery_jobs, discovered_assets, snmp_devices and network_monitors, with
 * the statements the product runs on them and a control per policy clause.
 */
import {
  fixedId, ORG_TENANT, rowId, SEEDED, TENANT_OFFSET, u, type Step, type Target, type Tenant, type Tenants,
} from './policyPredicateDifferentialModel';

export const AB: Tenant[] = ['A', 'B'];

// Table numbers of the fixed ids.
const NO = {
  sites: 20, profiles: 21, jobs: 22, assets: 23, snmp: 24, monitors: 25,
  thresholds: 26, rules: 27, nodes: 28, bindings: 29, networks: 30, policies: 31, assignments: 32,
  results: 33, monitoring: 34, monitorBindings: 35,
} as const;

// Rows with a part in one step only, one per tenant.
export const special = (table: number, base: number, k: Tenant) => fixedId(table, base + TENANT_OFFSET[k]);
const SCANNED_ASSET = (k: Tenant) => special(NO.assets, 101, k);
export const MOVED_ASSET = (k: Tenant) => special(NO.assets, 102, k);
export const DROPPED_ASSET = (k: Tenant) => special(NO.assets, 103, k);
export const MOVED_ASSET_MONITOR = (k: Tenant) => special(NO.monitors, 102, k);
export const DROPPED_ASSET_MONITOR = (k: Tenant) => special(NO.monitors, 103, k);
const CHECKED_MONITOR = (k: Tenant) => special(NO.monitors, 104, k);
const TO_PARTNER_MONITOR = fixedId(NO.monitors, 105);
const POLLED_SNMP = (k: Tenant) => special(NO.snmp, 101, k);
const NETWORK = (k: Tenant) => special(NO.networks, 101, k);
const CONFIG_POLICY = (k: Tenant) => special(NO.policies, 101, k);

// One row of each of the six tables in organization A, moved to B by the
// organization merge step.
export const MERGED = {
  'public.sites': fixedId(NO.sites, 200),
  'public.discovery_profiles': fixedId(NO.profiles, 200),
  'public.discovery_jobs': fixedId(NO.jobs, 200),
  'public.discovered_assets': fixedId(NO.assets, 200),
  'public.snmp_devices': fixedId(NO.snmp, 200),
  'public.network_monitors': fixedId(NO.monitors, 200),
} as const;

const siteOf = (k: Tenant) => rowId(NO.sites, k, 'keep');
const profileOf = (k: Tenant) => rowId(NO.profiles, k, 'keep');

// Statements that read no column: only the command's own policy applies to
// them (a WHERE or RETURNING clause adds the select policy).
export function blindSteps(t: Tenants, table: string, insert: (id: string, k: Tenant) => string, blindId: string, set: string, move: string): Step[] {
  return [
    ...AB.map((k): Step => ({ name: `insert ${k} reading no column`, kind: 'insert', policyOnly: true, sql: insert(blindId, k) })),
    { name: 'multi-row update reading no column', kind: 'update', policyOnly: true, sql: `UPDATE ${table} SET ${set}` },
    { name: 'multi-row move to B reading no column', kind: 'update', policyOnly: true, sql: `UPDATE ${table} SET ${move}` },
    { name: 'multi-row delete reading no column', kind: 'delete', policyOnly: true, sql: `DELETE FROM ${table}` },
  ];
}

export const multiUpdate = (table: string, col: string, cols: string): Step => ({
  name: 'multi-row update of every visible row', kind: 'update', partnerWide: table === 'public.network_monitors',
  sql: `WITH u AS (UPDATE ${table} SET ${col} = ${col} || ' again' RETURNING ${cols}) SELECT * FROM u ORDER BY id`,
});

// ---------------------------------------------------------------------------
// sites
// ---------------------------------------------------------------------------

const SITE_COLS = 'id, org_id, name';
const siteRow = (t: Tenants, id: string, k: Tenant, name: string) => `(${u(id)}, ${u(t.org[k])}, '${name}')`;
const siteInsert = (t: Tenants, id: string, k: Tenant) =>
  `INSERT INTO public.sites (${SITE_COLS}) VALUES ${siteRow(t, id, k, `inserted ${k}`)}`;
export const SITES: Target = {
  table: 'public.sites',
  no: NO.sites,
  cols: SITE_COLS,
  policies: 4,
  id: (tenant, role) => rowId(NO.sites, tenant, role),
  tenantOf: ORG_TENANT,
  seed: (t) => [
    `INSERT INTO public.sites (${SITE_COLS}) VALUES `
    + SEEDED.map(([k, r]) => siteRow(t, rowId(NO.sites, k, r), k, `${k} ${r}`)).join(', ')
    + `, ${siteRow(t, MERGED['public.sites'], 'A', 'A merged')}`,
    'INSERT INTO public.learned_networks (id, org_id) VALUES '
    + AB.map((k) => `(${u(NETWORK(k))}, ${u(t.org[k])})`).join(', '),
    'INSERT INTO public.configuration_policies (id, org_id, name) VALUES '
    + AB.map((k) => `(${u(CONFIG_POLICY(k))}, ${u(t.org[k])}, 'ppd ${k}')`).join(', '),
  ],
  insert: siteInsert,
  moveSet: (t, to) => `org_id = ${u(t.org[to])}`,
  inPlaceSet: `name = 'updated'`,
  extra: (t) => [
    {
      name: 'multi-row insert into A and B', kind: 'insert',
      sql: `INSERT INTO public.sites (${SITE_COLS}) VALUES ${siteRow(t, fixedId(NO.sites, 61), 'A', 'multi A')}, `
        + `${siteRow(t, fixedId(NO.sites, 62), 'B', 'multi B')} RETURNING ${SITE_COLS}`,
    },
    multiUpdate('public.sites', 'name', SITE_COLS),
    {
      name: 'read devices with their site', kind: 'read',
      sql: 'SELECT d.id, s.id AS site_id, s.name FROM public.devices d LEFT JOIN public.sites s ON s.id = d.site_id ORDER BY d.id',
    },
    // The site triggers that elect system scope and read sites.
    ...AB.flatMap((k): Step[] => [
      { name: `require networks on the ${k} site`, kind: 'update', sql: `UPDATE public.sites SET discovery_network_required = true WHERE id = ${u(siteOf(k))} RETURNING id` },
      { name: `assign a network to the ${k} site`, kind: 'update', sql: `UPDATE public.learned_networks SET site_id = ${u(siteOf(k))} WHERE id = ${u(NETWORK(k))} RETURNING id, site_id` },
      {
        name: `multi-row release of the ${k} network and site`, kind: 'update',
        sql: [
          `UPDATE public.learned_networks SET site_id = NULL WHERE id = ${u(NETWORK(k))} RETURNING id, site_id`,
          `UPDATE public.sites SET discovery_network_required = false WHERE id = ${u(siteOf(k))} RETURNING id`,
        ],
      },
      {
        name: `assign the ${k} configuration policy to the ${k} site`, kind: 'insert',
        sql: 'INSERT INTO public.config_policy_assignments (id, config_policy_id, level, target_id) VALUES '
          + `(${u(special(NO.assignments, 101, k))}, ${u(CONFIG_POLICY(k))}, 'site', ${u(siteOf(k))}) RETURNING id`,
      },
    ]),
    ...blindSteps(t, 'public.sites', (id, k) => siteInsert(t, id, k), fixedId(NO.sites, 70), `name = 'blind'`, `org_id = ${u(t.org.B)}`),
  ],
};

// ---------------------------------------------------------------------------
// discovery_profiles, discovery_jobs
// ---------------------------------------------------------------------------

const PROFILE_COLS = 'id, org_id, site_id, name, subnets';
const profileRow = (t: Tenants, id: string, k: Tenant, name: string, site = t.site[k]) =>
  `(${u(id)}, ${u(t.org[k])}, ${u(site)}, '${name}', ARRAY['192.0.2.0/24'])`;
const profileInsert = (t: Tenants, id: string, k: Tenant) =>
  `INSERT INTO public.discovery_profiles (${PROFILE_COLS}) VALUES ${profileRow(t, id, k, `inserted ${k}`)}`;
export const DISCOVERY_PROFILES: Target = {
  table: 'public.discovery_profiles',
  no: NO.profiles,
  cols: PROFILE_COLS,
  policies: 4,
  id: (tenant, role) => rowId(NO.profiles, tenant, role),
  tenantOf: ORG_TENANT,
  seed: (t) => [
    `INSERT INTO public.discovery_profiles (${PROFILE_COLS}) VALUES `
    + SEEDED.map(([k, r]) => profileRow(t, rowId(NO.profiles, k, r), k, `${k} ${r}`)).join(', ')
    // A job of org C needs a profile of org C.
    + `, ${profileRow(t, profileOf('C'), 'C', 'C keep')}`
    + `, ${profileRow(t, MERGED['public.discovery_profiles'], 'A', 'A merged', MERGED['public.sites'])}`,
  ],
  insert: profileInsert,
  moveSet: (t, to) => `org_id = ${u(t.org[to])}, site_id = ${u(t.site[to])}`,
  inPlaceSet: `name = 'updated', enabled = false`,
  extra: (t) => [
    {
      name: 'multi-row insert into A and B', kind: 'insert',
      sql: `INSERT INTO public.discovery_profiles (${PROFILE_COLS}) VALUES ${profileRow(t, fixedId(NO.profiles, 61), 'A', 'multi A')}, `
        + `${profileRow(t, fixedId(NO.profiles, 62), 'B', 'multi B')} RETURNING ${PROFILE_COLS}`,
    },
    multiUpdate('public.discovery_profiles', 'name', PROFILE_COLS),
    ...blindSteps(t, 'public.discovery_profiles', (id, k) => profileInsert(t, id, k), fixedId(NO.profiles, 70),
      `name = 'blind'`, `org_id = ${u(t.org.B)}, site_id = ${u(t.site.B)}`),
  ],
};

const JOB_COLS = 'id, org_id, site_id, profile_id, agent_id, status, hosts_discovered';
const jobRow = (t: Tenants, id: string, k: Tenant, tag: string, site = t.site[k], profile = profileOf(k)) =>
  `(${u(id)}, ${u(t.org[k])}, ${u(site)}, ${u(profile)}, '${tag}', 'running', 0)`;
const jobInsert = (t: Tenants, id: string, k: Tenant) =>
  `INSERT INTO public.discovery_jobs (${JOB_COLS}) VALUES ${jobRow(t, id, k, `inserted ${k}`)}`;
export const DISCOVERY_JOBS: Target = {
  table: 'public.discovery_jobs',
  no: NO.jobs,
  cols: JOB_COLS,
  policies: 4,
  id: (tenant, role) => rowId(NO.jobs, tenant, role),
  tenantOf: ORG_TENANT,
  seed: (t) => [
    `INSERT INTO public.discovery_jobs (${JOB_COLS}) VALUES `
    + SEEDED.map(([k, r]) => jobRow(t, rowId(NO.jobs, k, r), k, `${k} ${r}`)).join(', ')
    + `, ${jobRow(t, MERGED['public.discovery_jobs'], 'A', 'A merged', MERGED['public.sites'], MERGED['public.discovery_profiles'])}`,
  ],
  insert: jobInsert,
  moveSet: (t, to) => `org_id = ${u(t.org[to])}, site_id = ${u(t.site[to])}, profile_id = ${u(profileOf(to))}`,
  inPlaceSet: `agent_id = 'updated'`,
  extra: (t) => [
    ...AB.map((k): Step => ({
      name: `complete the ${k} scan`, kind: 'update',
      sql: `UPDATE public.discovery_jobs SET status = 'completed', completed_at = now(), hosts_scanned = 4, hosts_discovered = 2, new_assets = 1 `
        + `WHERE id = ${u(rowId(NO.jobs, k, 'keep'))} AND status = 'running' RETURNING ${JOB_COLS}`,
    })),
    {
      name: 'multi-row insert into A and B', kind: 'insert',
      sql: `INSERT INTO public.discovery_jobs (${JOB_COLS}) VALUES ${jobRow(t, fixedId(NO.jobs, 61), 'A', 'multi A')}, `
        + `${jobRow(t, fixedId(NO.jobs, 62), 'B', 'multi B')} RETURNING ${JOB_COLS}`,
    },
    multiUpdate('public.discovery_jobs', 'agent_id', JOB_COLS),
    ...blindSteps(t, 'public.discovery_jobs', (id, k) => jobInsert(t, id, k), fixedId(NO.jobs, 70),
      `agent_id = 'blind'`, `org_id = ${u(t.org.B)}, site_id = ${u(t.site.B)}`),
  ],
};

// ---------------------------------------------------------------------------
// discovered_assets. Its triggers write topology_site_state,
// topology_change_outbox, topology_node_bindings, audit_logs,
// network_monitors and partner_export_site_material_state.
// ---------------------------------------------------------------------------

const ASSET_COLS = 'id, org_id, site_id, ip_address, hostname, label, asset_type, approval_status, is_online';
// One address per id, so that no two assets share one in any organization.
const ipOf = (id: string) => { const n = Number(id.slice(-8)); return `10.9.${Math.floor(n / 250)}.${(n % 250) + 1}`; };
const assetRow = (t: Tenants, id: string, k: Tenant, label: string, site = t.site[k], ip = ipOf(id)) =>
  `(${u(id)}, ${u(t.org[k])}, ${u(site)}, '${ip}', 'host', '${label}', 'switch', 'approved', false)`;
const assetInsert = (t: Tenants, id: string, k: Tenant) =>
  `INSERT INTO public.discovered_assets (${ASSET_COLS}) VALUES ${assetRow(t, id, k, `inserted ${k}`)}`;
// The scan and controller sync upsert, on the partial (org_id, ip_address) key.
const assetUpsert = (t: Tenants, n: number, k: Tenant, ip: string, set = 'hostname = excluded.hostname, is_online = true, last_seen_at = now()') =>
  `INSERT INTO public.discovered_assets (${ASSET_COLS}) VALUES ${assetRow(t, fixedId(NO.assets, n), k, 'upserted', t.site[k], ip)} `
  + `ON CONFLICT (org_id, ip_address) WHERE ip_address IS NOT NULL DO UPDATE SET ${set} RETURNING ${ASSET_COLS}`;
const keepIp = (k: Tenant) => ipOf(rowId(NO.assets, k, 'keep'));
const nodeId = (asset: string) => fixedId(NO.nodes, Number(asset.slice(-8)));
/** The topology monitoring policy whose monitor checks this asset. */
export const MONITORING_POLICY = (asset: string) => fixedId(NO.monitoring, Number(asset.slice(-8)));
const monitorOf = (k: Tenant, asset: string) => (asset === MOVED_ASSET(k) ? MOVED_ASSET_MONITOR(k) : DROPPED_ASSET_MONITOR(k));
const boundAssets = AB.flatMap((k) => [[k, MOVED_ASSET(k)], [k, DROPPED_ASSET(k)]] as const);
export const DISCOVERED_ASSETS: Target = {
  table: 'public.discovered_assets',
  no: NO.assets,
  cols: ASSET_COLS,
  policies: 4,
  id: (tenant, role) => rowId(NO.assets, tenant, role),
  tenantOf: ORG_TENANT,
  seed: (t) => [
    `INSERT INTO public.discovered_assets (${ASSET_COLS}) VALUES `
    + SEEDED.map(([k, r]) => assetRow(t, rowId(NO.assets, k, r), k, `${k} ${r}`)).join(', ')
    + AB.map((k) => `, ${assetRow(t, SCANNED_ASSET(k), k, `${k} scanned`)}, ${assetRow(t, MOVED_ASSET(k), k, `${k} moved`)}`
      + `, ${assetRow(t, DROPPED_ASSET(k), k, `${k} dropped`)}`).join('')
    + `, ${assetRow(t, MERGED['public.discovered_assets'], 'A', 'A merged', MERGED['public.sites'])}`,
    // A topology node bound to each asset that is moved or deleted.
    'INSERT INTO public.topology_nodes (id, org_id, site_id, identity_key, identity_material, kind) VALUES '
    + boundAssets.map(([k, a]) => `(${u(nodeId(a))}, ${u(t.org[k])}, ${u(t.site[k])}, 'ppd-${a}', `
      + `jsonb_build_object('version', 1, 'kind', 'endpoint', 'sourceKey', 'ppd-${a}'), 'endpoint')`).join(', '),
    'INSERT INTO public.topology_node_bindings (id, org_id, site_id, node_id, discovered_asset_id) VALUES '
    + boundAssets.map(([k, a]) => `(${u(fixedId(NO.bindings, Number(a.slice(-8))))}, ${u(t.org[k])}, ${u(t.site[k])}, ${u(nodeId(a))}, ${u(a)})`).join(', '),
  ],
  insert: assetInsert,
  moveSet: (t, to) => `org_id = ${u(t.org[to])}, site_id = ${u(t.site[to])}`,
  inPlaceSet: `label = 'updated'`,
  extra: (t) => [
    { name: 'upsert onto own A row', kind: 'upsert', sql: assetUpsert(t, 50, 'A', keepIp('A')) },
    { name: 'upsert with B values onto B row', kind: 'upsert', sql: assetUpsert(t, 52, 'B', keepIp('B')) },
    { name: 'upsert moving A row to B', kind: 'upsert', sql: assetUpsert(t, 53, 'A', ipOf(rowId(NO.assets, 'A', 'update')), `org_id = ${u(t.org.B)}, site_id = ${u(t.site.B)}`) },
    { name: 'upsert new A key', kind: 'upsert', sql: assetUpsert(t, 54, 'A', '10.8.0.1') },
    { name: 'upsert new B key', kind: 'upsert', sql: assetUpsert(t, 55, 'B', '10.8.0.2') },
    // A scan that finds an asset again updates the row by its id.
    ...AB.map((k): Step => ({
      name: `scan finds the ${k} asset again`, kind: 'update',
      sql: `UPDATE public.discovered_assets SET hostname = 'found again', is_online = true, last_seen_at = now(), response_time_ms = 1.5, `
        + `last_job_id = ${u(rowId(NO.jobs, k, 'keep'))}, updated_at = now() WHERE id = ${u(SCANNED_ASSET(k))} RETURNING ${ASSET_COLS}`,
    })),
    // The asset's triggers detach its monitor and topology node; the product
    // then attaches the monitor again at the new site.
    ...AB.map((k): Step => ({
      name: `multi-row site move of the ${k} asset and its monitor`, kind: 'update',
      sql: [
        `UPDATE public.discovered_assets SET site_id = ${u(siteOf(k))}, updated_at = now() WHERE id = ${u(MOVED_ASSET(k))} AND org_id = ${u(t.org[k])} RETURNING ${ASSET_COLS}`,
        `UPDATE public.network_monitors SET asset_id = ${u(MOVED_ASSET(k))}, site_id = ${u(siteOf(k))}, is_active = true, updated_at = now() `
        + `WHERE id = ${u(MOVED_ASSET_MONITOR(k))} AND org_id = ${u(t.org[k])} RETURNING id, asset_id, site_id, is_active`,
      ],
    })),
    ...AB.map((k): Step => ({
      name: `delete the ${k} asset a monitor checks`, kind: 'delete',
      sql: `DELETE FROM public.discovered_assets WHERE id = ${u(DROPPED_ASSET(k))} RETURNING id`,
    })),
    {
      name: 'multi-row insert into A and B', kind: 'insert',
      sql: `INSERT INTO public.discovered_assets (${ASSET_COLS}) VALUES ${assetRow(t, fixedId(NO.assets, 61), 'A', 'multi A')}, `
        + `${assetRow(t, fixedId(NO.assets, 62), 'B', 'multi B')} RETURNING ${ASSET_COLS}`,
    },
    multiUpdate('public.discovered_assets', 'label', ASSET_COLS),
    ...blindSteps(t, 'public.discovered_assets', (id, k) => assetInsert(t, id, k), fixedId(NO.assets, 70),
      `label = 'blind'`, `org_id = ${u(t.org.B)}, site_id = ${u(t.site.B)}`),
  ],
};

// ---------------------------------------------------------------------------
// snmp_devices, and snmp_alert_thresholds, whose policies read it
// ---------------------------------------------------------------------------

const SNMP_COLS = 'id, org_id, name, ip_address, snmp_version, pending_poll_id, consecutive_failures, last_status, last_error';
const snmpRow = (t: Tenants, id: string, k: Tenant, name: string) =>
  `(${u(id)}, ${u(t.org[k])}, '${name}', '192.0.2.1', 'v2c', 'poll', 3, 'warning', 'timeout')`;
const snmpInsert = (t: Tenants, id: string, k: Tenant) =>
  `INSERT INTO public.snmp_devices (${SNMP_COLS}) VALUES ${snmpRow(t, id, k, `inserted ${k}`)}`;
const threshold = (k: Tenant, n: number) => fixedId(NO.thresholds, TENANT_OFFSET[k] + n);
const thresholdRow = (id: string, device: string) => `(${u(id)}, ${u(device)}, '1.3.6.1', 'high', 'seeded')`;
const THRESHOLD_COLS = 'id, device_id, oid, severity, message';
export const SNMP_DEVICES: Target = {
  table: 'public.snmp_devices',
  no: NO.snmp,
  cols: SNMP_COLS,
  policies: 4,
  id: (tenant, role) => rowId(NO.snmp, tenant, role),
  tenantOf: ORG_TENANT,
  seed: (t) => [
    `INSERT INTO public.snmp_devices (${SNMP_COLS}) VALUES `
    + SEEDED.map(([k, r]) => snmpRow(t, rowId(NO.snmp, k, r), k, `${k} ${r}`)).join(', ')
    + AB.map((k) => `, ${snmpRow(t, POLLED_SNMP(k), k, `${k} polled`)}`).join('')
    + `, ${snmpRow(t, MERGED['public.snmp_devices'], 'A', 'A merged')}`,
    `UPDATE public.snmp_devices SET asset_id = ${u(MERGED['public.discovered_assets'])} WHERE id = ${u(MERGED['public.snmp_devices'])}`,
    `INSERT INTO public.snmp_alert_thresholds (${THRESHOLD_COLS}) VALUES `
    + AB.flatMap((k) => [1, 2].map((n) => thresholdRow(threshold(k, n), POLLED_SNMP(k)))).join(', '),
  ],
  insert: snmpInsert,
  moveSet: (t, to) => `org_id = ${u(t.org[to])}`,
  inPlaceSet: `name = 'updated'`,
  extra: (t) => [
    // A poll: a stale result matches nothing, the pending one is consumed,
    // then the outcome is stamped; the next poll is sent and fails.
    ...AB.flatMap((k): Step[] => [
      {
        name: `multi-row poll result on the ${k} device`, kind: 'update',
        sql: [
          `UPDATE public.snmp_devices SET pending_poll_id = NULL WHERE id = ${u(POLLED_SNMP(k))} AND pending_poll_id = 'stale' RETURNING id`,
          `UPDATE public.snmp_devices SET pending_poll_id = NULL, last_error = NULL, last_error_at = NULL WHERE id = ${u(POLLED_SNMP(k))} AND org_id = ${u(t.org[k])} AND pending_poll_id = 'poll' RETURNING org_id`,
          `UPDATE public.snmp_devices SET last_polled = now(), last_poll_attempted_at = now(), last_status = 'online', consecutive_failures = 0 WHERE id = ${u(POLLED_SNMP(k))} RETURNING ${SNMP_COLS}`,
        ],
      },
      {
        name: `send the ${k} device its next poll`, kind: 'update',
        sql: `UPDATE public.snmp_devices SET pending_poll_id = 'next', consecutive_failures = consecutive_failures + 1, poll_seq = poll_seq + 1, `
          + `last_status = CASE WHEN consecutive_failures + 1 >= 3 THEN 'offline' ELSE last_status END WHERE id = ${u(POLLED_SNMP(k))} RETURNING ${SNMP_COLS}`,
      },
      {
        name: `failed poll on the ${k} device`, kind: 'update',
        sql: `UPDATE public.snmp_devices SET last_error = 'timeout', last_error_at = now(), last_status = 'warning', pending_poll_id = NULL `
          + `WHERE id = ${u(POLLED_SNMP(k))} AND pending_poll_id = 'next' RETURNING ${SNMP_COLS}`,
      },
    ]),
    { name: 'read alert thresholds', kind: 'read', sql: `SELECT ${THRESHOLD_COLS} FROM public.snmp_alert_thresholds ORDER BY id` },
    ...AB.flatMap((k): Step[] => [
      { name: `insert a threshold on the ${k} device`, kind: 'insert', sql: `INSERT INTO public.snmp_alert_thresholds (${THRESHOLD_COLS}) VALUES ${thresholdRow(threshold(k, 3), POLLED_SNMP(k))} RETURNING id` },
      { name: `update a threshold on the ${k} device`, kind: 'update', sql: `UPDATE public.snmp_alert_thresholds SET message = 'updated' WHERE id = ${u(threshold(k, 1))} RETURNING id` },
      { name: `delete a threshold on the ${k} device`, kind: 'delete', sql: `DELETE FROM public.snmp_alert_thresholds WHERE id = ${u(threshold(k, 2))} RETURNING id` },
    ]),
    {
      name: 'multi-row insert into A and B', kind: 'insert',
      sql: `INSERT INTO public.snmp_devices (${SNMP_COLS}) VALUES ${snmpRow(t, fixedId(NO.snmp, 61), 'A', 'multi A')}, `
        + `${snmpRow(t, fixedId(NO.snmp, 62), 'B', 'multi B')} RETURNING ${SNMP_COLS}`,
    },
    multiUpdate('public.snmp_devices', 'name', SNMP_COLS),
    ...blindSteps(t, 'public.snmp_devices', (id, k) => snmpInsert(t, id, k), fixedId(NO.snmp, 70), `name = 'blind'`, `org_id = ${u(t.org.B)}`),
  ],
};

// ---------------------------------------------------------------------------
// network_monitors, and network_monitor_alert_rules, whose policies read it.
// A row belongs to an organization or, partner-wide, to a partner.
// ---------------------------------------------------------------------------

const SEEDED_TIME = `'2020-01-01'::timestamp`;
export type Partner = 1 | 2;
const partnerId = (t: Tenants, p: Partner) => (p === 1 ? t.partner1 : t.partner2);
const PARTNERS: Partner[] = [1, 2];
// Seeded partner-wide rows: n = 1..4 per partner.
const wideId = (p: Partner, n: number) => fixedId(NO.monitors, 300 + p * 10 + n);
const MONITOR_COLS = 'id, org_id, partner_id, name, monitor_type, target, last_status, consecutive_failures';
const monitorValues = (id: string, owner: { org: string } | { partner: string }, name: string) =>
  `(${u(id)}, ${'org' in owner ? u(owner.org) : 'NULL'}, ${'partner' in owner ? u(owner.partner) : 'NULL'}, '${name}', 'http_check', 'https://ppd.example', 'online', 2)`;
const MONITOR_INSERT = `INSERT INTO public.network_monitors (${MONITOR_COLS}) VALUES `;
const orgMonitor = (t: Tenants, id: string, k: Tenant, name: string) => monitorValues(id, { org: t.org[k] }, name);
const wideMonitor = (t: Tenants, id: string, p: Partner, name: string) => monitorValues(id, { partner: partnerId(t, p) }, name);
const rule = (k: Tenant, n: number) => fixedId(NO.rules, TENANT_OFFSET[k] + n);
const RULE_COLS = 'id, monitor_id, condition, severity, message';
const ruleRow = (id: string, monitor: string) => `(${u(id)}, ${u(monitor)}, 'offline', 'high', 'seeded')`;
const checkResult = (id: string) =>
  `UPDATE public.network_monitors SET last_checked = now(), last_status = 'offline', last_response_ms = NULL, last_error = 'refused', `
  + `consecutive_failures = consecutive_failures + 1, updated_at = now() WHERE id = ${u(id)} RETURNING ${MONITOR_COLS}`;
const toOrg = (t: Tenants, k: Tenant) => `org_id = ${u(t.org[k])}, partner_id = NULL`;
const toPartner = (t: Tenants, p: Partner) => `org_id = NULL, partner_id = ${u(partnerId(t, p))}`;

export const NETWORK_MONITORS: Target = {
  table: 'public.network_monitors',
  no: NO.monitors,
  cols: MONITOR_COLS,
  readWhere: 'org_id IS NOT NULL',
  policies: 1,
  id: (tenant, role) => rowId(NO.monitors, tenant, role),
  tenantOf: ORG_TENANT,
  seed: (t) => [
    MONITOR_INSERT
    + SEEDED.map(([k, r]) => orgMonitor(t, rowId(NO.monitors, k, r), k, `${k} ${r}`)).join(', ')
    + AB.map((k) => `, ${orgMonitor(t, CHECKED_MONITOR(k), k, `${k} checked`)}`
      + `, ${orgMonitor(t, MOVED_ASSET_MONITOR(k), k, `${k} moved asset`)}, ${orgMonitor(t, DROPPED_ASSET_MONITOR(k), k, `${k} dropped asset`)}`).join('')
    + `, ${orgMonitor(t, TO_PARTNER_MONITOR, 'A', 'A to partner')}`
    + `, ${orgMonitor(t, MERGED['public.network_monitors'], 'A', 'A merged')}`
    + PARTNERS.map((p) => [1, 2, 3, 4].map((n) => `, ${wideMonitor(t, wideId(p, n), p, `partner ${p} row ${n}`)}`).join('')).join(''),
    ...([...AB.flatMap((k) => [[MOVED_ASSET_MONITOR(k), MOVED_ASSET(k)], [DROPPED_ASSET_MONITOR(k), DROPPED_ASSET(k)]]),
      [MERGED['public.network_monitors'], MERGED['public.discovered_assets']]] as Array<[string, string]>)
      .map(([monitor, asset]) => `UPDATE public.network_monitors m SET asset_id = a.id, site_id = a.site_id FROM public.discovered_assets a WHERE m.id = ${u(monitor)} AND a.id = ${u(asset)}`),
    // An armed topology monitoring policy bound to the monitor of each asset
    // that is moved or deleted.
    'INSERT INTO public.topology_monitoring_policies (id, org_id, site_id, key, definition, enabled, requester_id, authority_digest, '
    + 'authority_actor, authority_permission_version, armed_at, routing_contexts) VALUES '
    + boundAssets.map(([k, a]) => `(${u(MONITORING_POLICY(a))}, ${u(t.org[k])}, ${u(t.site[k])}, 'ppd-${a}', '{}', true, `
      + `${u(MONITORING_POLICY(a))}, 'digest', '{}', 'version', now(), '["default"]')`).join(', '),
    'INSERT INTO public.topology_monitor_bindings (id, org_id, site_id, node_id, monitor_id, policy_id, context_key, family, metric_role) VALUES '
    + boundAssets.map(([k, a]) => `(${u(fixedId(NO.monitorBindings, Number(a.slice(-8))))}, ${u(t.org[k])}, ${u(t.site[k])}, ${u(nodeId(a))}, `
      + `${u(monitorOf(k, a))}, ${u(MONITORING_POLICY(a))}, 'default', 'ipv4', 'availability')`).join(', '),
    // A fixed export time on every site, so that the witness shows which
    // sites the triggers stamped. The table's guard refuses it otherwise.
    'SET LOCAL session_replication_role = replica',
    `UPDATE public.partner_export_site_material_state SET inventory_updated_at = ${SEEDED_TIME}, relationships_updated_at = ${SEEDED_TIME}`,
    'SET LOCAL session_replication_role = origin',
    `INSERT INTO public.network_monitor_alert_rules (${RULE_COLS}) VALUES `
    + AB.flatMap((k) => [1, 2].map((n) => ruleRow(rule(k, n), CHECKED_MONITOR(k)))).join(', '),
  ],
  insert: (t, id, k) => MONITOR_INSERT + orgMonitor(t, id, k, `inserted ${k}`),
  moveSet: (t, to) => toOrg(t, to),
  inPlaceSet: `name = 'updated'`,
  extra: (t) => {
    const wide = (step: Omit<Step, 'partnerWide'>): Step => ({ ...step, partnerWide: true });
    const everyRow = (name: string) => wide({ name, kind: 'read', sql: `SELECT ${MONITOR_COLS} FROM public.network_monitors ORDER BY id` });
    const change = (name: string, id: string, set: string) =>
      wide({ name, kind: 'update', sql: `UPDATE public.network_monitors SET ${set} WHERE id = ${u(id)} RETURNING ${MONITOR_COLS}` });
    return [
      everyRow('read every row'),
      ...AB.flatMap((k): Step[] => [
        { name: `lock the ${k} monitor for a check result`, kind: 'read', sql: `SELECT target, config FROM public.network_monitors WHERE id = ${u(CHECKED_MONITOR(k))} FOR UPDATE` },
        {
          name: `record a check of the ${k} monitor`, kind: 'insert',
          sql: `INSERT INTO public.network_monitor_results (id, monitor_id, status, error, org_id) VALUES `
            + `(${u(special(NO.results, 101, k))}, ${u(CHECKED_MONITOR(k))}, 'offline', 'refused', ${u(t.org[k])}) RETURNING id`,
        },
        { name: `check result on the ${k} monitor`, kind: 'update', sql: checkResult(CHECKED_MONITOR(k)) },
        // The table's trigger reads the asset with the caller's own access.
        {
          name: `insert a monitor on the ${k} asset`, kind: 'insert', allowed: ['23514'],
          sql: `INSERT INTO public.network_monitors (id, org_id, asset_id, name, monitor_type, target) VALUES `
            + `(${u(special(NO.monitors, 106, k))}, ${u(t.org[k])}, ${u(SCANNED_ASSET(k))}, 'on asset', 'icmp_ping', '192.0.2.1') RETURNING id, asset_id, site_id`,
        },
      ]),
      { name: 'read alert rules', kind: 'read', sql: `SELECT ${RULE_COLS} FROM public.network_monitor_alert_rules ORDER BY id` },
      ...AB.flatMap((k): Step[] => [
        { name: `insert a rule on the ${k} monitor`, kind: 'insert', sql: `INSERT INTO public.network_monitor_alert_rules (${RULE_COLS}) VALUES ${ruleRow(rule(k, 3), CHECKED_MONITOR(k))} RETURNING id` },
        { name: `update a rule on the ${k} monitor`, kind: 'update', sql: `UPDATE public.network_monitor_alert_rules SET message = 'updated' WHERE id = ${u(rule(k, 1))} RETURNING id` },
        { name: `delete a rule on the ${k} monitor`, kind: 'delete', sql: `DELETE FROM public.network_monitor_alert_rules WHERE id = ${u(rule(k, 2))} RETURNING id` },
      ]),
      ...PARTNERS.flatMap((p): Step[] => [
        wide({ name: `insert partner ${p} row`, kind: 'insert', sql: `${MONITOR_INSERT}${wideMonitor(t, wideId(p, 8), p, 'inserted')} RETURNING ${MONITOR_COLS}` }),
        change(`update partner ${p} row`, wideId(p, 1), `name = 'updated'`),
        wide({ name: `check result on partner ${p} row`, kind: 'update', sql: checkResult(wideId(p, 1)) }),
        wide({ name: `delete partner ${p} row`, kind: 'delete', sql: `DELETE FROM public.network_monitors WHERE id = ${u(wideId(p, 2))} RETURNING id` }),
      ]),
      change('hand partner 1 row to org A', wideId(1, 3), toOrg(t, 'A')),
      change('hand org A row to partner 1', TO_PARTNER_MONITOR, toPartner(t, 1)),
      change('hand partner 1 row to partner 2', wideId(1, 4), toPartner(t, 2)),
      {
        name: 'multi-row insert into A and B', kind: 'insert',
        sql: `${MONITOR_INSERT}${orgMonitor(t, fixedId(NO.monitors, 61), 'A', 'multi A')}, ${orgMonitor(t, fixedId(NO.monitors, 62), 'B', 'multi B')} RETURNING ${MONITOR_COLS}`,
      },
      multiUpdate('public.network_monitors', 'name', MONITOR_COLS),
      // An organization merge moves each table's rows of the merged
      // organization in its own statement, constraints checked at the end.
      // Moving the site moves its assets with it (their foreign key cascades),
      // so the assets' own statement finds none left.
      {
        name: 'multi-row organization merge of A rows into B', kind: 'update',
        sql: [
          'SET CONSTRAINTS ALL DEFERRED',
          ...Object.entries(MERGED).map(([table, id]) =>
            `UPDATE ${table} SET org_id = ${u(t.org.B)} WHERE org_id = ${u(t.org.A)} AND id = ${u(id)}`),
          // What the triggers keep for the site.
          ...['topology_site_state', 'topology_change_outbox'].map((x) =>
            `UPDATE public.${x} SET org_id = ${u(t.org.B)} WHERE org_id = ${u(t.org.A)} AND site_id = ${u(MERGED['public.sites'])}`),
          'SET CONSTRAINTS ALL IMMEDIATE',
        ],
      },
      ...PARTNERS.map((p) => wide({
        name: `insert partner ${p} reading no column`, kind: 'insert', policyOnly: true,
        sql: MONITOR_INSERT + wideMonitor(t, fixedId(NO.monitors, 71), p, 'blind'),
      })),
      ...blindSteps(t, 'public.network_monitors', (id, k) => MONITOR_INSERT + orgMonitor(t, id, k, 'blind'), fixedId(NO.monitors, 70),
        `name = 'blind'`, `${toOrg(t, 'B')}, asset_id = NULL, site_id = NULL`)
        .map((s): Step => (s.name.startsWith('multi-row') ? { ...s, partnerWide: true } : s)),
      everyRow('read every row after'),
    ];
  },
};

export const NETWORK_TARGETS: Target[] = [
  SITES, DISCOVERY_PROFILES, DISCOVERY_JOBS, DISCOVERED_ASSETS, SNMP_DEVICES, NETWORK_MONITORS,
];
/** The targets whose four policies each name org_id alone. */
export const NETWORK_ORG_TARGETS = NETWORK_TARGETS.filter((x) => x !== NETWORK_MONITORS);

/**
 * Rows the script makes triggers and statements write in other tables, as the
 * owner reads them: one text per row, without generated ids and clock values.
 */
export const NETWORK_WITNESS = `
  SELECT w.kind, w.row FROM (
    SELECT 'topology_site_state' AS kind, jsonb_build_array(org_id, site_id, dirty_revision, graph_revision, build_fence, last_build_status)::text AS row FROM public.topology_site_state
    UNION ALL SELECT 'topology_change_outbox', jsonb_build_array(org_id, site_id, event_kind, aggregate_id, payload - 'idempotencyKey' - 'sourceRevision')::text FROM public.topology_change_outbox
    UNION ALL SELECT 'topology_change_outbox revisions', jsonb_build_array(org_id, site_id, jsonb_agg(source_revision ORDER BY source_revision))::text FROM public.topology_change_outbox GROUP BY org_id, site_id
    UNION ALL SELECT 'topology_node_bindings', jsonb_build_array(id, org_id, site_id, discovered_asset_id)::text FROM public.topology_node_bindings
    UNION ALL SELECT 'topology_org_presence_state', jsonb_build_array(org_id, dirty_seq)::text FROM public.topology_org_presence_state
    UNION ALL SELECT 'partner_export_site_material_state', jsonb_build_array(org_id, site_id, inventory_updated_at = ${SEEDED_TIME}, relationships_updated_at = ${SEEDED_TIME})::text FROM public.partner_export_site_material_state
    UNION ALL SELECT 'audit_logs', jsonb_build_array(org_id, action, resource_id, details)::text FROM public.audit_logs WHERE action = 'topology.binding_detached'
    UNION ALL SELECT 'topology_monitoring_policies', jsonb_build_array(id, org_id, site_id, enabled, authority_generation, blocked_reason)::text FROM public.topology_monitoring_policies
    UNION ALL SELECT 'topology_monitor_bindings', jsonb_build_array(id, org_id, site_id, monitor_id, policy_id)::text FROM public.topology_monitor_bindings
    UNION ALL SELECT 'network_monitor_results', jsonb_build_array(id, org_id, monitor_id, status, error)::text FROM public.network_monitor_results
    UNION ALL SELECT 'snmp_alert_thresholds', to_jsonb(x)::text FROM public.snmp_alert_thresholds x
    UNION ALL SELECT 'network_monitor_alert_rules', to_jsonb(x)::text FROM public.network_monitor_alert_rules x
    UNION ALL SELECT 'learned_networks', jsonb_build_array(id, org_id, site_id)::text FROM public.learned_networks
    UNION ALL SELECT 'config_policy_assignments', jsonb_build_array(id, config_policy_id, level, target_id)::text FROM public.config_policy_assignments
  ) w ORDER BY w.kind, w.row COLLATE "C"
`;

// ---------------------------------------------------------------------------
// Controls: one policy clause replaced by one that ignores the caller, and
// the step that must then differ, with its outcome for organization A's caller:
// - 'others too': the read also returns rows of another tenant;
// - 'inserted': the other tenant's row goes in;
// - 'every row': the statement reaches every row of the table;
// - 'own rows': it reaches the caller's rows and moves them out;
// - 'refused': it reaches another tenant's rows, and the row check that is
//   still right refuses them (42501).
// ---------------------------------------------------------------------------

export type WrongOutcome = 'others too' | 'inserted' | 'every row' | 'own rows' | 'refused';
export interface ClauseControl { clause: string; install: string; step: string; outcome: WrongOutcome }

export const orgClauseControls = (table: string, wrong: string, prefix = 'breeze_org_isolation'): ClauseControl[] => ([
  ['select USING', 'select', `USING (${wrong})`, 'read before', 'others too'],
  ['insert WITH CHECK', 'insert', `WITH CHECK (${wrong})`, 'insert B reading no column', 'inserted'],
  ['update USING', 'update', `USING (${wrong})`, 'multi-row update reading no column', 'refused'],
  ['update WITH CHECK', 'update', `WITH CHECK (${wrong})`, 'multi-row move to B reading no column', 'own rows'],
  ['delete USING', 'delete', `USING (${wrong})`, 'multi-row delete reading no column', 'every row'],
] as const).map(([clause, policy, expr, step, outcome]) => ({
  clause, step, outcome, install: `ALTER POLICY ${prefix}_${policy} ON ${table} ${expr}`,
}));

export function monitorClauseControls(wrong: string): ClauseControl[] {
  const SCOPE = '(SELECT public.breeze_current_scope())';
  const ORGS = '(SELECT public.breeze_accessible_org_ids())';
  const isolation = (org: string, partner: string) =>
    `(public.breeze_current_scope() = 'system' OR (org_id IS NOT NULL AND ${org}) OR (partner_id IS NOT NULL AND ${partner}))`;
  const orgRight = `public.breeze_has_org_access(org_id, ${SCOPE}, ${ORGS})`;
  const partnerRight = 'public.breeze_has_partner_access(partner_id)';
  const alter = (slot: string, expr: string) => `ALTER POLICY network_monitors_isolation ON public.network_monitors ${slot} (${expr})`;
  return [
    { clause: 'isolation USING, organization part', install: alter('USING', isolation(wrong, partnerRight)), step: 'read before', outcome: 'others too' },
    { clause: 'isolation USING, partner part', install: alter('USING', isolation(orgRight, 'true')), step: 'multi-row update reading no column', outcome: 'refused' },
    { clause: 'isolation WITH CHECK, organization part', install: alter('WITH CHECK', isolation(wrong, partnerRight)), step: 'insert B reading no column', outcome: 'inserted' },
    { clause: 'isolation WITH CHECK, partner part', install: alter('WITH CHECK', isolation(orgRight, 'true')), step: 'insert partner 2 reading no column', outcome: 'inserted' },
    {
      clause: 'partner-wide select USING', step: 'read every row', outcome: 'others too',
      install: 'ALTER POLICY network_monitors_partner_wide_select ON public.network_monitors USING (org_id IS NULL)',
    },
  ];
}
