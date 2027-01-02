/**
 * user_notifications has one policy for every command, and it checks the row's
 * user as well as its organization: a caller reaches their own rows, with no
 * organization or one they can access; the system scope reaches every row.
 * Every caller must read and write exactly those rows both when the policy
 * calls public.breeze_has_org_access(org_id) and when it uses the form that
 * evaluates the caller's tenant context once per statement.
 *
 * Each run is one owner transaction, always rolled back. Each statement runs
 * as breeze_app in a savepoint of its own, so all of them start from the same
 * rows.
 */
import './setup';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres, { type Sql, type TransactionSql } from 'postgres';
import { createOrganization, createPartner, createUser } from './db-utils';
import { catalogState } from './policyPredicateCatalog';

type Form = 'per_row' | 'per_statement';
type User = 'user 1' | 'user 2';
type Org = 'A' | 'B' | 'foreign' | 'none';
interface Notification { user: User; org: Org }
interface Caller { name: string; scope: string; user: User | null; orgs: Org[]; rawOrgIds?: string }
interface Outcome { rows: number | null; sqlstate: string | null; after: string[] | null }
interface Statement { name: string; sql: string; expected: (caller: Caller) => Outcome }

const USERS: User[] = ['user 1', 'user 2'];
const ORGS: Org[] = ['A', 'B', 'foreign', 'none'];
const ROWS: Notification[] = USERS.flatMap((user) => ORGS.map((org) => ({ user, org })));
const POLICY = 'user_notifications_user_isolation';
const REFUSED: Outcome = { rows: null, sqlstate: '42501', after: null };
const ROLLED_BACK = new Error('rolled back');

const CALLERS: Caller[] = ([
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
] satisfies Omit<Caller, 'user'>[]).flatMap((c) => [...USERS, null].map((user) => ({ ...c, user })));

const label = (n: Notification) => `${n.user} / ${n.org}`;
const permits = (c: Caller, n: Notification) =>
  c.scope === 'system' || (c.user === n.user && (n.org === 'none' || c.orgs.includes(n.org)));
// Every row as the owner reads it: what it was seeded as, and what it is now.
const line = (seeded: string, n: Notification, read = false) => `${seeded}: ${label(n)}${read ? ', read' : ''}`;
const state = (change: (n: Notification) => string[]) => ROWS.flatMap(change).sort();
const UNCHANGED = state((n) => [line(label(n), n)]);

let owner: Sql;
let ids: Record<User | Exclude<Org, 'none'>, string>;
const userSql = (user: User) => `'${ids[user]}'::uuid`;
const orgSql = (org: Org) => (org === 'none' ? 'NULL::uuid' : `'${ids[org]}'::uuid`);

function statements(): Statement[] {
  const visible = (c: Caller) => ROWS.filter((n) => permits(c, n)).length;
  const reads = ['SELECT title FROM user_notifications', 'SELECT 1 FROM user_notifications', 'SELECT id FROM user_notifications FOR UPDATE'];
  const updated = (c: Caller) => state((n) => [line(label(n), n, permits(c, n))]);
  const kept = (c: Caller) => state((n) => (permits(c, n) ? [] : [line(label(n), n)]));
  const move = (from: Notification, to: Notification, set: string): Statement => ({
    name: `move ${label(from)} to ${label(to)}`,
    sql: `UPDATE user_notifications SET ${set} WHERE title = '${label(from)}'`,
    expected: (c) => {
      if (!permits(c, from)) return { rows: 0, sqlstate: null, after: UNCHANGED };
      return permits(c, to)
        ? { rows: 1, sqlstate: null, after: state((n) => [line(label(n), n === from ? to : n)]) } : REFUSED;
    },
  });
  // With no column read, only WITH CHECK judges the new rows; a statement that
  // reads one also has them checked against USING.
  const moveAll = (to: Partial<Notification>, set: string): Statement => ({
    name: `move every row to ${to.org ?? to.user}`,
    sql: `UPDATE user_notifications SET ${set}`,
    expected: (c) => {
      const moved = ROWS.filter((n) => permits(c, n));
      return moved.every((n) => permits(c, { ...n, ...to }))
        ? { rows: moved.length, sqlstate: null, after: state((n) => [line(label(n), moved.includes(n) ? { ...n, ...to } : n)]) } : REFUSED;
    },
  });
  return [
    ...ORGS.map((org) => moveAll({ org }, `org_id = ${orgSql(org)}`)),
    ...USERS.map((user) => moveAll({ user }, `user_id = ${userSql(user)}`)),
    ...reads.map((sql) => ({ name: sql, sql, expected: (c: Caller) => ({ rows: visible(c), sqlstate: null, after: UNCHANGED }) })),
    ...['', ' WHERE NOT read RETURNING id'].map((tail) => ({
      name: `update in place${tail}`, sql: `UPDATE user_notifications SET read = true${tail}`,
      expected: (c: Caller) => ({ rows: visible(c), sqlstate: null, after: updated(c) }),
    })),
    ...['', ' WHERE title IS NOT NULL RETURNING id'].map((tail) => ({
      name: `delete${tail}`, sql: `DELETE FROM user_notifications${tail}`,
      expected: (c: Caller) => ({ rows: visible(c), sqlstate: null, after: kept(c) }),
    })),
    ...ROWS.map((n) => ({
      name: `insert ${label(n)}`,
      sql: `INSERT INTO user_notifications (user_id, org_id, type, title) VALUES (${userSql(n.user)}, ${orgSql(n.org)}, 'alert', 'new')`,
      expected: (c: Caller) => (permits(c, n)
        ? { rows: 1, sqlstate: null, after: [...UNCHANGED, line('new', n)].sort() } : REFUSED),
    })),
    ...ROWS.flatMap((from) => [
      ...ORGS.filter((org) => org !== from.org).map((org) => move(from, { ...from, org }, `org_id = ${orgSql(org)}`)),
      ...USERS.filter((user) => user !== from.user).map((user) => move(from, { ...from, user }, `user_id = ${userSql(user)}`)),
    ]),
  ];
}

async function readState(tx: TransactionSql): Promise<string[]> {
  const rows = await tx<{ title: string; user_id: string; org_id: string | null; read: boolean }[]>`
    SELECT title, user_id, org_id, read FROM user_notifications`;
  const nameOf = (id: string | null) => Object.entries(ids).find(([, v]) => v === id)?.[0] ?? 'none';
  return rows.map((r) => line(r.title, { user: nameOf(r.user_id) as User, org: nameOf(r.org_id) as Org }, r.read)).sort();
}

/** Every caller's outcome of every statement, with the policy in one form. */
async function run(form: Form, callers: Caller[], wrongPolicy?: string): Promise<Record<string, Outcome>> {
  const outcomes: Record<string, Outcome> = {};
  const script = statements();
  await owner.begin(async (tx) => {
    // Through per_row first: the start-up pass may have converted the table.
    await tx`SELECT public.breeze_policy_predicates_set('public.user_notifications'::regclass, 'per_row')`;
    await tx`SELECT public.breeze_policy_predicates_set('public.user_notifications'::regclass, ${form})`;
    const clauses = await tx<{ text: string }[]>`
      SELECT unnest(ARRAY[pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid)]) AS text
        FROM pg_policy WHERE polrelid = 'public.user_notifications'::regclass`;
    expect(clauses.map((c) => /breeze_has_org_access\(org_id, \( SELECT /.test(c.text)))
      .toEqual(Array(2).fill(form === 'per_statement'));
    if (wrongPolicy) await tx.unsafe(wrongPolicy);

    await tx`DELETE FROM user_notifications`;
    for (const n of ROWS) {
      await tx.unsafe(`INSERT INTO user_notifications (user_id, org_id, type, title) VALUES (${userSql(n.user)}, ${orgSql(n.org)}, 'alert', '${label(n)}')`);
    }
    expect(await readState(tx)).toEqual(UNCHANGED);

    for (const c of callers) {
      const orgIds = c.rawOrgIds ?? c.orgs.map((org) => ids[org as Exclude<Org, 'none'>]).join(',');
      await tx`SELECT set_config('breeze.scope', ${c.scope}, true), set_config('breeze.accessible_org_ids', ${orgIds}, true),
                      set_config('breeze.user_id', ${c.user ? ids[c.user] : ''}, true)`;
      for (const s of script) {
        let outcome: Outcome | undefined;
        await tx.savepoint(async (sp) => {
          await sp`SET LOCAL ROLE breeze_app`;
          const { count } = await sp.unsafe(s.sql);
          await sp`RESET ROLE`;
          outcome = { rows: count, sqlstate: null, after: await readState(sp) };
          throw ROLLED_BACK;
        }).catch((err: unknown) => {
          if (err === ROLLED_BACK) return;
          const { code } = err as { code?: string };
          if (!code) throw err;
          outcome = { rows: null, sqlstate: code, after: null };
        });
        outcomes[`${c.name}, ${c.user ?? 'no user'}: ${s.name}`] = outcome!;
      }
    }
    throw ROLLED_BACK;
  }).catch((err: unknown) => { if (err !== ROLLED_BACK) throw err; });
  return outcomes;
}

const expected = (callers: Caller[]): Record<string, Outcome> => Object.fromEntries(callers.flatMap((c) =>
  statements().map((s) => [`${c.name}, ${c.user ?? 'no user'}: ${s.name}`, s.expected(c)])));

beforeAll(() => { owner = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} }); });
afterAll(async () => { await owner?.end(); });

beforeEach(async () => {
  const partner = await createPartner();
  const other = await createPartner();
  const [a, b, foreign] = [
    await createOrganization({ partnerId: partner.id }), await createOrganization({ partnerId: partner.id }),
    await createOrganization({ partnerId: other.id }),
  ];
  const [one, two] = [
    await createUser({ partnerId: partner.id, email: 'one@example.com' }),
    await createUser({ partnerId: partner.id, email: 'two@example.com' }),
  ];
  ids = { A: a!.id, B: b!.id, foreign: foreign!.id, 'user 1': one!.id, 'user 2': two!.id };
});

describe('user_notifications in both policy forms', () => {
  it('every caller reads, inserts, updates and deletes the same rows, and only the permitted ones', async () => {
    const before = await catalogState(owner);
    const perRow = await run('per_row', CALLERS);
    const perStatement = await run('per_statement', CALLERS);
    expect(Object.keys(perRow)).toHaveLength(CALLERS.length * statements().length);
    expect(perStatement).toEqual(perRow);
    expect(perRow).toEqual(expected(CALLERS));
    expect(await catalogState(owner)).toEqual(before);
  }, 120_000);

  // The comparison must notice a policy that lets one clause through.
  const anyOrg = `public.breeze_has_org_access(org_id, 'system'::text, NULL::uuid[])`;
  const ownUser = 'user_id = public.breeze_current_user_id()';
  it.each([
    ['USING ignores the organization', `USING (${ownUser} AND ${anyOrg})`, /SELECT|update|delete|move/],
    ['WITH CHECK ignores the organization', `WITH CHECK (${ownUser} AND ${anyOrg})`, /insert|move/],
    ['USING ignores the user', 'USING (org_id IS NULL OR public.breeze_has_org_access(org_id))', /SELECT|update|delete|move/],
    ['WITH CHECK ignores the user', 'WITH CHECK (org_id IS NULL OR public.breeze_has_org_access(org_id))', /insert|move/],
  ])('a wrong policy is noticed: %s', async (_name, clause, kinds) => {
    const callers = CALLERS.filter((c) => c.name === 'organization' && c.user === 'user 1');
    const wrong = await run('per_statement', callers, `ALTER POLICY ${POLICY} ON public.user_notifications ${clause}`);
    const right = expected(callers);
    const differing = Object.keys(right).filter((k) => JSON.stringify(wrong[k]) !== JSON.stringify(right[k]))
      .map((k) => k.split(': ')[1]!);
    expect(differing.length).toBeGreaterThan(0);
    expect(differing.filter((k) => !kinds.test(k))).toEqual([]);
    for (const kind of kinds.source.split('|')) expect(differing.some((k) => k.startsWith(kind))).toBe(true);
  }, 60_000);
});
