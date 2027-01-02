/**
 * Tenant policies can call public.breeze_has_org_access(<column>) or the form
 * that evaluates the caller's tenant context once per statement. With real
 * rows from two partners, every caller must see, insert, update and delete
 * exactly the same rows in both forms.
 *
 * Each run is one transaction on one connection, always rolled back: the
 * owner brings every target to one form with public.breeze_policy_predicates_set,
 * seeds the fixture rows, sets the caller's tenant context the way a request
 * does, switches to breeze_app and runs the same script, then reads the full
 * state of every target as the owner.
 */
import './setup';
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import postgres, { type Sql, type TransactionSql } from 'postgres';
import { cleanupDatabase } from './setup';
import { createPartner, createOrganization, createSite, createDevice } from './db-utils';
import { catalogState, ONE_ARG, THREE_ARG, type CatalogState } from './policyPredicateCatalog';
import {
  fixedId, ORG_TENANT, rowId, SEEDED, TENANT_OFFSET, u,
  type Kind, type Role, type Row, type Step, type Target, type Tenant, type Tenants,
} from './policyPredicateDifferentialModel';
import {
  AI_AGENT_RUNS, AUTOMATION_POLICY_COMPLIANCE, DEVICE_PATCH_COMPLIANCE, ELEVATION_REQUESTS, MERGE_STEP, runClauseControls,
  SECURITY_TARGETS, SEED_MERGED_HISTORY, SOFTWARE_INVENTORY_STATE,
} from './policyPredicateSecurityTargets';
import { DEVICE_HARDWARE, DEVICE_RELIABILITY, DEVICE_TARGETS, onMovedDevice, SECURITY_STATUS } from './policyPredicateDeviceTargets';
import {
  DISCOVERED_ASSETS, DISCOVERY_PROFILES, DROPPED_ASSET, DROPPED_ASSET_MONITOR, MERGED, monitorClauseControls, MOVED_ASSET,
  MONITORING_POLICY, MOVED_ASSET_MONITOR, NETWORK_MONITORS, NETWORK_ORG_TARGETS, NETWORK_TARGETS, NETWORK_WITNESS, orgClauseControls, SITES,
} from './policyPredicateNetworkTargets';
import {
  ALERTS, DEVICE_VULNERABILITIES, LINKED_FINDING, ON_MOVED_DEVICE, SERVICE_TARGETS, SERVICE_WITNESS, TICKETS,
} from './policyPredicateServiceTargets';

const DATABASE_URL = process.env.DATABASE_URL!;
const APP_ROLE = 'breeze_app';

interface Present { orgId: string | null; partnerId: string | null; n: number }

interface StepOutcome {
  target: string;
  step: string;
  kind: Kind;
  rows: Row[];
  rowCount: number | null;
  // The count of each statement of the step that reports one.
  counts: number[];
  // For a policy-only step, the table's rows per tenant just before it, as the
  // owner counts them.
  present: Present[] | null;
  sqlstate: string | null;
  message: string | null;
}

interface RunResult {
  caller: { role: string; scope: string; orgIds: string[] | null };
  // With definersUnderRls: how many organizations' sites a SECURITY DEFINER
  // function sees when the caller calls it.
  definerSees: number | null;
  steps: StepOutcome[];
  // Every target as seeded, before the caller's script runs.
  initial: Record<string, Row[]>;
  state: Record<string, Row[]>;
}

// ---------------------------------------------------------------------------
// Caller contexts. The seven settings, and the serialization of the id lists,
// mirror applyAccessContextGucs in apps/api/src/db/index.ts: system scope
// always writes '*', any other scope writes the ids joined by commas or ''.
// 'scope none' is a connection with no tenant context; 'malformed list' is a
// partner scope whose org list does not parse (it holds org A's id); 'partner
// empty list' is a valid partner whose org list is explicitly empty.
// ---------------------------------------------------------------------------

interface Gucs {
  scope: string;
  orgId: string;
  accessibleOrgIds: string;
  accessiblePartnerIds: string;
  userId: string;
  currentPartnerId: string;
  reportHistoryOrgIds: string;
}

const CONTEXTS = [
  'system',
  'org A',
  'org B',
  'partner list {A}',
  'partner list {A,B}',
  'partner 2 list {B}',
  'two partners {A,B}',
  'scope none',
  'malformed list',
  'partner empty list',
] as const;
type ContextName = (typeof CONTEXTS)[number];

const REFUSE_ALL: ContextName[] = ['scope none', 'malformed list', 'partner empty list'];
const PARTIAL: ContextName[] = [
  'org A', 'org B', 'partner list {A}', 'partner list {A,B}', 'partner 2 list {B}', 'two partners {A,B}',
];

function gucsFor(name: ContextName, t: Tenants): Gucs {
  const none = { userId: '', reportHistoryOrgIds: '' };
  switch (name) {
    case 'system':
      return { scope: 'system', orgId: '', accessibleOrgIds: '*', accessiblePartnerIds: '*', currentPartnerId: '', ...none };
    case 'org A':
      return { scope: 'organization', orgId: t.org.A, accessibleOrgIds: t.org.A, accessiblePartnerIds: '', currentPartnerId: t.partner1, ...none };
    case 'org B':
      return { scope: 'organization', orgId: t.org.B, accessibleOrgIds: t.org.B, accessiblePartnerIds: '', currentPartnerId: t.partner2, ...none };
    case 'partner list {A}':
      return { scope: 'partner', orgId: '', accessibleOrgIds: t.org.A, accessiblePartnerIds: t.partner1, currentPartnerId: t.partner1, ...none };
    case 'partner list {A,B}':
      return { scope: 'partner', orgId: '', accessibleOrgIds: `${t.org.A},${t.org.B}`, accessiblePartnerIds: t.partner1, currentPartnerId: t.partner1, ...none };
    case 'partner 2 list {B}':
      return { scope: 'partner', orgId: '', accessibleOrgIds: t.org.B, accessiblePartnerIds: t.partner2, currentPartnerId: t.partner2, ...none };
    case 'two partners {A,B}':
      return { scope: 'partner', orgId: '', accessibleOrgIds: `${t.org.A},${t.org.B}`, accessiblePartnerIds: `${t.partner1},${t.partner2}`, currentPartnerId: t.partner1, ...none };
    case 'scope none':
      return { scope: 'none', orgId: '', accessibleOrgIds: '', accessiblePartnerIds: '', currentPartnerId: '', ...none };
    case 'malformed list':
      return { scope: 'partner', orgId: '', accessibleOrgIds: `${t.org.A},not-a-uuid`, accessiblePartnerIds: t.partner1, currentPartnerId: t.partner1, ...none };
    case 'partner empty list':
      return { scope: 'partner', orgId: '', accessibleOrgIds: '', accessiblePartnerIds: t.partner1, currentPartnerId: t.partner1, ...none };
  }
}

async function applyContext(tx: TransactionSql, g: Gucs): Promise<void> {
  await tx`select set_config('breeze.scope', ${g.scope}, true), set_config('breeze.org_id', ${g.orgId}, true), set_config('breeze.accessible_org_ids', ${g.accessibleOrgIds}, true), set_config('breeze.accessible_partner_ids', ${g.accessiblePartnerIds}, true), set_config('breeze.user_id', ${g.userId}, true), set_config('breeze.current_partner_id', ${g.currentPartnerId}, true), set_config('breeze.report_history_org_ids', ${g.reportHistoryOrgIds}, true)`;
}

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

function orgTable(table: string, no: number, policies: number): Target {
  const target: Target = {
    table,
    no,
    cols: 'id, org_id, label',
    policies,
    id: (tenant, role) => rowId(no, tenant, role),
    tenantOf: ORG_TENANT,
    seed: (t) => [
      `INSERT INTO ${table} (id, org_id, label) VALUES `
      + SEEDED.map(([k, r]) => `(${u(target.id(k, r))}, ${u(t.org[k])}, '${k} ${r}')`).join(', '),
    ],
    insert: (t, id, k) => `INSERT INTO ${table} (id, org_id, label) VALUES (${u(id)}, ${u(t.org[k])}, 'inserted ${k}')`,
    moveSet: (t, to) => `org_id = ${u(t.org[to])}`,
    inPlaceSet: `label = 'updated'`,
  };
  return target;
}

const PPD_DIRECT = orgTable('public.ppd_direct', 1, 4);
const PPD_ALL_USING_ONLY = orgTable('public.ppd_all_using_only', 3, 1);

// A permissive policy on org_id and a restrictive one on owner_org_id. The
// seeded row RESTRICTED belongs to org A but is owned by org B.
const RESTRICTED = fixedId(2, 40);
const RESTRICTED_INSERT = fixedId(2, 41);
const PPD_RESTRICTIVE: Target = {
  table: 'public.ppd_restrictive',
  no: 2,
  cols: 'id, org_id, owner_org_id, label',
  policies: 2,
  id: (tenant, role) => rowId(2, tenant, role),
  tenantOf: ORG_TENANT,
  seed: (t) => [
    'INSERT INTO public.ppd_restrictive (id, org_id, owner_org_id, label) VALUES '
    + SEEDED.map(([k, r]) => `(${u(rowId(2, k, r))}, ${u(t.org[k])}, ${u(t.org[k])}, '${k} ${r}')`).join(', ')
    + `, (${u(RESTRICTED)}, ${u(t.org.A)}, ${u(t.org.B)}, 'A owned by B')`,
  ],
  insert: (t, id, k) =>
    `INSERT INTO public.ppd_restrictive (id, org_id, owner_org_id, label) VALUES (${u(id)}, ${u(t.org[k])}, ${u(t.org[k])}, 'inserted ${k}')`,
  moveSet: (t, to) => `org_id = ${u(t.org[to])}`,
  inPlaceSet: `label = 'updated'`,
  extra: (t) => [
    { name: 'insert A row owned by B', kind: 'insert', sql: `INSERT INTO public.ppd_restrictive (id, org_id, owner_org_id, label) VALUES (${u(RESTRICTED_INSERT)}, ${u(t.org.A)}, ${u(t.org.B)}, 'inserted A owned by B') RETURNING id, org_id, owner_org_id, label` },
    { name: 'update restricted row in place', kind: 'update', sql: `UPDATE public.ppd_restrictive SET label = 'updated' WHERE id = ${u(RESTRICTED)} RETURNING id, org_id, owner_org_id, label` },
    { name: 'delete restricted row', kind: 'delete', sql: `DELETE FROM public.ppd_restrictive WHERE id = ${u(RESTRICTED)} RETURNING id` },
  ],
};

// Upserts on a unique key. Seeded keys are '<tenant> <role>'.
const upsert = (id: number, org: string, key: string, set: string): string =>
  `INSERT INTO public.ppd_upsert (id, org_id, key, label) VALUES (${u(fixedId(4, id))}, ${u(org)}, '${key}', 'upserted') `
  + `ON CONFLICT (key) DO UPDATE SET ${set} RETURNING id, org_id, key, label`;
const PPD_UPSERT: Target = {
  table: 'public.ppd_upsert',
  no: 4,
  cols: 'id, org_id, key, label',
  policies: 1,
  id: (tenant, role) => rowId(4, tenant, role),
  tenantOf: ORG_TENANT,
  seed: (t) => [
    'INSERT INTO public.ppd_upsert (id, org_id, key, label) VALUES '
    + SEEDED.map(([k, r]) => `(${u(rowId(4, k, r))}, ${u(t.org[k])}, '${k} ${r}', '${k} ${r}')`).join(', '),
  ],
  insert: (t, id, k) =>
    `INSERT INTO public.ppd_upsert (id, org_id, key, label) VALUES (${u(id)}, ${u(t.org[k])}, 'inserted ${k}', 'inserted ${k}')`,
  moveSet: (t, to) => `org_id = ${u(t.org[to])}`,
  inPlaceSet: `label = 'updated'`,
  extra: (t) => [
    { name: 'upsert onto own A row', kind: 'upsert', sql: upsert(50, t.org.A, 'A keep', 'label = excluded.label') },
    { name: 'upsert with A values onto B row', kind: 'upsert', sql: upsert(51, t.org.A, 'B keep', 'label = excluded.label') },
    { name: 'upsert with B values onto B row', kind: 'upsert', sql: upsert(52, t.org.B, 'B keep', 'label = excluded.label') },
    { name: 'upsert moving A row to B', kind: 'upsert', sql: upsert(53, t.org.A, 'A update', `org_id = ${u(t.org.B)}`) },
    { name: 'upsert new A key', kind: 'upsert', sql: upsert(54, t.org.A, 'A new', 'label = excluded.label') },
    { name: 'upsert new B key', kind: 'upsert', sql: upsert(55, t.org.B, 'B new', 'label = excluded.label') },
  ],
};

// Visible through the device it points at (an EXISTS over public.devices).
const DEVICE_TENANT = (row: Row, t: Tenants): Tenant | 'other' =>
  row.device_id === t.device.A ? 'A' : row.device_id === t.device.B ? 'B' : row.device_id === t.device.C ? 'C' : 'other';
const PPD_CHILD: Target = {
  table: 'public.ppd_child',
  no: 5,
  cols: 'id, device_id, label',
  policies: 1,
  id: (tenant, role) => rowId(5, tenant, role),
  tenantOf: DEVICE_TENANT,
  seed: (t) => [
    'INSERT INTO public.ppd_child (id, device_id, label) VALUES '
    + SEEDED.map(([k, r]) => `(${u(rowId(5, k, r))}, ${u(t.device[k])}, '${k} ${r}')`).join(', '),
  ],
  insert: (t, id, k) => `INSERT INTO public.ppd_child (id, device_id, label) VALUES (${u(id)}, ${u(t.device[k])}, 'inserted ${k}')`,
  moveSet: (t, to) => `device_id = ${u(t.device[to])}`,
  inPlaceSet: `label = 'updated'`,
};

// The real devices table. The factory device of each organization is the
// in-place update target; the other rows are seeded inside the transaction.
const deviceValues = (t: Tenants, id: string, k: Tenant, host: string): string =>
  `(${u(id)}, ${u(t.org[k])}, ${u(t.site[k])}, 'ppd-agent-${id}', '${host}', 'windows', '11', 'amd64', '2.0.0')`;
const DEVICE_COLS = '(id, org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)';
const DEVICES: Target = {
  table: 'public.devices',
  no: 6,
  cols: 'id, org_id, site_id, hostname, display_name',
  policies: 4,
  id: (tenant, role) => rowId(6, tenant, role),
  tenantOf: ORG_TENANT,
  seed: (t) => [
    `INSERT INTO public.devices ${DEVICE_COLS} VALUES `
    + SEEDED.filter(([, r]) => r !== 'update').map(([k, r]) => deviceValues(t, rowId(6, k, r), k, `ppd-${k}-${r}`)).join(', '),
  ],
  insert: (t, id, k) => `INSERT INTO public.devices ${DEVICE_COLS} VALUES ${deviceValues(t, id, k, `ppd-inserted-${k}`)}`,
  moveSet: (t, to) => `org_id = ${u(t.org[to])}, site_id = ${u(t.site[to])}`,
  inPlaceSet: `display_name = 'updated'`,
};

// The real device custom field values table. Each value needs a definition of
// its own organization whose key it repeats, on a device of that organization
// (a row trigger refuses anything else), so every role has its own
// definition per tenant, and a moved row takes the destination's "moved"
// definition and device.
type ValueRole = Role | 'moved' | 'multi';
const VALUE_ROLES: ValueRole[] = ['keep', 'move', 'update', 'delete', 'insert', 'moved', 'multi'];
const valueDef = (k: Tenant, r: ValueRole) => fixedId(8, TENANT_OFFSET[k] + VALUE_ROLES.indexOf(r) + 1);
const valueKey = (r: ValueRole) => `ppd_${r}`;
const valueRow = (t: Tenants, id: string, k: Tenant, r: ValueRole, text: string) =>
  `(${u(id)}, ${u(t.device[k])}, ${u(t.org[k])}, ${u(valueDef(k, r))}, '${valueKey(r)}', '${text}')`;
const VALUE_COLS = '(id, device_id, org_id, definition_id, field_key, value_text)';
const CUSTOM_FIELD_VALUES: Target = {
  table: 'public.device_custom_field_values',
  no: 7,
  cols: 'id, device_id, org_id, definition_id, field_key, value_text',
  policies: 4,
  id: (tenant, role) => rowId(7, tenant, role),
  tenantOf: ORG_TENANT,
  seed: (t) => [
    'INSERT INTO public.custom_field_definitions (id, org_id, name, field_key, type) VALUES '
    + (['A', 'B', 'C'] as Tenant[]).flatMap((k) => VALUE_ROLES.map((r) =>
      `(${u(valueDef(k, r))}, ${u(t.org[k])}, 'ppd ${k} ${r}', '${valueKey(r)}', 'text')`)).join(', '),
    `INSERT INTO public.device_custom_field_values ${VALUE_COLS} VALUES `
    + SEEDED.map(([k, r]) => valueRow(t, rowId(7, k, r), k, r, `${k} ${r}`)).join(', '),
  ],
  insert: (t, id, k) => `INSERT INTO public.device_custom_field_values ${VALUE_COLS} VALUES ${valueRow(t, id, k, 'insert', `inserted ${k}`)}`,
  moveSet: (t, to) =>
    `org_id = ${u(t.org[to])}, device_id = ${u(t.device[to])}, definition_id = ${u(valueDef(to, 'moved'))}, field_key = '${valueKey('moved')}'`,
  inPlaceSet: `value_text = 'updated'`,
  // Statements over several rows: each row's checks run after the earlier
  // rows' triggers, which elect system scope and restore the caller's.
  extra: (t) => [
    {
      name: 'multi-row insert into A and B', kind: 'insert',
      sql: `INSERT INTO public.device_custom_field_values ${VALUE_COLS} VALUES `
        + `${valueRow(t, fixedId(7, 31), 'A', 'multi', 'multi A')}, ${valueRow(t, fixedId(7, 32), 'B', 'multi', 'multi B')} `
        + 'RETURNING id, device_id, org_id, definition_id, field_key, value_text',
    },
    {
      name: 'multi-row update of every visible row', kind: 'update',
      sql: `WITH u AS (UPDATE public.device_custom_field_values SET value_text = value_text || ' again' `
        + 'RETURNING id, device_id, org_id, definition_id, field_key, value_text) SELECT * FROM u ORDER BY id',
    },
  ],
};

// The real device patches table: one row per device and patch, so every role
// has its own patch, and a moved row takes the destination's device and the
// "moved" patch. Patch scans write it by upserting on (device_id, patch_id),
// so those statements are part of the script.
type PatchRole = Role | 'moved' | 'multi' | 'upsert' | 'blind';
const PATCH_ROLES: PatchRole[] = ['keep', 'move', 'update', 'delete', 'insert', 'moved', 'multi', 'upsert', 'blind'];
const patchOf = (r: PatchRole) => fixedId(11, PATCH_ROLES.indexOf(r) + 1);
const PATCH_INSERT = '(id, device_id, org_id, patch_id, status, last_error)';
const PATCH_COLS = 'id, device_id, org_id, patch_id, status, last_error';
const patchRow = (t: Tenants, id: string, org: Tenant, device: Tenant, r: PatchRole, text: string) =>
  `(${u(id)}, ${u(t.device[device])}, ${u(t.org[org])}, ${u(patchOf(r))}, 'pending', '${text}')`;
const patchUpsert = (t: Tenants, n: number, org: Tenant, device: Tenant, r: PatchRole, set = 'last_error = excluded.last_error') =>
  `INSERT INTO public.device_patches ${PATCH_INSERT} VALUES ${patchRow(t, fixedId(10, n), org, device, r, 'upserted')} `
  + `ON CONFLICT (device_id, patch_id) DO UPDATE SET ${set} RETURNING ${PATCH_COLS}`;
const MOVED_DEVICE_PATCH: Record<Tenant, string> = { A: fixedId(10, 81), B: fixedId(10, 82), C: fixedId(10, 83) };
const DEVICE_PATCHES: Target = {
  table: 'public.device_patches',
  no: 10,
  cols: PATCH_COLS,
  policies: 4,
  id: (tenant, role) => rowId(10, tenant, role),
  tenantOf: ORG_TENANT,
  seed: (t) => [
    'INSERT INTO public.patches (id, source, external_id, title) VALUES '
    + PATCH_ROLES.map((r) => `(${u(patchOf(r))}, 'microsoft', 'ppd-${r}', 'ppd ${r}')`).join(', '),
    `INSERT INTO public.device_patches ${PATCH_INSERT} VALUES `
    + SEEDED.map(([k, r]) => patchRow(t, rowId(10, k, r), k, k, r, `${k} ${r}`)).join(', '),
    // A row on each device the devices script moves: moving the device to
    // another organization re-stamps the row's org_id through a trigger.
    `INSERT INTO public.device_patches ${PATCH_INSERT} VALUES `
    + (['A', 'B'] as Tenant[]).map((k) =>
      `(${u(MOVED_DEVICE_PATCH[k])}, ${u(rowId(6, k, 'move'))}, ${u(t.org[k])}, ${u(patchOf('keep'))}, 'pending', 'on moved ${k}')`).join(', '),
  ],
  insert: (t, id, k) => `INSERT INTO public.device_patches ${PATCH_INSERT} VALUES ${patchRow(t, id, k, k, 'insert', `inserted ${k}`)}`,
  moveSet: (t, to) => `org_id = ${u(t.org[to])}, device_id = ${u(t.device[to])}, patch_id = ${u(patchOf('moved'))}`,
  inPlaceSet: `status = 'installed', last_error = 'updated'`,
  extra: (t) => [
    { name: 'upsert onto own A row', kind: 'upsert', sql: patchUpsert(t, 50, 'A', 'A', 'keep') },
    { name: 'upsert with A values onto B row', kind: 'upsert', sql: patchUpsert(t, 51, 'A', 'B', 'keep') },
    { name: 'upsert with B values onto B row', kind: 'upsert', sql: patchUpsert(t, 52, 'B', 'B', 'keep') },
    { name: 'upsert moving A row to B', kind: 'upsert', sql: patchUpsert(t, 53, 'A', 'A', 'update', `org_id = ${u(t.org.B)}`) },
    { name: 'upsert new A key', kind: 'upsert', sql: patchUpsert(t, 54, 'A', 'A', 'upsert') },
    { name: 'upsert new B key', kind: 'upsert', sql: patchUpsert(t, 55, 'B', 'B', 'upsert') },
    {
      name: 'multi-row insert into A and B', kind: 'insert',
      sql: `INSERT INTO public.device_patches ${PATCH_INSERT} VALUES `
        + `${patchRow(t, fixedId(10, 61), 'A', 'A', 'multi', 'multi A')}, ${patchRow(t, fixedId(10, 62), 'B', 'B', 'multi', 'multi B')} `
        + `RETURNING ${PATCH_COLS}`,
    },
    {
      name: 'multi-row update of every visible row', kind: 'update',
      sql: `WITH u AS (UPDATE public.device_patches SET last_error = last_error || ' again' RETURNING ${PATCH_COLS}) SELECT * FROM u ORDER BY id`,
    },
    // Statements that read no column. A WHERE or RETURNING clause makes the
    // select policy apply to the written rows too, which hides a wrong insert,
    // update or delete policy behind a right select policy. Here only the
    // command's own policy applies.
    ...(['A', 'B'] as Tenant[]).map((k): Step => ({
      name: `insert ${k} reading no column`, kind: 'insert', undo: true,
      sql: `INSERT INTO public.device_patches ${PATCH_INSERT} VALUES ${patchRow(t, fixedId(10, 70), k, k, 'blind', `blind ${k}`)}`,
    })),
    { name: 'multi-row update reading no column', kind: 'update', undo: true, sql: `UPDATE public.device_patches SET last_error = 'blind'` },
    { name: 'multi-row move to B reading no column', kind: 'update', undo: true, sql: `UPDATE public.device_patches SET org_id = ${u(t.org.B)}` },
    { name: 'multi-row delete reading no column', kind: 'delete', undo: true, sql: 'DELETE FROM public.device_patches' },
  ],
};

// The real organizations table: its tenant column is its own id, so each
// tenant has exactly one row, the committed organization itself. An insert
// of an existing organization (ON CONFLICT DO NOTHING) is checked against the
// insert policy before the conflict is found; a new organization belongs to
// no caller's list. A key change and a delete pass the policies only to be
// refused by the rows that reference the organization (23503), so 42501 or
// no matched row is the policies' refusal and 23503 their admission.
const NEW_ORG = fixedId(9, 1);
const MOVED_ORG = (k: Tenant) => fixedId(9, 2 + TENANT_OFFSET[k]);
const ORG_COLS = 'id, partner_id, name';
const partnerOf = (t: Tenants, k: Tenant) => (k === 'A' ? t.partner1 : t.partner2);
const orgInsert = (t: Tenants, id: string, k: Tenant, tag: string) =>
  `INSERT INTO public.organizations (id, partner_id, name, slug, currency_code) VALUES `
  + `(${u(id)}, ${u(partnerOf(t, k))}, 'ppd ${tag}', 'ppd-${tag.toLowerCase().replaceAll(' ', '-')}', 'USD')`;
const ORGANIZATIONS: Target = {
  table: 'public.organizations',
  no: 9,
  cols: ORG_COLS,
  policies: 4,
  id: (tenant) => `org ${tenant}`,
  tenantOf: (row, t) => (row.id === t.org.A ? 'A' : row.id === t.org.B ? 'B' : row.id === t.org.C ? 'C' : 'other'),
  seed: () => [],
  insert: () => { throw new Error('organizations uses its own steps'); },
  moveSet: () => { throw new Error('organizations uses its own steps'); },
  inPlaceSet: `name = name || ' updated'`,
  steps: (t) => {
    const read = (name: string): Step => ({ name, kind: 'read', sql: `SELECT ${ORG_COLS} FROM public.organizations ORDER BY id` });
    const tenants3: Tenant[] = ['A', 'B', 'C'];
    return [
      read('read before'),
      ...tenants3.map((k): Step => ({
        name: `insert ${k}`, kind: 'insert',
        sql: `${orgInsert(t, t.org[k], k, `again ${k}`)} ON CONFLICT (id) DO NOTHING RETURNING ${ORG_COLS}`,
      })),
      { name: 'insert a new organization', kind: 'insert', sql: `${orgInsert(t, NEW_ORG, 'A', 'new')} RETURNING ${ORG_COLS}` },
      {
        name: 'multi-row insert of A and B', kind: 'insert',
        sql: `INSERT INTO public.organizations (id, partner_id, name, slug, currency_code) VALUES `
          + `(${u(t.org.A)}, ${u(t.partner1)}, 'ppd multi A', 'ppd-multi-a', 'USD'), `
          + `(${u(t.org.B)}, ${u(t.partner2)}, 'ppd multi B', 'ppd-multi-b', 'USD') `
          + `ON CONFLICT (id) DO NOTHING RETURNING ${ORG_COLS}`,
      },
      {
        name: 'multi-row update of every visible row', kind: 'update',
        sql: `WITH u AS (UPDATE public.organizations SET name = name || ' again' RETURNING ${ORG_COLS}) SELECT * FROM u ORDER BY id`,
      },
      ...tenants3.map((k): Step => ({
        name: `update ${k} row in place`, kind: 'update',
        sql: `UPDATE public.organizations SET name = name || ' updated' WHERE id = ${u(t.org[k])} RETURNING ${ORG_COLS}`,
      })),
      ...(['A', 'B'] as Tenant[]).map((k): Step => ({
        name: `move ${k} row to a new id`, kind: 'update', allowed: ['23503'],
        sql: `UPDATE public.organizations SET id = ${u(MOVED_ORG(k))} WHERE id = ${u(t.org[k])} RETURNING ${ORG_COLS}`,
      })),
      { name: 'move A row to B', kind: 'update', allowed: ['23505'],
        sql: `UPDATE public.organizations SET id = ${u(t.org.B)} WHERE id = ${u(t.org.A)} RETURNING ${ORG_COLS}` },
      ...(['A', 'B'] as Tenant[]).map((k): Step => ({
        name: `delete ${k} row`, kind: 'delete', allowed: ['23503'],
        sql: `DELETE FROM public.organizations WHERE id = ${u(t.org[k])} RETURNING id`,
      })),
      read('read after'),
    ];
  },
};

const TARGETS: Target[] = [
  PPD_DIRECT, PPD_RESTRICTIVE, PPD_ALL_USING_ONLY, PPD_UPSERT, PPD_CHILD, DEVICES, CUSTOM_FIELD_VALUES, DEVICE_PATCHES, ORGANIZATIONS,
  ...NETWORK_TARGETS, ...SERVICE_TARGETS, ...DEVICE_TARGETS, ...SECURITY_TARGETS,
];
// The targets the generic script runs on.
const GENERIC_TARGETS = TARGETS.filter((x) => x.steps === undefined);
const FIXTURE_NAMES = ['ppd_direct', 'ppd_restrictive', 'ppd_all_using_only', 'ppd_upsert', 'ppd_child'];

function idOf(target: Target, t: Tenants, tenant: Tenant, role: Role): string {
  if (target === DEVICES && role === 'update') return t.device[tenant];
  return target.id(tenant, role);
}

const keyOf = (target: Target) => target.key ?? 'id';

function script(target: Target, t: Tenants): Step[] {
  if (target.steps) return target.steps(t);
  const { table, cols } = target;
  const key = keyOf(target);
  const id = (k: Tenant, r: Role) => idOf(target, t, k, r);
  const read = (name: string): Step => ({ name, kind: 'read', sql: `SELECT ${cols} FROM ${table}${target.readWhere ? ` WHERE ${target.readWhere}` : ''} ORDER BY ${key}` });
  return [
    read('read before'),
    ...(['A', 'B', 'C'] as Tenant[]).map((k): Step => ({
      name: `insert ${k}`, kind: 'insert', sql: `${target.insert(t, id(k, 'insert'), k)} RETURNING ${cols}`,
    })),
    { name: 'move A row to B', kind: 'update', policyOnly: target.immovable, sql: `UPDATE ${table} SET ${target.moveSet(t, 'B')} WHERE ${key} = ${u(id('A', 'move'))} RETURNING ${cols}` },
    { name: 'move B row to A', kind: 'update', policyOnly: target.immovable, sql: `UPDATE ${table} SET ${target.moveSet(t, 'A')} WHERE ${key} = ${u(id('B', 'move'))} RETURNING ${cols}` },
    { name: 'update A row in place', kind: 'update', sql: `UPDATE ${table} SET ${target.inPlaceSet} WHERE ${key} = ${u(id('A', 'update'))} RETURNING ${cols}` },
    { name: 'update B row in place', kind: 'update', sql: `UPDATE ${table} SET ${target.inPlaceSet} WHERE ${key} = ${u(id('B', 'update'))} RETURNING ${cols}` },
    { name: 'delete A row', kind: 'delete', sql: `DELETE FROM ${table} WHERE ${key} = ${u(id('A', 'delete'))} RETURNING ${key}` },
    { name: 'delete B row', kind: 'delete', sql: `DELETE FROM ${table} WHERE ${key} = ${u(id('B', 'delete'))} RETURNING ${key}` },
    ...(target.extra?.(t) ?? []),
    read('read after'),
  ];
}

// ---------------------------------------------------------------------------
// Fixture tables
// ---------------------------------------------------------------------------

const DROP_FIXTURES = `DROP TABLE IF EXISTS ${FIXTURE_NAMES.map((n) => `public.${n}`).join(', ')} CASCADE`;

const CREATE_FIXTURES = `
  CREATE TABLE public.ppd_direct (id uuid PRIMARY KEY, org_id uuid NOT NULL, label text NOT NULL);
  ALTER TABLE public.ppd_direct ENABLE ROW LEVEL SECURITY;
  CREATE POLICY ppd_direct_select ON public.ppd_direct FOR SELECT USING (breeze_has_org_access(org_id));
  CREATE POLICY ppd_direct_insert ON public.ppd_direct FOR INSERT WITH CHECK (breeze_has_org_access(org_id));
  CREATE POLICY ppd_direct_update ON public.ppd_direct FOR UPDATE
    USING (breeze_has_org_access(org_id)) WITH CHECK (breeze_has_org_access(org_id));
  CREATE POLICY ppd_direct_delete ON public.ppd_direct FOR DELETE USING (breeze_has_org_access(org_id));

  CREATE TABLE public.ppd_restrictive (id uuid PRIMARY KEY, org_id uuid NOT NULL, owner_org_id uuid NOT NULL, label text NOT NULL);
  ALTER TABLE public.ppd_restrictive ENABLE ROW LEVEL SECURITY;
  CREATE POLICY ppd_restrictive_tenant ON public.ppd_restrictive FOR ALL
    USING (breeze_has_org_access(org_id)) WITH CHECK (breeze_has_org_access(org_id));
  CREATE POLICY ppd_restrictive_owner ON public.ppd_restrictive AS RESTRICTIVE FOR ALL
    USING (breeze_has_org_access(owner_org_id)) WITH CHECK (breeze_has_org_access(owner_org_id));

  CREATE TABLE public.ppd_all_using_only (id uuid PRIMARY KEY, org_id uuid NOT NULL, label text NOT NULL);
  ALTER TABLE public.ppd_all_using_only ENABLE ROW LEVEL SECURITY;
  CREATE POLICY ppd_all_using_only_tenant ON public.ppd_all_using_only FOR ALL USING (breeze_has_org_access(org_id));

  CREATE TABLE public.ppd_upsert (id uuid PRIMARY KEY, org_id uuid NOT NULL, key text NOT NULL UNIQUE, label text NOT NULL);
  ALTER TABLE public.ppd_upsert ENABLE ROW LEVEL SECURITY;
  CREATE POLICY ppd_upsert_tenant ON public.ppd_upsert FOR ALL
    USING (breeze_has_org_access(org_id)) WITH CHECK (breeze_has_org_access(org_id));

  CREATE TABLE public.ppd_child (id uuid PRIMARY KEY, device_id uuid NOT NULL, label text NOT NULL);
  ALTER TABLE public.ppd_child ENABLE ROW LEVEL SECURITY;
  CREATE POLICY ppd_child_device ON public.ppd_child FOR ALL
    USING (EXISTS (SELECT 1 FROM public.devices d
                    WHERE d.id = ppd_child.device_id AND breeze_has_org_access(d.org_id)))
    WITH CHECK (EXISTS (SELECT 1 FROM public.devices d
                         WHERE d.id = ppd_child.device_id AND breeze_has_org_access(d.org_id)));

  GRANT SELECT, INSERT, UPDATE, DELETE ON ${FIXTURE_NAMES.map((n) => `public.${n}`).join(', ')} TO ${APP_ROLE};
`;

// The deliberate controls: a table's four policies call the three-argument
// helper with a literal system scope instead of the two lookups.
const wrongPolicy = (col: string) => `public.breeze_has_org_access(${col}, 'system'::text, NULL::uuid[])`;
const installWrong = (table: string, prefix: string, col: string) => `
  ALTER POLICY ${prefix}_select ON ${table} USING (${wrongPolicy(col)});
  ALTER POLICY ${prefix}_insert ON ${table} WITH CHECK (${wrongPolicy(col)});
  ALTER POLICY ${prefix}_update ON ${table} USING (${wrongPolicy(col)}) WITH CHECK (${wrongPolicy(col)});
  ALTER POLICY ${prefix}_delete ON ${table} USING (${wrongPolicy(col)});
`;
const CONTROLS = {
  'wrong ppd_direct policy': installWrong('public.ppd_direct', 'ppd_direct', 'org_id'),
  'wrong device_custom_field_values policy':
    installWrong('public.device_custom_field_values', 'breeze_org_isolation', 'org_id'),
  'wrong device_patches policy': installWrong('public.device_patches', 'breeze_org_isolation', 'org_id'),
  // One clause at a time: each must be detected on its own.
  'wrong device_patches select USING':
    `ALTER POLICY breeze_org_isolation_select ON public.device_patches USING (${wrongPolicy('org_id')})`,
  'wrong device_patches insert WITH CHECK':
    `ALTER POLICY breeze_org_isolation_insert ON public.device_patches WITH CHECK (${wrongPolicy('org_id')})`,
  'wrong device_patches update USING':
    `ALTER POLICY breeze_org_isolation_update ON public.device_patches USING (${wrongPolicy('org_id')})`,
  'wrong device_patches update WITH CHECK':
    `ALTER POLICY breeze_org_isolation_update ON public.device_patches WITH CHECK (${wrongPolicy('org_id')})`,
  'wrong device_patches delete USING':
    `ALTER POLICY breeze_org_isolation_delete ON public.device_patches USING (${wrongPolicy('org_id')})`,
  'wrong organizations policy': installWrong('public.organizations', 'breeze_org_isolation', 'id'),
} as const;
type Control = keyof typeof CONTROLS;

// The same controls for the network asset, alert, ticket, device
// vulnerability and device detail tables, as [table, controls].
const CLAUSE_CONTROLS = [
  ...NETWORK_ORG_TARGETS.map((x) => [x, orgClauseControls(x.table, wrongPolicy('org_id'))] as const),
  [NETWORK_MONITORS, monitorClauseControls(wrongPolicy('org_id'))] as const,
  ...SERVICE_TARGETS.map((x) => [x, orgClauseControls(x.table, wrongPolicy('org_id'),
    x === DEVICE_VULNERABILITIES ? 'device_vulnerabilities' : undefined)] as const),
  ...DEVICE_TARGETS.map((x) => [x, orgClauseControls(x.table, wrongPolicy('org_id'))] as const),
  // Row security on devices also applies inside the compliance policies and
  // hides the same rows, so their wrong clause does not look the device up.
  ...SECURITY_TARGETS.map((x) => [x, x === AI_AGENT_RUNS ? runClauseControls(wrongPolicy('org_id'))
    : orgClauseControls(x.table, wrongPolicy(x === AUTOMATION_POLICY_COMPLIANCE ? 'device_id' : 'org_id'))] as const),
].map(([target, controls]) => ({ name: target.table, target, controls }));

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

let owner: Sql;
let tenants: Tenants;

function plain(rows: readonly Row[]): Row[] {
  return rows.map((r) => ({ ...r }));
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

// Every column of the table, ordered by its key. A timestamp or transaction id
// column is compared only as set or not set: defaults and triggers stamp the
// transaction's clock or id, which differ between the two runs.
async function tableState(tx: TransactionSql, target: Target): Promise<Row[]> {
  const { table } = target;
  const cols = await tx<{ name: string; ts: boolean }[]>`
    SELECT a.attname AS name,
           a.atttypid IN ('timestamp'::regtype, 'timestamptz'::regtype, 'xid8'::regtype) AS ts
      FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = ${table}::regclass AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY a.attnum
  `;
  const list = cols.map((c) => (c.ts ? `(${quoteIdent(c.name)} IS NOT NULL) AS ${quoteIdent(c.name)}` : quoteIdent(c.name)));
  return plain(await tx.unsafe(`SELECT ${list.join(', ')} FROM ${table} ORDER BY ${keyOf(target)}`));
}

async function dependents(tx: TransactionSql, fn: string, targets: Target[]): Promise<Record<string, number>> {
  const rows = await tx<{ tbl: string; n: number }[]>`
    SELECT format('%I.%I', n.nspname, c.relname) AS tbl, count(DISTINCT p.oid)::int AS n
      FROM pg_catalog.pg_policy p
      JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_policy'::regclass AND d.objid = p.oid
     WHERE d.refclassid = 'pg_catalog.pg_proc'::regclass AND d.refobjid = ${fn}::regprocedure
       AND c.oid = ANY (${targets.map((x) => x.table)}::regclass[])
     GROUP BY 1
  `;
  return Object.fromEntries(rows.map((r) => [r.tbl, r.n]));
}

const UNDONE = new Error('undone');

async function runStep(tx: TransactionSql, target: Target, step: Step): Promise<StepOutcome> {
  const base = { target: target.table, step: step.name, kind: step.kind };
  let present: Present[] | null = null;
  try {
    const rows: Row[] = [];
    const counts: number[] = [];
    let ran = false;
    await tx.savepoint(async (sp) => {
      if (step.policyOnly) {
        // Undone with the savepoint, whether the statement succeeds or fails.
        await sp`RESET ROLE`;
        await sp`SET LOCAL session_replication_role = replica`;
        present = plain(await sp.unsafe(`
          SELECT ${target.orgOf ?? "to_jsonb(x)->>'org_id'"} AS "orgId", to_jsonb(x)->>'partner_id' AS "partnerId", count(*)::int AS n
            FROM ${target.table} x GROUP BY 1, 2 ORDER BY 1, 2`)) as unknown as Present[];
        await sp.unsafe(`SET LOCAL ROLE ${APP_ROLE}`);
      }
      for (const sql of [step.sql].flat()) {
        const r = await sp.unsafe(sql);
        rows.push(...plain(r as unknown as Row[]));
        // SET CONSTRAINTS reports no count.
        if (r.count !== null) counts.push(r.count);
      }
      ran = true;
      if (step.undo || step.policyOnly) throw UNDONE;
    }).catch((err: unknown) => { if (err !== UNDONE) throw err; });
    if (!ran) throw new Error(`no result for ${step.name}`);
    const rowCount = counts.length === 0 ? null : counts.reduce((a, b) => a + b, 0);
    return { ...base, rows, rowCount, counts, present, sqlstate: null, message: null };
  } catch (err) {
    if (!(err instanceof postgres.PostgresError)) throw err;
    return { ...base, rows: [], rowCount: null, counts: [], present, sqlstate: err.code, message: err.message };
  }
}

// The full state of every target, read as the owner with system scope
// elected for this read. The owner bypasses row security (asserted once per
// file), so the read is complete whatever the caller's settings were.
const WITNESS = 'witness';
async function readState(tx: TransactionSql): Promise<Record<string, Row[]>> {
  await tx`SELECT set_config('breeze.scope', 'system', true)`;
  const state: Record<string, Row[]> = {};
  for (const target of TARGETS) state[target.table] = await tableState(tx, target);
  state[WITNESS] = [...plain(await tx.unsafe(NETWORK_WITNESS)), ...plain(await tx.unsafe(SERVICE_WITNESS))];
  return state;
}

// Only a row-security refusal is an expected error. Any other SQLSTATE means
// the step failed for a reason that has nothing to do with the policies, and
// an identical failure in both runs would otherwise compare as equal.
function unexpectedErrors(
  name: ContextName, opts: RunOptions, steps: StepOutcome[], allowedStates: Map<string, string[]>,
): string[] {
  const run = `${name}, ${opts.convert ? 'statement-context form' : 'one-argument form'}${opts.control ? `, ${opts.control}` : ''}`;
  return steps
    .filter((s) => s.sqlstate !== null && s.sqlstate !== '42501' && !(allowedStates.get(`${s.target} ${s.step}`) ?? []).includes(s.sqlstate))
    .map((s) => `${run}: ${s.target} "${s.step}" ${s.sqlstate} ${s.message}`
      + (s.sqlstate === '25P02' ? ' (25P02 means a step ran in an aborted transaction: step isolation was lost)' : ''));
}

type Form = 'per_row' | 'per_statement';
interface RunOptions {
  convert: boolean;
  control?: Control;
  // A statement that makes one policy clause wrong.
  wrongClause?: string;
  // Bring this target alone to the form and run its script alone; all are seeded.
  only?: Target;
  // SECURITY DEFINER functions run as a role that row security applies to, as
  // on a server where the migration role is no superuser.
  definersUnderRls?: boolean;
  // Organization C was merged into B, which then reads C's elevation requests.
  mergedHistory?: boolean;
}

const DEFINER_ROLE = 'ppd_definer';
// The role and the new owners are rolled back with the run.
const DEFINERS_UNDER_RLS = `
  CREATE FUNCTION public.ppd_definer_probe() RETURNS int LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
    AS 'SELECT count(DISTINCT org_id)::int FROM public.sites';
  CREATE ROLE ${DEFINER_ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS;
  GRANT USAGE, CREATE ON SCHEMA public TO ${DEFINER_ROLE};
  GRANT ALL ON ALL TABLES IN SCHEMA public TO ${DEFINER_ROLE};
  GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${DEFINER_ROLE};
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${DEFINER_ROLE};
  DO $do$
  DECLARE f regprocedure;
  BEGIN
    FOR f IN SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p
              WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef AND p.prokind = 'f'
    LOOP EXECUTE format('ALTER FUNCTION %s OWNER TO ${DEFINER_ROLE}', f); END LOOP;
  END $do$;
`;

const ROLLED_BACK = new Error('rolled back');

async function runScript(name: ContextName, opts: RunOptions): Promise<RunResult> {
  const t = tenants;
  const form: Form = opts.convert ? 'per_statement' : 'per_row';
  let result: RunResult | undefined;
  const allowedStates = new Map<string, string[]>();
  const targets = opts.only ? [opts.only] : TARGETS;
  try {
    await owner.begin('isolation level read committed', async (tx) => {
      await tx`SELECT set_config('lock_timeout', '10s', true), set_config('statement_timeout', '60s', true)`;

      // Bring every target to the run's form, through per_row first: a table
      // may start in either form (the start-up pass converts some tables
      // before any test runs).
      for (const target of targets) {
        await tx`SELECT public.breeze_policy_predicates_set(${target.table}::regclass, 'per_row')`;
      }
      const changed: Record<string, number> = {};
      for (const target of targets) {
        const [row] = await tx<{ n: number }[]>`SELECT public.breeze_policy_predicates_set(${target.table}::regclass, ${form}) AS n`;
        changed[target.table] = row!.n;
      }
      if (opts.convert) {
        expect(changed).toEqual(Object.fromEntries(targets.map((x) => [x.table, x.policies])));
      }
      if (opts.control) await tx.unsafe(CONTROLS[opts.control]);
      if (opts.wrongClause) await tx.unsafe(opts.wrongClause);

      const all = Object.fromEntries(targets.map((x) => [x.table, x.policies]));
      expect({ one: await dependents(tx, ONE_ARG, targets), three: await dependents(tx, THREE_ARG, targets) })
        .toEqual(opts.convert ? { one: {}, three: all } : { one: all, three: {} });

      // A device write takes its organization's partner-export lock and an
      // organization write its partner's, and within one transaction those
      // locks must be taken partners first, each in ascending id order.
      // Taking them all up front makes every write's outcome independent of
      // the generated ids.
      await tx`SELECT public.breeze_partner_export_lock_partners_exclusive(${[t.partner1, t.partner2].sort()}::uuid[])`;
      await tx`SELECT public.breeze_partner_export_lock_orgs_under_exclusive_partners(
        ${[t.org.A, t.org.B, t.org.C].sort()}::uuid[], ${[t.partner1, t.partner2].sort()}::uuid[])`;
      for (const target of TARGETS) for (const s of target.seed(t)) await tx.unsafe(s);
      if (opts.mergedHistory) for (const s of SEED_MERGED_HISTORY(t)) await tx.unsafe(s);
      const initial = await readState(tx);
      if (opts.definersUnderRls) await tx.unsafe(DEFINERS_UNDER_RLS);

      await applyContext(tx, gucsFor(name, t));
      await tx.unsafe(`SET LOCAL ROLE ${APP_ROLE}`);
      const [caller] = await tx<{ role: string; scope: string; org_ids: string[] | null }[]>`
        SELECT current_user::text AS role, public.breeze_current_scope() AS scope,
               public.breeze_accessible_org_ids()::text[] AS org_ids
      `;
      expect(caller!.role).toBe(APP_ROLE);
      const definerSees = opts.definersUnderRls
        ? (await tx<{ n: number }[]>`SELECT public.ppd_definer_probe() AS n`)[0]!.n : null;

      const steps: StepOutcome[] = [];
      for (const target of targets) {
        for (const step of script(target, t)) {
          // A write a wrong clause lets through can still be refused by the
          // triggers and foreign keys behind it.
          const allowed = [...(step.allowed ?? []), ...(opts.wrongClause ? ['23503', '23514'] : [])];
          if (allowed.length > 0) allowedStates.set(`${target.table} ${step.name}`, allowed);
          steps.push(await runStep(tx, target, step));
        }
      }

      const [still] = await tx<{ role: string }[]>`SELECT current_user::text AS role`;
      expect(still!.role).toBe(APP_ROLE);
      await tx`RESET ROLE`;
      const state = await readState(tx);

      result = { caller: { role: caller!.role, scope: caller!.scope, orgIds: caller!.org_ids }, definerSees, steps, initial, state };
      throw ROLLED_BACK;
    });
  } catch (err) {
    if (err !== ROLLED_BACK) throw err;
  }
  if (!result) throw new Error('the run produced no result');
  const unexpected = unexpectedErrors(name, opts, result.steps, allowedStates);
  if (unexpected.length > 0) {
    throw new Error(`steps failed with a SQLSTATE other than 42501 or the step's allowed ones (25P02 must never appear):\n${unexpected.join('\n')}`);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Assertion helpers
// ---------------------------------------------------------------------------

function stepOf(run: RunResult, target: Target, name: string): StepOutcome {
  const s = run.steps.find((x) => x.target === target.table && x.step === name);
  if (!s) throw new Error(`no step ${name} on ${target.table}`);
  return s;
}

const isWrite = (s: StepOutcome) => s.kind !== 'read';

function tenantsSeen(run: RunResult, target: Target, step = 'read before'): Array<Tenant | 'other'> {
  return [...new Set(stepOf(run, target, step).rows.map((r) => target.tenantOf(r, tenants)))].sort();
}

function stateTenant(run: RunResult, target: Target, id: string): Tenant | 'other' | 'absent' {
  const row = run.state[target.table]!.find((r) => r[keyOf(target)] === id);
  return row ? target.tenantOf(row, tenants) : 'absent';
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('org-access policy forms on two tenants', () => {
  let baseline: CatalogState;
  let withFixtures: CatalogState;

  beforeAll(async () => {
    owner = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    await owner.unsafe(DROP_FIXTURES);
    await deleteFixtureLedgerRows();
    baseline = await catalogState(owner);
    await owner.unsafe(CREATE_FIXTURES);
    withFixtures = await catalogState(owner);

    // The owner's state reads are complete only if it bypasses row security;
    // the script means something only if breeze_app does not.
    const [ownerRole] = await owner<{ bypasses: boolean }[]>`
      SELECT (rolsuper OR rolbypassrls) AS bypasses FROM pg_catalog.pg_roles WHERE rolname = current_user
    `;
    expect(ownerRole!.bypasses).toBe(true);
    const [app] = await owner<{ super: boolean; bypass: boolean }[]>`
      SELECT rolsuper AS super, rolbypassrls AS bypass FROM pg_catalog.pg_roles WHERE rolname = ${APP_ROLE}
    `;
    expect(app).toEqual({ super: false, bypass: false });
    const owned = await owner<{ tbl: string }[]>`
      SELECT c.relname AS tbl FROM pg_catalog.pg_class c
       WHERE c.oid = ANY (${TARGETS.map((x) => x.table)}::regclass[])
         AND pg_catalog.pg_has_role(${APP_ROLE}::name, c.relowner, 'USAGE')
    `;
    expect(owned).toEqual([]);
  });

  // The shared setup truncates the tenant tables before every test, so the
  // committed tenant rows are created for each test.
  beforeEach(async () => {
    const partner1 = await createPartner();
    const partner2 = await createPartner();
    const orgA = await createOrganization({ partnerId: partner1.id });
    const orgB = await createOrganization({ partnerId: partner2.id });
    // Org C is in no caller's list: a write into it is refused for every
    // caller except system scope.
    const orgC = await createOrganization({ partnerId: partner2.id });
    const siteA = await createSite({ orgId: orgA.id });
    const siteB = await createSite({ orgId: orgB.id });
    const siteC = await createSite({ orgId: orgC.id });
    const deviceA = await createDevice({ orgId: orgA.id, siteId: siteA.id });
    const deviceB = await createDevice({ orgId: orgB.id, siteId: siteB.id });
    const deviceC = await createDevice({ orgId: orgC.id, siteId: siteC.id });
    tenants = {
      partner1: partner1.id,
      partner2: partner2.id,
      org: { A: orgA.id, B: orgB.id, C: orgC.id },
      site: { A: siteA.id, B: siteB.id, C: siteC.id },
      device: { A: deviceA.id, B: deviceB.id, C: deviceC.id },
    };
  });

  // Each run rolled back: no converted policy and no ledger row remains.
  afterEach(async () => {
    expect(await catalogState(owner)).toEqual(withFixtures);
  });

  async function deleteFixtureLedgerRows() {
    await owner.begin(async (tx) => {
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      await tx`
        DELETE FROM public.breeze_policy_predicate_ledger
         WHERE table_schema = 'public' AND table_name = ANY (${FIXTURE_NAMES}::text[])
      `;
    });
  }

  afterAll(async () => {
    const problems: string[] = [];
    const step = async (label: string, fn: () => Promise<unknown>) => {
      try { await fn(); } catch (err) { problems.push(`${label}: ${(err as Error).message}`); }
    };
    await step('drop fixture tables', () => owner.unsafe(DROP_FIXTURES));
    await step('delete fixture ledger rows', deleteFixtureLedgerRows);
    await step('delete tenant rows', () => cleanupDatabase());
    await step('the database is as this file found it', async () => {
      expect(await catalogState(owner)).toEqual(baseline);
      const [left] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM public.organizations
         WHERE id = ANY (${Object.values(tenants?.org ?? {})}::uuid[])
      `;
      expect(left!.n).toBe(0);
    });
    await owner.end();
    if (problems.length > 0) throw new Error(`cleanup failed:\n${problems.join('\n')}`);
  });

  it.each(CONTEXTS)('reads and writes are identical in both policy forms for %s', async (ctx) => {
    const oldRun = await runScript(ctx, { convert: false });
    const newRun = await runScript(ctx, { convert: true });
    expect(newRun).toEqual(oldRun);
  });

  it('the comparison detects a policy that ignores the caller context', async () => {
    const oldRun = await runScript('org A', { convert: false });
    const wrongRun = await runScript('org A', { convert: true, control: 'wrong ppd_direct policy' });
    expect(wrongRun).not.toEqual(oldRun);

    // The difference is confined to the table with the wrong policy.
    const differing = oldRun.steps
      .filter((s, i) => JSON.stringify(s) !== JSON.stringify(wrongRun.steps[i]))
      .map((s) => s.target);
    expect([...new Set(differing)]).toEqual([PPD_DIRECT.table]);
    for (const target of TARGETS.filter((x) => x !== PPD_DIRECT)) {
      expect(wrongRun.state[target.table], target.table).toEqual(oldRun.state[target.table]);
    }

    // Visible rows differ: the wrong policy shows org B's rows to org A.
    expect(tenantsSeen(oldRun, PPD_DIRECT)).toEqual(['A']);
    expect(tenantsSeen(wrongRun, PPD_DIRECT)).toEqual(['A', 'B']);
    // A write outcome differs: the insert into org B is refused, then allowed.
    expect(stepOf(oldRun, PPD_DIRECT, 'insert B').sqlstate).toBe('42501');
    expect(stepOf(wrongRun, PPD_DIRECT, 'insert B')).toMatchObject({ sqlstate: null, rowCount: 1 });
  });

  it.each([
    ['device_custom_field_values', CUSTOM_FIELD_VALUES],
    ['device_patches', DEVICE_PATCHES],
    ['organizations', ORGANIZATIONS],
  ] as const)('the comparison detects a wrong %s policy', async (name, target) => {
    const oldRun = await runScript('org A', { convert: false });
    const wrongRun = await runScript('org A', { convert: true, control: `wrong ${name} policy` });
    expect(wrongRun).not.toEqual(oldRun);
    // The wrong policy shows the other organizations' rows to org A and lets it insert into org B.
    expect(tenantsSeen(oldRun, target)).toEqual(['A']);
    expect(tenantsSeen(wrongRun, target)).toEqual(target === ORGANIZATIONS ? ['A', 'B', 'C'] : ['A', 'B']);
    expect(stepOf(oldRun, target, 'insert B').sqlstate).toBe('42501');
    expect(stepOf(wrongRun, target, 'insert B').sqlstate).toBeNull();
  });

  it.each([
    ['select USING', 'read before'],
    ['insert WITH CHECK', 'insert B reading no column'],
    ['update USING', 'multi-row update reading no column'],
    ['update WITH CHECK', 'multi-row move to B reading no column'],
    ['delete USING', 'multi-row delete reading no column'],
  ] as const)('the comparison detects a wrong device_patches %s on its own', async (clause, step) => {
    const oldRun = await runScript('org A', { convert: false });
    const wrongRun = await runScript('org A', { convert: true, control: `wrong device_patches ${clause}` });
    expect(stepOf(wrongRun, DEVICE_PATCHES, step)).not.toEqual(stepOf(oldRun, DEVICE_PATCHES, step));
    const differing = oldRun.steps
      .filter((x, i) => JSON.stringify(x) !== JSON.stringify(wrongRun.steps[i]))
      .map((x) => x.target);
    expect([...new Set(differing)]).toEqual([DEVICE_PATCHES.table]);
  });

  it('device_patches: statements that read no column reach exactly the caller\'s own rows', async () => {
    const outcomes = async (ctx: ContextName) => {
      const run = await runScript(ctx, { convert: false });
      const left = (k: Tenant) => run.state[DEVICE_PATCHES.table]!.filter((r) => DEVICE_PATCHES.tenantOf(r, tenants) === k).length;
      const at = (name: string) => { const x = stepOf(run, DEVICE_PATCHES, `${name} reading no column`); return x.sqlstate ?? x.rowCount; };
      return {
        rows: { A: left('A'), B: left('B'), C: left('C') },
        insertA: at('insert A'), insertB: at('insert B'), update: at('multi-row update'),
        move: at('multi-row move to B'), remove: at('multi-row delete'),
      };
    };
    const orgA = await outcomes('org A');
    expect(orgA).toMatchObject({ insertA: 1, insertB: '42501', update: orgA.rows.A, move: '42501', remove: orgA.rows.A });
    expect(orgA.rows.A).toBeGreaterThan(1);
    expect(orgA.rows.B).toBeGreaterThan(1);
    const orgB = await outcomes('org B');
    expect(orgB).toMatchObject({ insertA: '42501', insertB: 1, update: orgB.rows.B, move: orgB.rows.B, remove: orgB.rows.B });
    const both = await outcomes('partner list {A,B}');
    const bothRows = both.rows.A + both.rows.B;
    expect(both).toMatchObject({ insertA: 1, insertB: 1, update: bothRows, move: bothRows, remove: bothRows });
    expect(await outcomes('scope none')).toMatchObject({ insertA: '42501', insertB: '42501', update: 0, move: 0, remove: 0 });
    const system = await outcomes('system');
    expect(system.rows.C).toBe(1);
    const all = system.rows.A + system.rows.B + system.rows.C;
    expect(system).toMatchObject({ insertA: 1, insertB: 1, update: all, move: all, remove: all });
  });

  it('device_patches: a device moved to another organization takes its patch rows along, a refused move does not', async () => {
    const after = async (ctx: ContextName) => {
      const run = await runScript(ctx, { convert: true });
      return {
        moveA: stepOf(run, DEVICES, 'move A row to B').sqlstate ?? stepOf(run, DEVICES, 'move A row to B').rowCount,
        moveB: stepOf(run, DEVICES, 'move B row to A').sqlstate ?? stepOf(run, DEVICES, 'move B row to A').rowCount,
        patchA: stateTenant(run, DEVICE_PATCHES, MOVED_DEVICE_PATCH.A),
        patchB: stateTenant(run, DEVICE_PATCHES, MOVED_DEVICE_PATCH.B),
      };
    };
    expect(await after('partner list {A,B}')).toEqual({ moveA: 1, moveB: 1, patchA: 'B', patchB: 'A' });
    expect(await after('system')).toEqual({ moveA: 1, moveB: 1, patchA: 'B', patchB: 'A' });
    expect(await after('org A')).toEqual({ moveA: '42501', moveB: 0, patchA: 'A', patchB: 'B' });
  });

  it('organizations: each caller reads, inserts, updates, re-keys and deletes exactly its own rows', async () => {
    const outcomes = async (ctx: ContextName) => {
      const run = await runScript(ctx, { convert: false });
      // Every 42501 here is row security's refusal, not a trigger's.
      for (const x of run.steps.filter((y) => y.target === ORGANIZATIONS.table && y.sqlstate === '42501')) {
        expect(x.message, x.step).toMatch(/row-level security policy/);
      }
      return {
        seen: tenantsSeen(run, ORGANIZATIONS),
        steps: Object.fromEntries(run.steps.filter((x) => x.target === ORGANIZATIONS.table && isWrite(x))
          .map((x) => [x.step, x.sqlstate ?? x.rowCount])),
      };
    };
    expect(await outcomes('org A')).toEqual({
      seen: ['A'],
      steps: {
        'insert A': 0, 'insert B': '42501', 'insert C': '42501', 'insert a new organization': '42501',
        'multi-row insert of A and B': '42501', 'multi-row update of every visible row': 1,
        'update A row in place': 1, 'update B row in place': 0, 'update C row in place': 0,
        'move A row to a new id': '42501', 'move B row to a new id': 0, 'move A row to B': '42501',
        'delete A row': '23503', 'delete B row': 0,
      },
    });
    expect(await outcomes('partner list {A,B}')).toEqual({
      seen: ['A', 'B'],
      steps: {
        'insert A': 0, 'insert B': 0, 'insert C': '42501', 'insert a new organization': '42501',
        'multi-row insert of A and B': 0, 'multi-row update of every visible row': 2,
        'update A row in place': 1, 'update B row in place': 1, 'update C row in place': 0,
        'move A row to a new id': '42501', 'move B row to a new id': '42501', 'move A row to B': '23505',
        'delete A row': '23503', 'delete B row': '23503',
      },
    });
    expect(await outcomes('system')).toEqual({
      seen: ['A', 'B', 'C'],
      steps: {
        'insert A': 0, 'insert B': 0, 'insert C': 0, 'insert a new organization': 1,
        'multi-row insert of A and B': 0, 'multi-row update of every visible row': 4,
        'update A row in place': 1, 'update B row in place': 1, 'update C row in place': 1,
        'move A row to a new id': '23503', 'move B row to a new id': '23503', 'move A row to B': '23505',
        'delete A row': '23503', 'delete B row': '23503',
      },
    });
  });

  it.each(PARTIAL)('the script both refuses and allows for %s', async (ctx) => {
    const run = await runScript(ctx, { convert: false });
    expect(run.steps.some((s) => isWrite(s) && s.sqlstate === '42501')).toBe(true);
    expect(run.steps.some((s) => isWrite(s) && (s.rowCount ?? 0) > 0)).toBe(true);
    expect(run.steps.some((s) => s.kind === 'read' && s.rows.length > 0)).toBe(true);
    for (const target of TARGETS) {
      expect(stepOf(run, target, 'insert C').sqlstate, target.table).toBe('42501');
    }
  });

  it.each(REFUSE_ALL)('%s sees no organization row and every write of one is refused', async (ctx) => {
    const run = await runScript(ctx, { convert: false });
    const described = new Map<string, Step>(TARGETS.flatMap((x) => script(x, tenants).map((s) => [`${x.table} ${s.name}`, s] as const)));
    // Partner-wide monitors are governed by the partner list and are asserted
    // in their own test below.
    const partnerRemains = ctx !== 'scope none';
    expect(run.caller).toEqual({ role: APP_ROLE, scope: partnerRemains ? 'partner' : 'none', orgIds: [] });
    for (const s of run.steps) {
      const label = `${s.target} ${s.step}`;
      const step = described.get(label)!;
      if (partnerRemains && step.partnerWide) continue;
      if (s.kind === 'read') {
        expect({ sqlstate: s.sqlstate, rows: s.rows }, label).toEqual({ sqlstate: null, rows: [] });
      } else if (s.kind === 'insert' || s.kind === 'upsert') {
        expect(s.sqlstate, label).toBe(step.allowed?.[0] ?? '42501');
      } else {
        // Row security refuses an update or delete by matching no row.
        expect({ sqlstate: s.sqlstate, rowCount: s.rowCount }, label).toEqual({ sqlstate: null, rowCount: 0 });
      }
    }
    // Nothing changed: every column of every row is as seeded.
    const ownedByOrg = (state: Record<string, Row[]>) => ({
      ...state, [NETWORK_MONITORS.table]: state[NETWORK_MONITORS.table]!.filter((r) => r.org_id !== null),
    });
    expect(partnerRemains ? ownedByOrg(run.state) : run.state).toEqual(partnerRemains ? ownedByOrg(run.initial) : run.initial);
  });

  it('the one-argument form isolates org A from org B on every target', async () => {
    const run = await runScript('org A', { convert: false });
    expect(run.caller).toEqual({ role: APP_ROLE, scope: 'organization', orgIds: [tenants.org.A] });
    for (const target of GENERIC_TARGETS) {
      const at = (step: string) => stepOf(run, target, step);
      expect(tenantsSeen(run, target), target.table).toEqual(['A']);
      expect(tenantsSeen(run, target, 'read after'), target.table).toEqual(['A']);
      expect(at('insert A'), target.table).toMatchObject({ sqlstate: null, rowCount: 1 });
      expect(at('insert B').sqlstate, target.table).toBe('42501');
      expect(at('move A row to B').sqlstate, target.table).toBe('42501');
      expect(stateTenant(run, target, idOf(target, tenants, 'A', 'move')), target.table).toBe('A');
      expect(at('move B row to A'), target.table).toMatchObject({ sqlstate: null, rowCount: 0 });
      expect(at('update A row in place'), target.table).toMatchObject({ sqlstate: null, rowCount: 1 });
      expect(at('update B row in place'), target.table).toMatchObject({ sqlstate: null, rowCount: 0 });
      expect(at('delete A row'), target.table).toMatchObject({ sqlstate: null, rowCount: 1 });
      expect(stateTenant(run, target, idOf(target, tenants, 'A', 'delete')), target.table).toBe('absent');
      expect(at('delete B row'), target.table).toMatchObject({ sqlstate: null, rowCount: 0 });
      expect(stateTenant(run, target, idOf(target, tenants, 'B', 'delete')), target.table).toBe('B');
    }
  });

  it('system scope sees every row and every write succeeds on every target', async () => {
    const run = await runScript('system', { convert: false });
    for (const target of GENERIC_TARGETS) {
      // Org C has its factory device and site, one seeded discovery profile and one elevation request.
      const withC = [DEVICES, SITES, DISCOVERY_PROFILES, ELEVATION_REQUESTS].includes(target);
      expect(tenantsSeen(run, target), target.table).toEqual(withC ? ['A', 'B', 'C'] : ['A', 'B']);
    }
    const generic = new Set(GENERIC_TARGETS.map((x) => x.table));
    const multi = (x: StepOutcome) => x.step.startsWith('multi-row ');
    for (const s of run.steps.filter((x) => isWrite(x) && multi(x) && generic.has(x.target))) {
      expect(s.sqlstate, `${s.target} ${s.step}`).toBeNull();
      expect(s.rowCount, `${s.target} ${s.step}`).toBeGreaterThan(1);
    }
    for (const s of run.steps.filter((x) => isWrite(x) && !multi(x) && generic.has(x.target))) {
      expect({ sqlstate: s.sqlstate, rowCount: s.rowCount }, `${s.target} ${s.step}`).toEqual({ sqlstate: null, rowCount: 1 });
    }
  });

  it('a caller holding both organizations sees and writes both on every target', async () => {
    const run = await runScript('partner list {A,B}', { convert: false });
    for (const target of GENERIC_TARGETS) {
      expect(tenantsSeen(run, target), target.table).toEqual(['A', 'B']);
      expect(stepOf(run, target, 'insert B'), target.table).toMatchObject({ sqlstate: null, rowCount: 1 });
      expect(stepOf(run, target, 'update B row in place'), target.table).toMatchObject({ sqlstate: null, rowCount: 1 });
    }
  });

  it('the restrictive policy refuses what it forbids', async () => {
    const orgA = await runScript('org A', { convert: false });
    expect(stepOf(orgA, PPD_RESTRICTIVE, 'read before').rows.map((r) => r.id)).not.toContain(RESTRICTED);
    expect(stepOf(orgA, PPD_RESTRICTIVE, 'insert A row owned by B').sqlstate).toBe('42501');
    expect(stepOf(orgA, PPD_RESTRICTIVE, 'update restricted row in place')).toMatchObject({ sqlstate: null, rowCount: 0 });
    expect(stepOf(orgA, PPD_RESTRICTIVE, 'delete restricted row')).toMatchObject({ sqlstate: null, rowCount: 0 });

    const both = await runScript('partner list {A,B}', { convert: false });
    expect(stepOf(both, PPD_RESTRICTIVE, 'read before').rows.map((r) => r.id)).toContain(RESTRICTED);
    expect(stepOf(both, PPD_RESTRICTIVE, 'insert A row owned by B')).toMatchObject({ sqlstate: null, rowCount: 1 });
    expect(stepOf(both, PPD_RESTRICTIVE, 'update restricted row in place')).toMatchObject({ sqlstate: null, rowCount: 1 });
  });

  it.each([
    ['ppd_upsert', PPD_UPSERT],
    ['device_patches', DEVICE_PATCHES],
    // Its key holds org_id, so no upsert with A values can meet a B row.
    ['discovered_assets', DISCOVERED_ASSETS],
    ['device_hardware', DEVICE_HARDWARE],
    ['security_status', SECURITY_STATUS],
    ['device_reliability', DEVICE_RELIABILITY],
    ['device_patch_compliance', DEVICE_PATCH_COMPLIANCE],
    ['device_software_inventory_state', SOFTWARE_INVENTORY_STATE],
  ] as const)('%s: an upsert onto a row the caller cannot see is refused', async (_name, target) => {
    const run = await runScript('org A', { convert: false });
    expect(stepOf(run, target, 'upsert onto own A row')).toMatchObject({ sqlstate: null, rowCount: 1 });
    expect(stepOf(run, target, 'upsert new A key')).toMatchObject({ sqlstate: null, rowCount: 1 });
    if (target !== DISCOVERED_ASSETS) expect(stepOf(run, target, 'upsert with A values onto B row').sqlstate).toBe('42501');
    expect(stepOf(run, target, 'upsert with B values onto B row').sqlstate).toBe('42501');
    expect(stepOf(run, target, 'upsert moving A row to B').sqlstate).toBe('42501');
    expect(stepOf(run, target, 'upsert new B key').sqlstate).toBe('42501');
  });

  it.each(CLAUSE_CONTROLS)('the comparison detects each wrong clause of $name on its own', async ({ target, controls }) => {
    const oldRun = await runScript('org A', { convert: false, only: target });
    for (const { clause, install, step, outcome } of controls) {
      const wrongRun = await runScript('org A', { convert: true, wrongClause: install, only: target });
      const right = stepOf(oldRun, target, step);
      const wrong = stepOf(wrongRun, target, step);
      if (outcome === 'others too') {
        const own = new Set(right.rows.map((r) => r[keyOf(target)]));
        const others = wrong.rows.filter((r) => !own.has(r[keyOf(target)]));
        expect(own.size, clause).toBeGreaterThan(0);
        expect(others.length, clause).toBeGreaterThan(0);
        expect(others.every((r) => ['B', 'C'].includes(target.tenantOf(r, tenants))
          || r.partner_id === tenants.partner2), clause).toBe(true);
        continue;
      }
      const reached = (rows: Present[]) => rows.reduce((n, p) => n + p.n, 0);
      const ownRows = right.present!.filter((p) => p.orgId === tenants.org.A);
      const refusedBefore = step.startsWith('insert') || outcome === 'own rows';
      expect(right.sqlstate ?? right.rowCount, clause).toBe(refusedBefore ? '42501' : reached(ownRows));
      expect(wrong.sqlstate ?? wrong.rowCount, clause).toBe({
        inserted: 1,
        refused: '42501',
        'own rows': reached(wrong.present!.filter((p) => p.orgId === tenants.org.A)),
        'every row': reached(wrong.present!),
      }[outcome]);
      expect(reached(wrong.present!), clause).toBeGreaterThan(reached(ownRows));
      if (outcome === 'refused') expect(wrong.message, clause).toMatch(/row-level security policy/);
    }
  }, 120_000);

  it('network asset, alert, ticket, device vulnerability, device detail, security and backup tables: statements that read no column reach exactly the caller\'s own rows', async () => {
    const at = (run: RunResult, target: Target, name: string) => {
      const x = stepOf(run, target, `${name} reading no column`);
      return x.sqlstate ?? x.rowCount;
    };
    for (const [ctx, orgs, partners] of [
      ['org A', ['A'], []], ['org B', ['B'], []], ['partner list {A}', ['A'], ['partner1']],
      ['two partners {A,B}', ['A', 'B'], ['partner1', 'partner2']], ['scope none', [], []], ['malformed list', [], ['partner1']],
      ['partner empty list', [], ['partner1']],
      ['system', ['A', 'B', 'C'], ['partner1', 'partner2']],
    ] as Array<[ContextName, Tenant[], Array<'partner1' | 'partner2'>]>) {
      const run = await runScript(ctx, { convert: false });
      for (const target of [...NETWORK_TARGETS, ...SERVICE_TARGETS, ...DEVICE_TARGETS, ...SECURITY_TARGETS]) {
        const label = `${ctx} ${target.table}`;
        // The caller's rows, as the owner counts them just before the step.
        const ids = [...orgs.map((k) => tenants.org[k]), ...partners.map((p) => tenants[p])];
        const { present } = stepOf(run, target, 'multi-row update reading no column');
        const own = present!.filter((p) => ids.includes((p.orgId ?? p.partnerId)!)).reduce((n, p) => n + p.n, 0);
        if (orgs.length > 0 || (partners.length > 0 && target === NETWORK_MONITORS)) expect(own, label).toBeGreaterThan(1);
        else expect(own, label).toBe(0);
        expect({
          insertA: at(run, target, 'insert A'), insertB: at(run, target, 'insert B'), update: at(run, target, 'multi-row update'),
          move: at(run, target, 'multi-row move to B'), remove: at(run, target, 'multi-row delete'),
        }, label).toEqual({
          insertA: orgs.includes('A') ? 1 : '42501', insertB: orgs.includes('B') ? 1 : '42501', update: own,
          move: own === 0 || orgs.includes('B') ? own : '42501', remove: own,
        });
      }
    }
  }, 120_000);

  it('network_monitors: each caller reads and writes the partner-wide rows of its own partner', async () => {
    const outcomes = async (ctx: ContextName) => {
      const run = await runScript(ctx, { convert: true });
      const at = (name: string) => { const x = stepOf(run, NETWORK_MONITORS, name); return x.sqlstate ?? x.rowCount; };
      const partnersSeen = new Set(stepOf(run, NETWORK_MONITORS, 'read every row').rows.map((r) => r.partner_id).filter((p) => p !== null));
      return {
        seen: [partnersSeen.has(tenants.partner1), partnersSeen.has(tenants.partner2)],
        insert: [at('insert partner 1 row'), at('insert partner 2 row')],
        update: [at('update partner 1 row'), at('update partner 2 row')],
        checkResult: [at('check result on partner 1 row'), at('check result on partner 2 row')],
        remove: [at('delete partner 1 row'), at('delete partner 2 row')],
        toOrgA: at('hand partner 1 row to org A'),
        fromOrgA: at('hand org A row to partner 1'),
        toPartner2: at('hand partner 1 row to partner 2'),
      };
    };
    const none = { insert: ['42501', '42501'], update: [0, 0], checkResult: [0, 0], remove: [0, 0], toOrgA: 0, fromOrgA: 0, toPartner2: 0 };
    const all = { seen: [true, true], insert: [1, 1], update: [1, 1], checkResult: [1, 1], remove: [1, 1], toOrgA: 1, fromOrgA: 1, toPartner2: 1 };
    const partner1 = { seen: [true, false], insert: [1, '42501'], update: [1, 0], checkResult: [1, 0], remove: [1, 0], toOrgA: 1, fromOrgA: 1, toPartner2: '42501' };
    const expected: Record<ContextName, unknown> = {
      system: all,
      'two partners {A,B}': all,
      'partner list {A}': partner1,
      'partner list {A,B}': partner1,
      'partner 2 list {B}': { ...none, seen: [false, true], insert: ['42501', 1], update: [0, 1], checkResult: [0, 1], remove: [0, 1] },
      // An organization's caller reads its partner's rows and writes none.
      'org A': { ...none, seen: [true, false], fromOrgA: '42501' },
      'org B': { ...none, seen: [false, true] },
      'scope none': { ...none, seen: [false, false] },
      'malformed list': { ...partner1, toOrgA: '42501', fromOrgA: 0 },
      'partner empty list': { ...partner1, toOrgA: '42501', fromOrgA: 0 },
    };
    const actual: Partial<Record<ContextName, unknown>> = {};
    for (const ctx of CONTEXTS) actual[ctx] = await outcomes(ctx);
    expect(actual).toEqual(expected);
  }, 120_000);

  it('an organization merge moves one row of all six network asset tables, a refused one moves none', async () => {
    const after = async (ctx: ContextName) => {
      const run = await runScript(ctx, { convert: true });
      const s = stepOf(run, NETWORK_MONITORS, 'multi-row organization merge of A rows into B');
      // The statements of the six tables, in the order of MERGED.
      return { sqlstate: s.sqlstate, message: s.message, moved: s.counts.slice(0, NETWORK_TARGETS.length), owners: NETWORK_TARGETS.map((x) => stateTenant(run, x, MERGED[x.table as keyof typeof MERGED])) };
    };
    const all = (k: Tenant) => NETWORK_TARGETS.map(() => k);
    // Sites, profiles, jobs, assets (moved by the site's foreign key), SNMP devices, monitors.
    const merged = { sqlstate: null, message: null, moved: [1, 1, 1, 0, 1, 1], owners: all('B') };
    expect(await after('system')).toEqual(merged);
    expect(await after('partner list {A,B}')).toEqual(merged);
    expect(await after('org A')).toEqual({
      sqlstate: '42501', message: 'new row violates row-level security policy for table "sites"', moved: [], owners: all('A'),
    });
    expect(await after('org B')).toEqual({ sqlstate: null, message: null, moved: [0, 0, 0, 0, 0, 0], owners: all('A') });
  });

  it('discovered_assets: the triggers of a site move and a delete write the monitor, the topology and the audit log', async () => {
    const run = await runScript('org A', { convert: true });
    const monitor = (id: string) => run.state[NETWORK_MONITORS.table]!.find((r) => r.id === id)!;
    const witness = (state: Record<string, Row[]>, kind: string, ...ids: string[]) =>
      state[WITNESS]!.filter((r) => r.kind === kind && ids.every((id) => String(r.row).includes(id))).length;
    const armed = (state: Record<string, Row[]>, asset: string) => {
      const row = state[WITNESS]!.find((r) => r.kind === 'topology_monitoring_policies' && String(r.row).includes(MONITORING_POLICY(asset)))!;
      const [, , , enabled, , reason] = JSON.parse(String(row.row)) as unknown[];
      return { enabled, blocked: reason !== null };
    };
    // Own asset: moved, detached from its topology node, monitor attached again.
    expect(run.state[DISCOVERED_ASSETS.table]!.find((r) => r.id === MOVED_ASSET('A'))!.site_id).toBe(SITES.id('A', 'keep'));
    expect(monitor(MOVED_ASSET_MONITOR('A'))).toMatchObject({ asset_id: MOVED_ASSET('A'), site_id: SITES.id('A', 'keep'), is_active: true });
    // Own asset deleted: its monitor is switched off.
    expect(monitor(DROPPED_ASSET_MONITOR('A'))).toMatchObject({ asset_id: null, is_active: false });
    for (const asset of [MOVED_ASSET('A'), DROPPED_ASSET('A')]) {
      expect(witness(run.initial, 'topology_node_bindings', asset), asset).toBe(1);
      expect(witness(run.state, 'topology_node_bindings', asset), asset).toBe(0);
      expect(witness(run.state, 'audit_logs', asset), asset).toBe(1);
      // The monitoring policy of the asset's monitor is disarmed and unbound.
      expect(armed(run.initial, asset), asset).toEqual({ enabled: true, blocked: false });
      expect(armed(run.state, asset), asset).toEqual({ enabled: false, blocked: true });
      expect(witness(run.initial, 'topology_monitor_bindings', MONITORING_POLICY(asset)), asset).toBe(1);
      expect(witness(run.state, 'topology_monitor_bindings', MONITORING_POLICY(asset)), asset).toBe(0);
      expect(witness(run.state, 'topology_change_outbox', asset), asset).toBeGreaterThan(witness(run.initial, 'topology_change_outbox', asset));
    }
    // The other organization's assets, monitors and bindings are as seeded.
    for (const asset of [MOVED_ASSET('B'), DROPPED_ASSET('B')]) {
      expect(witness(run.state, 'topology_node_bindings', asset), asset).toBe(1);
      expect(witness(run.state, 'audit_logs', asset), asset).toBe(0);
      expect(armed(run.state, asset), asset).toEqual({ enabled: true, blocked: false });
      expect(witness(run.state, 'topology_monitor_bindings', MONITORING_POLICY(asset)), asset).toBe(1);
    }
    expect(monitor(MOVED_ASSET_MONITOR('B'))).toMatchObject({ asset_id: MOVED_ASSET('B'), site_id: tenants.site.B, is_active: true });
    expect(monitor(DROPPED_ASSET_MONITOR('B'))).toMatchObject({ asset_id: DROPPED_ASSET('B'), is_active: true });
  });

  it('tables whose policies read snmp_devices, network_monitors, alerts or tickets follow the parent row in both forms', async () => {
    for (const convert of [false, true]) {
      const run = await runScript('org A', { convert });
      for (const [target, what, read] of [
        [NETWORK_TARGETS[4]!, 'threshold on the %s device', 'read alert thresholds'],
        [NETWORK_MONITORS, 'rule on the %s monitor', 'read alert rules'],
        [ALERTS, 'notification on the %s alert', 'read notifications'],
        [TICKETS, 'comment on the %s ticket', 'read comments'],
      ] as const) {
        const at = (verb: string, k: Tenant) => { const x = stepOf(run, target, `${verb} a ${what.replace('%s', k)}`); return x.sqlstate ?? x.rowCount; };
        expect(stepOf(run, target, read).rows, read).toHaveLength(2);
        expect([at('insert', 'A'), at('update', 'A'), at('delete', 'A')], what).toEqual([1, 1, 1]);
        expect([at('insert', 'B'), at('update', 'B'), at('delete', 'B')], what).toEqual(['42501', 0, 0]);
      }
    }
  });

  it('alerts, tickets and device vulnerabilities follow a device moved to another organization, and a deleted ticket is unlinked', async () => {
    const owners = (run: RunResult) => SERVICE_TARGETS.map((x) =>
      stateTenant(run, x, ON_MOVED_DEVICE[x.table as keyof typeof ON_MOVED_DEVICE]('A')));
    const linked = (state: Record<string, Row[]>, k: Tenant) =>
      state[DEVICE_VULNERABILITIES.table]!.find((r) => r.id === LINKED_FINDING(k))!.ticket_id !== null;
    const both = await runScript('partner list {A,B}', { convert: true });
    expect([linked(both.initial, 'A'), linked(both.initial, 'B')]).toEqual([true, true]);
    expect(owners(both)).toEqual(['B', 'B', 'B']);
    expect([linked(both.state, 'A'), linked(both.state, 'B')]).toEqual([false, false]);
    const orgA = await runScript('org A', { convert: true });
    expect(owners(orgA)).toEqual(['A', 'A', 'A']);
    expect([linked(orgA.state, 'A'), linked(orgA.state, 'B')]).toEqual([false, true]);
  });

  it('the rows of a device moved to another organization follow it, its group membership ends, and a refused move changes nothing', async () => {
    const owners = (run: RunResult) => Object.fromEntries(DEVICE_TARGETS.map((x) => [x.table, stateTenant(run, x, onMovedDevice(x, 'A'))]));
    const all = (k: Tenant) => Object.fromEntries(DEVICE_TARGETS.map((x) => [x.table, k]));
    for (const convert of [false, true]) {
      expect(owners(await runScript('partner list {A,B}', { convert }))).toEqual({ ...all('B'), 'public.device_group_memberships': 'absent' });
      expect(owners(await runScript('org A', { convert }))).toEqual(all('A'));
    }
  });

  it('the security and backup rows of a moved device follow it, except its agent runs and elevation requests', async () => {
    const at = (run: RunResult) => Object.fromEntries(SECURITY_TARGETS.filter((x) => x !== AUTOMATION_POLICY_COMPLIANCE)
      .map((x) => [x.table, stateTenant(run, x, onMovedDevice(x, 'A'))]));
    const all = (k: Tenant) => Object.fromEntries(SECURITY_TARGETS.filter((x) => x !== AUTOMATION_POLICY_COMPLIANCE).map((x) => [x.table, k]));
    for (const convert of [false, true]) {
      expect(at(await runScript('partner list {A,B}', { convert })))
        .toEqual({ ...all('B'), [AI_AGENT_RUNS.table]: 'A', [ELEVATION_REQUESTS.table]: 'A' });
      expect(at(await runScript('org A', { convert }))).toEqual(all('A'));
    }
  });

  it('an organization merge takes the security and backup rows along in both forms, a refused one takes none', async () => {
    const merge = async (ctx: ContextName, convert: boolean) => {
      const s = stepOf(await runScript(ctx, { convert }), SOFTWARE_INVENTORY_STATE, MERGE_STEP);
      return s.sqlstate ?? Object.fromEntries(s.rows.filter((r) => r.tbl).map((r) => [r.tbl,
        r.org_id === tenants.org.A ? 'A' : r.org_id === tenants.org.B ? 'B' : r.org_id]));
    };
    const all = (k: Tenant) => Object.fromEntries(SECURITY_TARGETS.map((x) => [x.table, k]));
    for (const convert of [false, true]) {
      // Agent runs stay with the merged organization.
      for (const ctx of ['system', 'partner list {A,B}'] as const) expect(await merge(ctx, convert), ctx).toEqual({ ...all('B'), [AI_AGENT_RUNS.table]: 'A' });
      expect(await merge('org A', convert)).toBe('42501');
      expect(await merge('org B', convert)).toEqual({});
    }
  });

  it('elevation_requests: the surviving organization of a merge reads the merged one\'s requests and writes none of them, in both forms', async () => {
    const C_ROW = ELEVATION_REQUESTS.id('C', 'keep');
    for (const [ctx, sees] of [
      ['org B', true], ['partner 2 list {B}', true], ['two partners {A,B}', true], ['partner list {A,B}', true],
      ['org A', false], ['partner list {A}', false], ['scope none', false], ['malformed list', false], ['partner empty list', false],
    ] as Array<[ContextName, boolean]>) {
      const oldRun = await runScript(ctx, { convert: false, mergedHistory: true, only: ELEVATION_REQUESTS });
      const newRun = await runScript(ctx, { convert: true, mergedHistory: true, only: ELEVATION_REQUESTS });
      expect(newRun, ctx).toEqual(oldRun);
      const at = (name: string) => stepOf(newRun, ELEVATION_REQUESTS, name);
      expect(at('read before').rows.some((r) => r.id === C_ROW), ctx).toBe(sees);
      for (const name of ['update C row in place', 'delete C row']) expect(at(name), `${ctx} ${name}`).toMatchObject({ sqlstate: null, rowCount: 0 });
      expect(newRun.state[ELEVATION_REQUESTS.table]!.find((r) => r.id === C_ROW), ctx)
        .toEqual(newRun.initial[ELEVATION_REQUESTS.table]!.find((r) => r.id === C_ROW));
    }
  }, 120_000);

  it('automation_policy_compliance: a row is visible and writable exactly while its device is in the caller\'s organizations', async () => {
    const steps = ['read the moved devices\' rows', 'multi-row update the moved devices\' rows'];
    const reached = async (ctx: ContextName, convert: boolean) => {
      const run = await runScript(ctx, { convert });
      return steps.map((x) => stepOf(run, AUTOMATION_POLICY_COMPLIANCE, x).rows.map((r) => r.config_item_name));
    };
    for (const convert of [false, true]) {
      // Each of these callers moved the A device to B and the B device to A, or was refused.
      for (const ctx of ['system', 'partner list {A,B}'] as const) {
        expect(await reached(ctx, convert), ctx).toEqual(steps.map(() => ['A on moved device', 'B on moved device']));
      }
      expect(await reached('org A', convert)).toEqual(steps.map(() => ['A on moved device']));
      expect(await reached('org B', convert)).toEqual(steps.map(() => ['B on moved device']));
      expect(await reached('scope none', convert)).toEqual(steps.map(() => []));
    }
  });

  it('SECURITY DEFINER functions subject to row security give the same outcome in both forms', async () => {
    for (const [ctx, sees] of [['org A', 1], ['partner list {A,B}', 2], ['system', 3]] as Array<[ContextName, number]>) {
      const oldRun = await runScript(ctx, { convert: false, definersUnderRls: true });
      const newRun = await runScript(ctx, { convert: true, definersUnderRls: true });
      expect(newRun, ctx).toEqual(oldRun);
      // Row security applies to the functions: they see the caller's sites only.
      expect(newRun.definerSees, ctx).toBe(sees);
      // Under system scope row security hides nothing from them, so the run
      // is the ordinary one: the role change itself breaks no function.
      if (ctx === 'system') expect({ ...newRun, definerSees: null }).toEqual(await runScript(ctx, { convert: true }));
    }
  }, 120_000);
});
