/**
 * The three partner export clock tables and network_topology have the same four
 * organization policies. Every caller must read and write exactly the rows of
 * the organizations they can access, both when the policies call
 * public.breeze_has_org_access(org_id) and when they use the form that
 * evaluates the caller's tenant context once per statement.
 *
 * breeze_app may only read the clock tables, so each run first grants it the
 * writes: without them the write policies would never be asked. The clock
 * tables run with triggers and foreign keys off, because their triggers
 * overwrite a direct write from the device or the site. network_topology, which
 * the API writes, runs with them off and on; with them on, the site clocks and
 * the topology outbox its triggers write are compared too.
 *
 * Each run is one owner transaction, always rolled back. Each statement runs in
 * a savepoint of its own, so all of them start from the same rows.
 */
import './setup';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres, { type Sql, type TransactionSql } from 'postgres';
import { createOrganization, createPartner, createSite } from './db-utils';
import { catalogState } from './policyPredicateCatalog';

type Form = 'per_row' | 'per_statement';
type Org = 'A' | 'B' | 'foreign';
interface Caller { name: string; scope: string; orgs: Org[]; rawOrgIds?: string }
interface Outcome { rows: number | null; sqlstate: string | null; after: string[] | null; sideEffects?: string }
interface Statement { name: string; sql: string; expected: (caller: Caller) => Outcome }
interface Target {
  table: string;
  triggers?: boolean;
  /** The column that names a row, and its value for the row seeded in, or inserted into, an organization. */
  key: string;
  seeded: (org: Org) => string;
  inserted: (org: Org) => string;
  insert: (key: string, org: Org) => string;
  /** SET list that moves a row to an organization. */
  move: (org: Org) => string;
  /** A column an update in place changes, its new value, and the test for it. */
  touch: { set: string; changed: string };
}

const ORGS: Org[] = ['A', 'B', 'foreign'];
const REFUSED: Outcome = { rows: null, sqlstate: '42501', after: null };
const ROLLED_BACK = new Error('rolled back');
const EARLY = `'2020-01-01'::timestamp`;
const LATE = `'2021-01-01'::timestamp`;

const CALLERS: Caller[] = [
  { name: 'system', scope: 'system', orgs: [], rawOrgIds: '*' },
  { name: 'partner, all its organizations', scope: 'partner', orgs: ['A', 'B'] },
  { name: 'partner, one organization', scope: 'partner', orgs: ['A'] },
  { name: 'partner, no organization', scope: 'partner', orgs: [] },
  { name: 'organization', scope: 'organization', orgs: ['A'] },
  // The API writes an empty list and a null list both as ''.
  { name: 'organization, empty or null list', scope: 'organization', orgs: [] },
  // '*' makes breeze_accessible_org_ids() NULL; only the system scope may use it.
  { name: 'organization, NULL in SQL', scope: 'organization', orgs: [], rawOrgIds: '*' },
  { name: 'no scope', scope: '', orgs: [] },
];

let owner: Sql;
let orgIds: Record<Org, string>;
let siteIds: Record<Org, string>;
const orgSql = (org: Org) => `'${orgIds[org]}'::uuid`;
const uuidKey = (kind: number, org: Org) => `00000000-0000-4000-8000-0000000000${kind}${ORGS.indexOf(org)}`;

const clock = (table: string, key: string, columns: string[]): Target => ({
  table, key,
  seeded: (org) => uuidKey(1, org),
  inserted: (org) => uuidKey(2, org),
  insert: (id, org) => `INSERT INTO ${table} (${key}, org_id, ${columns.join(', ')}) VALUES ('${id}', ${orgSql(org)}, ${columns.map(() => EARLY).join(', ')})`,
  move: (org) => `org_id = ${orgSql(org)}`,
  touch: { set: `${columns[0]} = ${LATE}`, changed: `${columns[0]} = ${LATE}` },
});
const TOPOLOGY: Target = {
  table: 'network_topology', key: 'id',
  seeded: (org) => uuidKey(1, org),
  inserted: (org) => uuidKey(2, org),
  insert: (id, org) => `INSERT INTO network_topology (id, org_id, site_id, source_type, source_id, target_type, target_id, connection_type, method)
    VALUES ('${id}', ${orgSql(org)}, '${siteIds[org]}', 'discovered_asset', '${id}', 'discovered_asset', '${id}', 'ethernet', 'manual')`,
  move: (org) => `org_id = ${orgSql(org)}, site_id = '${siteIds[org]}'`,
  touch: { set: 'vlan = 7', changed: 'vlan IS NOT DISTINCT FROM 7' },
};
const TARGETS: Array<[string, Target]> = [
  clock('partner_export_device_material_state', 'device_id', ['inventory_updated_at', 'software_updated_at', 'relationships_updated_at']),
  clock('partner_export_site_material_state', 'site_id', ['inventory_updated_at', 'relationships_updated_at']),
  {
    ...clock('partner_export_configuration_org_state', 'resource', ['updated_at']),
    // (resource, org_id) is the key: a resource for each row, so no move can collide.
    seeded: (org: Org) => ({ A: 'scripts', B: 'automations', foreign: 'flows' })[org],
    inserted: () => 'custom-fields',
  },
  TOPOLOGY,
  { ...TOPOLOGY, triggers: true },
].map((t: Target) => [`${t.table}${t.triggers ? ', triggers on' : ''}`, t]);

const permits = (c: Caller, org: Org) => c.scope === 'system' || c.orgs.includes(org);
const line = (key: string, org: Org, changed = false) => `${key}: ${org}${changed ? ', changed' : ''}`;

function statements(t: Target): Statement[] {
  const state = (change: (org: Org) => string[]) => ORGS.flatMap(change).sort();
  const unchanged = state((org) => [line(t.seeded(org), org)]);
  const visible = (c: Caller) => ORGS.filter((org) => permits(c, org));
  const read = [`SELECT ${t.key} FROM ${t.table}`, `SELECT 1 FROM ${t.table}`, `SELECT ${t.key} FROM ${t.table} FOR UPDATE`];
  return [
    ...read.map((sql) => ({ name: sql, sql, expected: (c: Caller) => ({ rows: visible(c).length, sqlstate: null, after: unchanged }) })),
    // Without a WHERE or RETURNING no column is read, and the SELECT policy is not asked.
    ...['', ` WHERE ${t.key} IS NOT NULL RETURNING org_id`].flatMap((tail) => [
      {
        name: `update in place${tail}`, sql: `UPDATE ${t.table} SET ${t.touch.set}${tail}`,
        expected: (c: Caller) => ({
          rows: visible(c).length, sqlstate: null, after: state((org) => [line(t.seeded(org), org, permits(c, org))]),
        }),
      },
      {
        name: `delete${tail}`, sql: `DELETE FROM ${t.table}${tail}`,
        expected: (c: Caller) => ({
          rows: visible(c).length, sqlstate: null, after: state((org) => (permits(c, org) ? [] : [line(t.seeded(org), org)])),
        }),
      },
      ...ORGS.map((to) => ({
        name: `move every row to ${to}${tail}`, sql: `UPDATE ${t.table} SET ${t.move(to)}${tail}`,
        expected: (c: Caller) => (visible(c).length > 0 && !permits(c, to) ? REFUSED : {
          rows: visible(c).length, sqlstate: null, after: state((org) => [line(t.seeded(org), permits(c, org) ? to : org)]),
        }),
      })),
    ]),
    ...ORGS.map((org) => ({
      name: `insert ${org}`, sql: t.insert(t.inserted(org), org),
      expected: (c: Caller) => (permits(c, org)
        ? { rows: 1, sqlstate: null, after: [...unchanged, line(t.inserted(org), org)].sort() } : REFUSED),
    })),
    ...ORGS.flatMap((from) => ORGS.filter((to) => to !== from).map((to) => ({
      name: `move ${from} to ${to}`, sql: `UPDATE ${t.table} SET ${t.move(to)} WHERE ${t.key} = '${t.seeded(from)}'`,
      expected: (c: Caller) => {
        if (!permits(c, from)) return { rows: 0, sqlstate: null, after: unchanged };
        return permits(c, to)
          ? { rows: 1, sqlstate: null, after: state((org) => [line(t.seeded(org), org === from ? to : org)]) } : REFUSED;
      },
    }))),
  ];
}

async function readState(tx: TransactionSql, t: Target): Promise<string[]> {
  const rows = await tx.unsafe<{ key: string; org_id: string; changed: boolean }[]>(
    `SELECT ${t.key}::text AS key, org_id, ${t.touch.changed} AS changed FROM ${t.table}`);
  return rows.map((r) => line(r.key, ORGS.find((org) => orgIds[org] === r.org_id)!, r.changed)).sort();
}

/** What the triggers of network_topology wrote: the site clocks they moved, and the outbox. */
async function sideEffects(tx: TransactionSql): Promise<string> {
  const [row] = await tx<{ effects: string }[]>`
    SELECT jsonb_build_object(
      'clocks', (SELECT jsonb_agg(site_id ORDER BY site_id) FROM partner_export_site_material_state WHERE relationships_updated_at > ${EARLY.slice(1, 11)}::timestamp),
      'outbox', (SELECT jsonb_agg(jsonb_build_array(org_id, site_id, event_kind, aggregate_id) ORDER BY org_id, site_id, event_kind, aggregate_id) FROM topology_change_outbox)
    )::text AS effects`;
  return row!.effects;
}

/** Every caller's outcome of every statement, with the policies in one form. */
async function run(t: Target, form: Form, callers = CALLERS, wrongPolicy?: string): Promise<Record<string, Outcome>> {
  const outcomes: Record<string, Outcome> = {};
  await owner.begin(async (tx) => {
    // Through per_row first: the start-up pass may have converted the table.
    await tx`SELECT public.breeze_policy_predicates_set(${`public.${t.table}`}::regclass, 'per_row')`;
    await tx`SELECT public.breeze_policy_predicates_set(${`public.${t.table}`}::regclass, ${form})`;
    const clauses = await tx<{ text: string }[]>`
      SELECT c.text FROM pg_policy p,
             unnest(ARRAY[pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid)]) AS c(text)
       WHERE polrelid = ${`public.${t.table}`}::regclass AND c.text IS NOT NULL`;
    expect(clauses.map((c) => /breeze_has_org_access\(org_id, \( SELECT /.test(c.text)))
      .toEqual(Array(5).fill(form === 'per_statement'));
    if (wrongPolicy) await tx.unsafe(wrongPolicy);
    await tx.unsafe(`GRANT INSERT, UPDATE, DELETE ON ${t.table} TO breeze_app`);

    await tx`SET LOCAL session_replication_role = replica`;
    await tx.unsafe(`DELETE FROM ${t.table}`);
    for (const org of ORGS) await tx.unsafe(t.insert(t.seeded(org), org));
    if (t.triggers) {
      for (const org of ORGS) {
        await tx.unsafe(`INSERT INTO partner_export_site_material_state (site_id, org_id, inventory_updated_at, relationships_updated_at)
          VALUES ('${siteIds[org]}', ${orgSql(org)}, ${EARLY}, ${EARLY})
          ON CONFLICT (site_id) DO UPDATE SET relationships_updated_at = ${EARLY}`);
      }
      await tx`DELETE FROM topology_change_outbox`;
      await tx`SET LOCAL session_replication_role = origin`;
    }

    for (const c of callers) {
      const accessible = c.rawOrgIds ?? c.orgs.map((org) => orgIds[org]).join(',');
      await tx`SELECT set_config('breeze.scope', ${c.scope}, true), set_config('breeze.accessible_org_ids', ${accessible}, true)`;
      for (const s of statements(t)) {
        let outcome: Outcome | undefined;
        await tx.savepoint(async (sp) => {
          await sp`SET LOCAL ROLE breeze_app`;
          const { count } = await sp.unsafe(s.sql);
          await sp`RESET ROLE`;
          outcome = { rows: count, sqlstate: null, after: await readState(sp, t), ...(t.triggers && { sideEffects: await sideEffects(sp) }) };
          throw ROLLED_BACK;
        }).catch((err: unknown) => {
          if (err === ROLLED_BACK) return;
          const { code } = err as { code?: string };
          if (!code) throw err;
          outcome = { rows: null, sqlstate: code, after: null };
        });
        outcomes[`${c.name}: ${s.name}`] = outcome!;
      }
    }
    throw ROLLED_BACK;
  }).catch((err: unknown) => { if (err !== ROLLED_BACK) throw err; });
  return outcomes;
}

const expected = (t: Target, callers = CALLERS): Record<string, Outcome> => Object.fromEntries(callers.flatMap((c) =>
  statements(t).map((s) => [`${c.name}: ${s.name}`, s.expected(c)])));

beforeAll(() => { owner = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} }); });
afterAll(async () => { await owner?.end(); });

beforeEach(async () => {
  const partner = await createPartner();
  const other = await createPartner();
  const orgs = {
    A: await createOrganization({ partnerId: partner.id }), B: await createOrganization({ partnerId: partner.id }),
    foreign: await createOrganization({ partnerId: other.id }),
  };
  const byOrg = async (id: (org: Org) => Promise<string> | string) =>
    ({ A: await id('A'), B: await id('B'), foreign: await id('foreign') });
  orgIds = await byOrg((org) => orgs[org]!.id);
  siteIds = await byOrg(async (org) => (await createSite({ orgId: orgIds[org] }))!.id);
});

describe('the partner export clock and network topology tables in both policy forms', () => {
  it.each(TARGETS)('%s: every caller reads, inserts, updates and deletes the same rows, and only the permitted ones', async (_name, t) => {
    const before = await catalogState(owner);
    const perRow = await run(t, 'per_row');
    const perStatement = await run(t, 'per_statement');
    expect(Object.keys(perRow)).toHaveLength(CALLERS.length * statements(t).length);
    expect(perStatement).toEqual(perRow);
    if (t.triggers) {
      // The triggers ran: a permitted write moved a site clock and reached the outbox.
      expect(perRow['organization: insert A']!.sideEffects).toContain(siteIds.A);
      expect(perRow['organization: insert A']!.sideEffects).not.toEqual(perRow[`organization: SELECT 1 FROM ${t.table}`]!.sideEffects);
    }
    const withoutEffects = Object.fromEntries(Object.entries(perRow).map(([k, { sideEffects: _effects, ...o }]) => [k, o]));
    expect(withoutEffects).toEqual(expected(t));
    expect(await catalogState(owner)).toEqual(before);
  }, 120_000);

  // The comparison must notice a policy that lets one command through.
  const anyOrg = `public.breeze_has_org_access(org_id, 'system'::text, NULL::uuid[])`;
  it.each(TARGETS.filter(([, t]) => !t.triggers).flatMap(([name, t]) => [
    [name, 'select', `USING (${anyOrg})`, /^SELECT/, t] as const,
    [name, 'insert', `WITH CHECK (${anyOrg})`, /^insert/, t] as const,
    [name, 'update', `USING (${anyOrg}) WITH CHECK (${anyOrg})`, /^(update|move every)/, t] as const,
    [name, 'delete', `USING (${anyOrg})`, /^delete/, t] as const,
  ]))('%s: a wrong %s policy is noticed', async (_name, command, clause, kind, t) => {
    const callers = CALLERS.filter((c) => c.name === 'organization');
    const wrong = await run(t, 'per_statement', callers, `ALTER POLICY breeze_org_isolation_${command} ON public.${t.table} ${clause}`);
    const right = expected(t, callers);
    const differing = Object.keys(right).filter((k) => JSON.stringify(wrong[k]) !== JSON.stringify(right[k])).map((k) => k.split(': ')[1]!);
    expect(differing.length).toBeGreaterThan(0);
    expect(differing.filter((k) => !kind.test(k))).toEqual([]);
  }, 60_000);
});
