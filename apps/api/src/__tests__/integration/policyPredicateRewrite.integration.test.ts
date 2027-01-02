/**
 * Policies can evaluate the caller's tenant context once per statement. Each
 * change to a policy's stored text is recorded in
 * public.breeze_policy_predicate_ledger, which only the table owner may touch.
 */
import './setup';
import { createHash } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import postgres, { type Sql, type TransactionSql } from 'postgres';
import { db } from '../../db';
import { ensureAppRole } from '../../db/ensureAppRole';

const DATABASE_URL = process.env.DATABASE_URL;
const DATABASE_URL_APP = process.env.DATABASE_URL_APP;
const itIfApp = DATABASE_URL && DATABASE_URL_APP ? it : it.skip;

const LEDGER_GUARD_MESSAGE =
  'breeze_policy_predicate_ledger is owner-managed; the request role cannot write it';
const PROBE_TABLE = 'ppr_ledger_guard_probe';

type Outcome = { code: string | undefined; message: string } | 'succeeded';

// Runs one write as breeze_app in system scope and always rolls it back, so a
// write that is wrongly allowed leaves nothing behind.
async function appWriteOutcome(
  app: Sql,
  write: (tx: TransactionSql) => Promise<unknown>,
): Promise<Outcome> {
  const rolledBack = new Error('roll back');
  try {
    await app.begin(async (tx) => {
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      await write(tx);
      throw rolledBack;
    });
  } catch (err) {
    if (err === rolledBack) return 'succeeded';
    const e = err as { code?: string; message: string };
    return { code: e.code, message: e.message };
  }
  return 'succeeded';
}

type LedgerPrivileges = Record<'select' | 'insert' | 'update' | 'delete' | 'truncate' | 'references' | 'trigger', boolean>;

const NO_LEDGER_PRIVILEGES: LedgerPrivileges = {
  select: false, insert: false, update: false, delete: false, truncate: false, references: false, trigger: false,
};

async function appPrivileges(client: Sql): Promise<LedgerPrivileges> {
  const rows = await client<LedgerPrivileges[]>`
    SELECT
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'SELECT') AS select,
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'INSERT') AS insert,
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'UPDATE') AS update,
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'DELETE') AS delete,
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'TRUNCATE') AS truncate,
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'REFERENCES') AS references,
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'TRIGGER') AS trigger
  `;
  return { ...rows[0]! };
}

describe('policy predicate ledger', () => {
  it('the policy ledger is owner-only after the boot grants run', async () => {
    await ensureAppRole();

    const owner = postgres(DATABASE_URL!, { max: 1, onnotice: () => {} });
    try {
      expect(await appPrivileges(owner)).toEqual(NO_LEDGER_PRIVILEGES);
    } finally {
      await owner.end();
    }

    const rlsRows = (await db.execute(sql`
      SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced
        FROM pg_class
       WHERE oid = 'public.breeze_policy_predicate_ledger'::regclass
    `)) as unknown as Array<{ enabled: boolean; forced: boolean }>;
    const rls = rlsRows[0];
    expect(rls).toEqual({ enabled: true, forced: true });
  });

  itIfApp('a breeze_app session cannot write the ledger even while it holds table grants', async () => {
    const owner = postgres(DATABASE_URL!, { max: 1, onnotice: () => {} });
    const app = postgres(DATABASE_URL_APP!, { max: 1, onnotice: () => {} });
    try {
      // The boot grant pass briefly gives breeze_app every table before the
      // re-revoke runs; reproduce that window.
      await owner`
        GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE
           ON public.breeze_policy_predicate_ledger TO breeze_app
      `;

      // The guard does not stop the table owner. This connection is a
      // superuser, so it shows only that; the owner's path through the
      // forced row policy is covered by the non-superuser-owner tests. The row
      // also gives the row-level UPDATE and DELETE attempts below something
      // to hit.
      const ownerInserted = await owner.begin(async (tx) => {
        await tx`SELECT set_config('breeze.scope', 'system', true)`;
        return tx`
          INSERT INTO public.breeze_policy_predicate_ledger (table_schema, table_name, policy_name, state)
          VALUES ('public', ${PROBE_TABLE}, 'probe_policy', 'per_row')
        `;
      });
      expect(ownerInserted.count).toBe(1);

      const outcomes = {
        insert: await appWriteOutcome(app, (tx) => tx`
          INSERT INTO public.breeze_policy_predicate_ledger (table_schema, table_name, policy_name, state)
          VALUES ('public', ${PROBE_TABLE}, 'probe_policy_app', 'per_row')
        `),
        update: await appWriteOutcome(app, (tx) => tx`
          UPDATE public.breeze_policy_predicate_ledger
             SET attempts = attempts + 1
           WHERE table_name = ${PROBE_TABLE}
        `),
        delete: await appWriteOutcome(app, (tx) => tx`
          DELETE FROM public.breeze_policy_predicate_ledger WHERE table_name = ${PROBE_TABLE}
        `),
        truncate: await appWriteOutcome(app, (tx) => tx`TRUNCATE public.breeze_policy_predicate_ledger`),
      };
      const refused = { code: '42501', message: LEDGER_GUARD_MESSAGE };
      expect(outcomes).toEqual({ insert: refused, update: refused, delete: refused, truncate: refused });
    } finally {
      try {
        // Take the temporary grants back first, so nothing below can leave
        // them in place.
        await owner`REVOKE ALL ON public.breeze_policy_predicate_ledger FROM breeze_app`;
        await owner.begin(async (tx) => {
          await tx`SELECT set_config('breeze.scope', 'system', true)`;
          await tx`DELETE FROM public.breeze_policy_predicate_ledger WHERE table_name = ${PROBE_TABLE}`;
        });
        expect(await appPrivileges(owner)).toEqual(NO_LEDGER_PRIVILEGES);
      } finally {
        try {
          await app.end();
        } finally {
          await owner.end();
        }
      }
    }
  });
});

describe('expression scanner', () => {
  let owner: Sql;

  beforeAll(() => {
    owner = postgres(DATABASE_URL!, { max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    await owner.end();
  });

  async function rewrite(expr: string | null, form: string): Promise<string | null> {
    const rows = await owner<{ r: string | null }[]>`
      SELECT public.breeze_policy_expr_rewrite(${expr}::text, ${form}::text) AS r
    `;
    return rows[0]!.r;
  }

  const S = '( SELECT public.breeze_current_scope() AS breeze_current_scope)';
  const L = '( SELECT public.breeze_accessible_org_ids() AS breeze_accessible_org_ids)';
  const fwd = (a: string) => `public.breeze_has_org_access(${a}, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids()))`;
  // The text PostgreSQL stores for the forward output, read back under the
  // pinned search path.
  const toStored = (x: string) =>
    x
      .replaceAll('(SELECT public.breeze_current_scope())', S)
      .replaceAll('(SELECT public.breeze_accessible_org_ids())', L);

  const cases: Array<[string, string | null]> = [
    ['public.breeze_has_org_access(org_id)', fwd('org_id')],
    ['(public.breeze_has_org_access(org_id) OR shared)', `(${fwd('org_id')} OR shared)`],
    ['(NOT public.breeze_has_org_access(org_id))', `(NOT ${fwd('org_id')})`],
    ['public.breeze_has_org_access("Org Id")', fwd('"Org Id"')],
    ['(EXISTS ( SELECT 1 FROM public.devices d WHERE ((d.id = t.device_id) AND public.breeze_has_org_access(d.org_id))))',
     `(EXISTS ( SELECT 1 FROM public.devices d WHERE ((d.id = t.device_id) AND ${fwd('d.org_id')})))`],
    ["((note <> E'public.breeze_has_org_access(org_id)\\\\x'::text) AND public.breeze_has_org_access(org_id))",
     `((note <> E'public.breeze_has_org_access(org_id)\\\\x'::text) AND ${fwd('org_id')})`],
    ["(note = 'public.breeze_has_org_access(org_id)'::text)", null],
    ['other.breeze_has_org_access(org_id)', null],
    ['public.xbreeze_has_org_access(org_id)', null],
  ];
  it.each(cases)('per_statement rewrites only real calls: %s', async (input, expected) => {
    expect(await rewrite(input, 'per_statement')).toBe(expected);
  });
  it('per_row reverses the stored statement-context form exactly', async () => {
    expect(await rewrite(`(public.breeze_has_org_access(org_id, ${S}, ${L}) OR shared)`, 'per_row'))
      .toBe('(public.breeze_has_org_access(org_id) OR shared)');
  });
  it('per_row leaves a three-argument call with other lookups alone', async () => {
    expect(await rewrite('public.breeze_has_org_access(org_id, \'system\'::text, NULL::uuid[])', 'per_row')).toBeNull();
  });
  it('refuses an argument that is not a column reference', async () => {
    await expect(rewrite('public.breeze_has_org_access((org_text)::uuid)', 'per_statement')).rejects.toMatchObject({ code: 'PPU01' });
    await expect(rewrite('public.breeze_has_org_access(public.f(org_id))', 'per_statement')).rejects.toMatchObject({ code: 'PPU01' });
  });

  // Edge cases of the token rules.
  const tokenCases: Array<[string, string, string | null]> = [
    ['converts two calls in one expression',
     '(public.breeze_has_org_access(org_id) AND public.breeze_has_org_access(d.org_id))',
     `(${fwd('org_id')} AND ${fwd('d.org_id')})`],
    ["converts a call nested inside another function's arguments",
     'COALESCE(public.breeze_has_org_access(org_id), false)',
     `COALESCE(${fwd('org_id')}, false)`],
    ['leaves a quoted identifier that holds the call text',
     '("public.breeze_has_org_access(org_id)" IS NOT NULL)', null],
    ['reads a doubled quote as part of the string before a real call',
     "((note <> 'it''s'::text) AND public.breeze_has_org_access(org_id))",
     `((note <> 'it''s'::text) AND ${fwd('org_id')})`],
    ['keeps a string open across a doubled quote that precedes the call text',
     "(note = 'x'' AND public.breeze_has_org_access(org_id) AND ''y'::text)", null],
    ['keeps an E string open across an escaped quote',
     String.raw`(note = E'x\' AND public.breeze_has_org_access(org_id)'::text)`, null],
    ['closes an E string that ends in an escaped backslash',
     String.raw`((note <> E'x\\'::text) AND public.breeze_has_org_access(org_id))`,
     String.raw`((note <> E'x\\'::text) AND ` + `${fwd('org_id')})`],
    ['reads a backslash in a plain string as an ordinary character',
     String.raw`((note <> 'C:\'::text) AND public.breeze_has_org_access(org_id))`,
     String.raw`((note <> 'C:\'::text) AND ` + `${fwd('org_id')})`],
    ['reads dollar signs inside a plain string as ordinary characters',
     "(('$$'::text <> note) AND public.breeze_has_org_access(org_id))",
     `(('$$'::text <> note) AND ${fwd('org_id')})`],
    ['leaves a call preceded by a double quote',
     '("x"public.breeze_has_org_access(org_id))', null],
    ['leaves a call preceded by a dot',
     'x.public.breeze_has_org_access(org_id)', null],
    ['leaves a call preceded by an underscore',
     '_public.breeze_has_org_access(org_id)', null],
    ['leaves a call preceded by a letter',
     'mypublic.breeze_has_org_access(org_id)', null],
    ['leaves a call preceded by a digit',
     '(1public.breeze_has_org_access(org_id))', null],
    ['leaves a call preceded by a dollar sign inside an identifier',
     'a$public.breeze_has_org_access(org_id)', null],
    ['trims spaces around a one-argument call argument',
     'public.breeze_has_org_access( org_id )', fwd('org_id')],
    ['accepts a qualified quoted column reference',
     'public.breeze_has_org_access(t."Org ""Id""")', fwd('t."Org ""Id"""')],
    ['passes through a three-argument call and converts a one-argument call inside its first argument',
     `public.breeze_has_org_access(COALESCE(public.breeze_has_org_access(org_id), false), 'system'::text, NULL::uuid[])`,
     `public.breeze_has_org_access(COALESCE(${fwd('org_id')}, false), 'system'::text, NULL::uuid[])`],
    ['keeps a lowercase e string open across an escaped quote',
     String.raw`(note = e'x\' AND public.breeze_has_org_access(org_id)'::text)`, null],
    ['reads a quote after a word that ends in e as a plain string',
     String.raw`((note <> type'C:\'::text) AND public.breeze_has_org_access(org_id))`,
     String.raw`((note <> type'C:\'::text) AND ` + `${fwd('org_id')})`],
    ['keeps a quoted identifier open across a doubled quote that precedes the call text',
     '("x"" public.breeze_has_org_access(org_id) ""y" IS NOT NULL)', null],
    ['leaves a call whose schema name is quoted',
     '"public".breeze_has_org_access(org_id)', null],
    ['leaves a call whose function name is quoted',
     'public."breeze_has_org_access"(org_id)', null],
    ['converts beside the ->> operator',
     "(((data ->> 'k'::text) = 'v'::text) AND public.breeze_has_org_access(org_id))",
     `(((data ->> 'k'::text) = 'v'::text) AND ${fwd('org_id')})`],
    ['converts beside the #- operator',
     "(((data #- '{k}'::text[]) IS NOT NULL) AND public.breeze_has_org_access(org_id))",
     `(((data #- '{k}'::text[]) IS NOT NULL) AND ${fwd('org_id')})`],
    ['converts beside a double negation',
     '(((- (- n)) > 0) AND public.breeze_has_org_access(org_id))',
     `(((- (- n)) > 0) AND ${fwd('org_id')})`],
  ];
  it.each(tokenCases)('per_statement %s', async (_name, input, expected) => {
    expect(await rewrite(input, 'per_statement')).toBe(expected);
  });

  const refused: Array<[string, string]> = [
    ['a dollar-quoted string after the call', '(public.breeze_has_org_access(org_id) AND ($$x$$ = note))'],
    ['a dollar-quoted string before the call', '(($$x$$ = note) AND public.breeze_has_org_access(org_id))'],
    ['a tagged dollar-quoted string', '(($q$x$q$ = note) AND public.breeze_has_org_access(org_id))'],
    ['a dollar-quoted string in text with no call', '($$public.breeze_has_org_access(org_id)$$ IS NOT NULL)'],
    ['an unterminated string', "((note = 'x) AND public.breeze_has_org_access(org_id))"],
    ['an unterminated E string', String.raw`((note = E'x\') AND public.breeze_has_org_access(org_id))`],
    ['an unterminated quoted identifier', '(("x = note) AND public.breeze_has_org_access(org_id))'],
    ['an unclosed call', 'public.breeze_has_org_access(org_id'],
    ['an unclosed parenthesis', '((public.breeze_has_org_access(org_id) OR shared)'],
    ['a stray closing parenthesis', '(public.breeze_has_org_access(org_id) OR shared))'],
    ['mismatched brackets', '(public.breeze_has_org_access(org_id) OR a[1)]'],
    ['a line comment', '(public.breeze_has_org_access(org_id) -- note\n OR shared)'],
    ['a block comment', '(public.breeze_has_org_access(org_id) /* note */ OR shared)'],
  ];
  it.each(refused)('refuses %s and returns no text', async (_name, input) => {
    await expect(rewrite(input, 'per_statement')).rejects.toMatchObject({ code: 'PPU01' });
    await expect(rewrite(input, 'per_row')).rejects.toMatchObject({ code: 'PPU01' });
  });

  it('names the unsupported argument in the error message', async () => {
    await expect(rewrite('public.breeze_has_org_access((org_text)::uuid)', 'per_statement'))
      .rejects.toThrow('(org_text)::uuid');
  });

  it('splits arguments only at top-level commas, not inside brackets', async () => {
    await expect(rewrite('public.breeze_has_org_access((ARRAY[a, b])[1])', 'per_statement'))
      .rejects.toMatchObject({ code: 'PPU01', message: expect.stringContaining('(ARRAY[a, b])[1]') });
  });

  it('does not split arguments at a comma inside a string', async () => {
    await expect(rewrite("public.breeze_has_org_access('a,b'::uuid)", 'per_statement'))
      .rejects.toMatchObject({ code: 'PPU01', message: expect.stringContaining("'a,b'::uuid") });
  });

  it('per_row reverses a converted call nested in the first argument of a converted call', async () => {
    const inner = `public.breeze_has_org_access(org_id, ${S}, ${L})`;
    expect(await rewrite(`public.breeze_has_org_access(CASE WHEN ${inner} THEN org_id ELSE NULL::uuid END, ${S}, ${L})`, 'per_row'))
      .toBe('public.breeze_has_org_access(CASE WHEN public.breeze_has_org_access(org_id) THEN org_id ELSE NULL::uuid END)');
  });

  it('per_statement returns NULL for text that holds only three-argument calls', async () => {
    const both = `(${fwd('org_id')} OR ${fwd('d.org_id')})`;
    expect(await rewrite(both, 'per_statement')).toBeNull();
    expect(await rewrite(toStored(both), 'per_statement')).toBeNull();
  });

  it('per_row converts the three-argument call and leaves a one-argument call alone', async () => {
    expect(await rewrite(`(public.breeze_has_org_access(org_id, ${S}, ${L}) AND public.breeze_has_org_access(d.org_id))`, 'per_row'))
      .toBe('(public.breeze_has_org_access(org_id) AND public.breeze_has_org_access(d.org_id))');
  });

  it('per_row leaves a three-argument call when only one argument is a lookup', async () => {
    expect(await rewrite(`public.breeze_has_org_access(org_id, ${S}, NULL::uuid[])`, 'per_row')).toBeNull();
    expect(await rewrite(`public.breeze_has_org_access(org_id, 'system'::text, ${L})`, 'per_row')).toBeNull();
  });

  it('per_row reverses every brief case from both the emitted and the stored form', async () => {
    for (const [input, expected] of cases) {
      const forward = expected ?? input;
      for (const form of [forward, toStored(forward)]) {
        const reversed = (await rewrite(form, 'per_row')) ?? form;
        expect(reversed, form).toBe(input);
      }
    }
  });

  it('per_row reverses every converted edge case from both the emitted and the stored form', async () => {
    for (const [, input, expected] of tokenCases) {
      if (expected === null) continue;
      for (const form of [expected, toStored(expected)]) {
        expect((await rewrite(form, 'per_row')) ?? form, form).toBe(input.replace('( org_id )', '(org_id)'));
      }
    }
  });

  it('returns NULL for NULL text and refuses an unknown form', async () => {
    expect(await rewrite(null, 'per_statement')).toBeNull();
    await expect(rewrite('public.breeze_has_org_access(org_id)', 'sideways')).rejects.toMatchObject({ code: '22023' });
  });

  it('is immutable, not security definer, pins its search path and grants no execute to the request role', async () => {
    const rows = await owner<{ volatile: string; secdef: boolean; config: string[] | null; app: boolean; pub: boolean }[]>`
      SELECT p.provolatile AS volatile,
             p.prosecdef AS secdef,
             p.proconfig AS config,
             has_function_privilege('breeze_app', p.oid, 'EXECUTE') AS app,
             COALESCE(p.proacl::text[] && ARRAY['=X/' || pg_get_userbyid(p.proowner)], true) AS pub
        FROM pg_proc p
       WHERE p.oid = 'public.breeze_policy_expr_rewrite(text,text)'::regprocedure
    `;
    expect(rows[0]).toEqual({ volatile: 'i', secdef: false, config: ['search_path=pg_catalog, pg_temp'], app: false, pub: false });
  });
});

describe('rewriter', () => {
  let owner: Sql;

  const THREE_ARG = 'public.breeze_has_org_access(uuid,text,uuid[])';
  const LOOKUPS = '(SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())';

  const CONVERTIBLE = [
    'public.ppr_plain',
    'public."Ppr Quoted"',
    'public.ppr_child',
    'public.ppr_or',
    'public.ppr_restrictive',
    'public.ppr_other',
    'public.ppr_rowref',
    'public.ppr_all_using_only',
  ];
  // Every table this block creates, by the name the ledger records.
  const FIXTURE_NAMES = [
    'ppr_plain', 'Ppr Quoted', 'ppr_child', 'ppr_or', 'ppr_restrictive', 'ppr_other', 'ppr_rowref',
    'ppr_all_using_only', 'ppr_cast', 'ppr_cast_mixed', 'ppr_part', 'ppr_part_p1', 'ppr_verify', 'ppr_owned',
    'ppr_recreated', 'ppr_mixed_forms', 'ppr_isolation', 'ppr_handwritten', 'ppr_unreadable',
  ];
  const OWNER_ROLE = 'ppr_migration_owner';
  const SEAM_MARKER = '424242';

  const DROP_FIXTURES = `
    DROP EVENT TRIGGER IF EXISTS ppr_verify_tamper;
    DROP FUNCTION IF EXISTS public.ppr_verify_tamper();
    DROP TABLE IF EXISTS public.ppr_child, public.ppr_plain, public."Ppr Quoted", public.ppr_or,
      public.ppr_restrictive, public.ppr_other, public.ppr_rowref, public.ppr_all_using_only,
      public.ppr_cast, public.ppr_cast_mixed, public.ppr_part, public.ppr_verify, public.ppr_owned,
      public.ppr_recreated, public.ppr_mixed_forms, public.ppr_isolation, public.ppr_handwritten,
      public.ppr_unreadable CASCADE;
    DROP SCHEMA IF EXISTS ppr_schema CASCADE;
  `;

  async function deleteFixtureLedgerRows() {
    await owner.begin(async (tx) => {
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      await tx`
        DELETE FROM public.breeze_policy_predicate_ledger
         WHERE table_schema = 'public' AND table_name = ANY (${FIXTURE_NAMES}::text[])
      `;
    });
  }

  type StoredPolicy = { tbl: string; name: string; qual: string | null; with_check: string | null };
  type PolicyShape = { tbl: string; name: string; cmd: string; permissive: boolean; roles: string[] };

  async function policies(tables: string[]) {
    return owner.begin(async (tx) => {
      await tx`SET LOCAL search_path = pg_catalog, pg_temp`;
      return tx<(StoredPolicy & PolicyShape)[]>`
        SELECT c.oid::regclass::text AS tbl,
               p.polname AS name,
               pg_get_expr(p.polqual, p.polrelid) AS qual,
               pg_get_expr(p.polwithcheck, p.polrelid) AS with_check,
               p.polcmd::text AS cmd,
               p.polpermissive AS permissive,
               p.polroles::regrole[]::text[] AS roles
          FROM pg_policy p
          JOIN pg_class c ON c.oid = p.polrelid
         WHERE p.polrelid IN (SELECT t::regclass FROM unnest(${tables}::text[]) AS t)
         ORDER BY 1, 2
      `;
    });
  }
  async function storedText(tables: string[]): Promise<StoredPolicy[]> {
    return (await policies(tables)).map(({ tbl, name, qual, with_check }) => ({ tbl, name, qual, with_check }));
  }
  async function rolesCmdPermissive(tables: string[]): Promise<PolicyShape[]> {
    return (await policies(tables)).map(({ tbl, name, cmd, permissive, roles }) => ({ tbl, name, cmd, permissive, roles }));
  }
  async function qualOf(table: string, policy: string) {
    const row = (await storedText([table])).find((p) => p.name === policy);
    return row?.qual ?? null;
  }
  async function withCheckOf(table: string, policy = 'p') {
    const row = (await storedText([table])).find((p) => p.name === policy);
    return row?.with_check ?? null;
  }

  async function set(table: string, form: string): Promise<number> {
    const rows = await owner<{ changed: number }[]>`
      SELECT public.breeze_policy_predicates_set(${table}::regclass, ${form}::text) AS changed
    `;
    return rows[0]!.changed;
  }
  async function remaining(tables: string[] | null): Promise<number> {
    const rows = await owner<{ n: number }[]>`
      SELECT public.breeze_policy_predicates_remaining(
        CASE WHEN ${tables}::text[] IS NULL THEN NULL
             ELSE (SELECT array_agg(t::regclass) FROM unnest(${tables}::text[]) AS t) END
      ) AS n
    `;
    return rows[0]!.n;
  }
  async function dependsOnThreeArg(tables: string[]): Promise<boolean> {
    const rows = await owner<{ all: boolean | null }[]>`
      SELECT bool_and(EXISTS (
               SELECT 1 FROM pg_depend d
                WHERE d.classid = 'pg_policy'::regclass AND d.objid = p.oid
                  AND d.refclassid = 'pg_proc'::regclass
                  AND d.refobjid = ${THREE_ARG}::regprocedure)) AS all
        FROM pg_policy p
       WHERE p.polrelid IN (SELECT t::regclass FROM unnest(${tables}::text[]) AS t)
    `;
    return rows[0]!.all === true;
  }
  type LedgerRow = {
    policy_name: string; state: string; original_qual: string | null; original_with_check: string | null;
    installed_hash: string | null; attempts: number; last_sqlstate: string | null;
  };
  async function ledger(tableName: string): Promise<LedgerRow[]> {
    return owner.begin(async (tx) => {
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      return tx<LedgerRow[]>`
        SELECT policy_name, state, original_qual, original_with_check, installed_hash, attempts, last_sqlstate
          FROM public.breeze_policy_predicate_ledger
         WHERE table_schema = 'public' AND table_name = ${tableName}
         ORDER BY policy_name
      `;
    });
  }
  async function asOwnerSystem(statement: string) {
    await owner.begin(async (tx) => {
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      await tx.unsafe(statement);
    });
  }
  async function setInTxAndLockModes(table: string, form: string, lockTable = table) {
    return owner.begin(async (tx) => {
      const [row] = await tx<{ changed: number }[]>`
        SELECT public.breeze_policy_predicates_set(${table}::regclass, ${form}::text) AS changed
      `;
      const locks = await tx<{ mode: string }[]>`
        SELECT mode FROM pg_locks
         WHERE pid = pg_backend_pid() AND locktype = 'relation' AND relation = ${lockTable}::regclass
         ORDER BY mode
      `;
      return { changed: row!.changed, modes: locks.map((l) => l.mode) };
    });
  }
  async function reverse(text: string | null): Promise<string | null> {
    const rows = await owner<{ r: string | null }[]>`
      SELECT coalesce(public.breeze_policy_expr_rewrite(${text}::text, 'per_row'), ${text}::text) AS r
    `;
    return rows[0]!.r;
  }
  const hashOf = (p: { qual: string | null; with_check: string | null }) =>
    createHash('sha256').update(`${p.qual ?? ''}\u001f${p.with_check ?? ''}`, 'utf8').digest('hex');

  // The role is cluster-wide: drop it whenever it exists, so a run that
  // stopped half-way cannot break the next one.
  async function dropOwnerRole() {
    await owner.unsafe(`
      DO $d$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${OWNER_ROLE}') THEN
          REASSIGN OWNED BY ${OWNER_ROLE} TO CURRENT_USER;
          DROP OWNED BY ${OWNER_ROLE};
          DROP ROLE ${OWNER_ROLE};
        END IF;
      END $d$
    `);
  }

  async function holdAccessShare(table: string): Promise<() => Promise<void>> {
    const holder = postgres(DATABASE_URL!, { max: 1, onnotice: () => {} });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const holding = holder.begin(async (tx) => {
      await tx.unsafe(`LOCK TABLE ${table} IN ACCESS SHARE MODE`);
      locked();
      await released;
    });
    try {
      await Promise.race([isLocked, holding]);
    } catch (err) {
      // The LOCK failed: end the connection before reporting it.
      await holder.end();
      throw err;
    }
    return async () => {
      release();
      await holding;
      await holder.end();
    };
  }

  type CallOutcome = 'succeeded' | { code: string | undefined; detail?: string };
  async function outcomeIn(tx: TransactionSql, table: string, form: string): Promise<CallOutcome> {
    return tx
      .savepoint((sp) => sp`SELECT public.breeze_policy_predicates_set(${table}::regclass, ${form}::text)`)
      .then(
        () => 'succeeded' as const,
        (err: { code?: string; detail?: string }) => (err.detail ? { code: err.code, detail: err.detail } : { code: err.code }),
      );
  }

  // Runs fn on a fresh session inside a transaction that is always rolled
  // back, with the scanner swapped for one that raises `code` for text that
  // holds SEAM_MARKER under `form` and otherwise calls the real scanner.
  // Text PostgreSQL deparses never holds the dollar quoting or comments the
  // real scanner refuses, so this is how a refusal reaches those paths.
  // With passFirst, the first passFirst such texts go to the real scanner
  // and only the later ones are refused (counted in the transaction setting
  // ppr.seam_calls).
  async function withRefusingScanner<T>(
    form: string, code: string, fn: (tx: TransactionSql) => Promise<T>, passFirst = 0,
  ): Promise<T> {
    const client = postgres(DATABASE_URL!, { max: 1, onnotice: () => {} });
    const rolledBack = new Error('roll back');
    let result!: T;
    try {
      await client.begin(async (tx) => {
        await tx.unsafe(`
          ALTER FUNCTION public.breeze_policy_expr_rewrite(text, text) RENAME TO ppr_real_expr_rewrite;
          CREATE FUNCTION public.breeze_policy_expr_rewrite(expr text, form text) RETURNS text
            LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $f$
          DECLARE
            n integer;
          BEGIN
            IF form = '${form}' AND strpos(expr, '${SEAM_MARKER}') > 0 THEN
              n := coalesce(nullif(current_setting('ppr.seam_calls', true), ''), '0')::integer + 1;
              PERFORM set_config('ppr.seam_calls', n::text, true);
              IF n > ${passFirst} THEN
                RAISE EXCEPTION USING ERRCODE = '${code}', MESSAGE = 'test scanner refuses this text';
              END IF;
            END IF;
            RETURN public.ppr_real_expr_rewrite(expr, form);
          END
          $f$;
        `);
        result = await fn(tx);
        throw rolledBack;
      });
    } catch (err) {
      if (err !== rolledBack) throw err;
    } finally {
      await client.end();
    }
    return result;
  }

  let originalText: StoredPolicy[];
  let originalShape: PolicyShape[];

  beforeAll(async () => {
    owner = postgres(DATABASE_URL!, { max: 1, onnotice: () => {} });
    await dropOwnerRole();
    await owner.unsafe(DROP_FIXTURES);
    await deleteFixtureLedgerRows();
    await owner.unsafe(`
      CREATE SCHEMA ppr_schema;
      CREATE FUNCTION ppr_schema.breeze_has_org_access(uuid) RETURNS boolean
        LANGUAGE sql IMMUTABLE AS $f$ SELECT $1 IS NOT NULL $f$;

      CREATE TABLE public.ppr_plain (id uuid PRIMARY KEY, org_id uuid NOT NULL);
      ALTER TABLE public.ppr_plain ENABLE ROW LEVEL SECURITY;
      CREATE POLICY ppr_plain_select ON public.ppr_plain FOR SELECT USING (breeze_has_org_access(org_id));
      CREATE POLICY ppr_plain_insert ON public.ppr_plain FOR INSERT WITH CHECK (breeze_has_org_access(org_id));
      CREATE POLICY ppr_plain_update ON public.ppr_plain FOR UPDATE
        USING (breeze_has_org_access(org_id)) WITH CHECK (breeze_has_org_access(org_id));
      CREATE POLICY ppr_plain_delete ON public.ppr_plain FOR DELETE USING (breeze_has_org_access(org_id));

      CREATE TABLE public."Ppr Quoted" (id uuid, "Org Id" uuid);
      ALTER TABLE public."Ppr Quoted" ENABLE ROW LEVEL SECURITY;
      CREATE POLICY "Ppr Quoted Policy" ON public."Ppr Quoted"
        USING (breeze_has_org_access("Org Id")) WITH CHECK (breeze_has_org_access("Org Id"));

      CREATE TABLE public.ppr_child (id uuid, parent_id uuid, org_id uuid);
      ALTER TABLE public.ppr_child ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppr_child USING (
        EXISTS (SELECT 1 FROM public.ppr_plain pp
                 WHERE pp.id = ppr_child.parent_id AND breeze_has_org_access(pp.org_id))
        AND breeze_has_org_access(org_id));

      CREATE TABLE public.ppr_or (id integer, org_id uuid, shared boolean);
      ALTER TABLE public.ppr_or ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppr_or USING (breeze_has_org_access(org_id) OR shared);

      CREATE TABLE public.ppr_restrictive (id integer, org_id uuid);
      ALTER TABLE public.ppr_restrictive ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppr_restrictive AS RESTRICTIVE FOR SELECT TO breeze_app
        USING (NOT breeze_has_org_access(org_id));

      CREATE TABLE public.ppr_cast (id integer, org_text text);
      ALTER TABLE public.ppr_cast ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppr_cast USING (breeze_has_org_access(org_text::uuid));

      CREATE TABLE public.ppr_cast_mixed (id integer, org_id uuid, org_text text);
      ALTER TABLE public.ppr_cast_mixed ENABLE ROW LEVEL SECURITY;
      CREATE POLICY a_cast ON public.ppr_cast_mixed FOR SELECT USING (breeze_has_org_access(org_text::uuid));
      CREATE POLICY b_plain ON public.ppr_cast_mixed FOR DELETE USING (breeze_has_org_access(org_id));

      CREATE TABLE public.ppr_other (id integer, org_id uuid);
      ALTER TABLE public.ppr_other ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppr_other
        USING (ppr_schema.breeze_has_org_access(org_id) AND breeze_has_org_access(org_id));

      CREATE TABLE public.ppr_rowref (id integer, org_id uuid);
      ALTER TABLE public.ppr_rowref ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppr_rowref
        USING ((row_to_json(ppr_rowref.*) IS NOT NULL) AND breeze_has_org_access(org_id));

      CREATE TABLE public.ppr_all_using_only (id integer, org_id uuid);
      ALTER TABLE public.ppr_all_using_only ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppr_all_using_only FOR ALL USING (breeze_has_org_access(org_id));

      CREATE TABLE public.ppr_part (id integer, org_id uuid) PARTITION BY LIST (id);
      CREATE TABLE public.ppr_part_p1 PARTITION OF public.ppr_part FOR VALUES IN (1);
      ALTER TABLE public.ppr_part ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.ppr_part_p1 ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppr_part USING (breeze_has_org_access(org_id));
      CREATE POLICY p ON public.ppr_part_p1 USING (breeze_has_org_access(org_id));

      CREATE TABLE public.ppr_verify (id integer, org_id uuid);
      ALTER TABLE public.ppr_verify ENABLE ROW LEVEL SECURITY;
      CREATE POLICY a_clean ON public.ppr_verify USING (breeze_has_org_access(org_id));
      CREATE POLICY b_tampered ON public.ppr_verify
        USING (breeze_has_org_access(org_id) AND breeze_has_org_access(org_id));

      CREATE TABLE public.ppr_recreated (id integer, org_id uuid);
      ALTER TABLE public.ppr_recreated ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppr_recreated USING (breeze_has_org_access(org_id));

      CREATE TABLE public.ppr_mixed_forms (id integer, org_id uuid, other_org_id uuid);
      ALTER TABLE public.ppr_mixed_forms ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppr_mixed_forms USING (
        breeze_has_org_access(org_id) AND public.breeze_has_org_access(other_org_id, ${LOOKUPS}));

      CREATE TABLE public.ppr_isolation (id integer, org_id uuid);
      ALTER TABLE public.ppr_isolation ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppr_isolation USING (breeze_has_org_access(org_id));

      CREATE TABLE public.ppr_handwritten (id integer, org_id uuid);
      ALTER TABLE public.ppr_handwritten ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppr_handwritten USING (public.breeze_has_org_access(org_id, ${LOOKUPS}));

      CREATE TABLE public.ppr_unreadable (id integer, org_id uuid);
      ALTER TABLE public.ppr_unreadable ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppr_unreadable USING (breeze_has_org_access(org_id) AND (id <> ${SEAM_MARKER}));

      CREATE TABLE public.ppr_owned (id integer, org_id uuid);
      ALTER TABLE public.ppr_owned ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppr_owned USING (breeze_has_org_access(org_id));

      -- Stands in for another actor that changes a policy while the rewriter
      -- alters it: on the ALTER of ppr_verify.b_tampered it stores different
      -- text, chosen by ppr.tamper_mode, once.
      CREATE FUNCTION public.ppr_verify_tamper() RETURNS event_trigger LANGUAGE plpgsql AS $f$
      DECLARE
        mode text := pg_catalog.current_setting('ppr.tamper_mode', true);
        cmd record;
        call3 constant text := 'public.breeze_has_org_access(org_id, ${LOOKUPS})';
      BEGIN
        IF coalesce(mode, '') = '' THEN RETURN; END IF;
        FOR cmd IN SELECT * FROM pg_catalog.pg_event_trigger_ddl_commands() LOOP
          IF cmd.object_type = 'policy' AND cmd.objid = (
               SELECT p.oid FROM pg_catalog.pg_policy p
                WHERE p.polname = 'b_tampered' AND p.polrelid = 'public.ppr_verify'::pg_catalog.regclass) THEN
            PERFORM pg_catalog.set_config('ppr.tamper_mode', '', true);
            IF mode = 'source' THEN
              -- Reverses to the original text and calls the three-argument
              -- helper, but one call is still the one-argument form.
              EXECUTE 'ALTER POLICY b_tampered ON public.ppr_verify USING ('
                || call3 || ' AND public.breeze_has_org_access(org_id))';
            ELSIF mode = 'target' THEN
              EXECUTE 'ALTER POLICY b_tampered ON public.ppr_verify USING (org_id IS NOT NULL)';
            ELSE
              EXECUTE 'ALTER POLICY b_tampered ON public.ppr_verify USING (' || call3 || ' AND (id > 0))';
            END IF;
          END IF;
        END LOOP;
      END
      $f$;
    `);
    originalText = await storedText(CONVERTIBLE);
    originalShape = await rolesCmdPermissive(CONVERTIBLE);
  });

  afterAll(async () => {
    // Independent steps: one failing step must not skip the others.
    const errors: unknown[] = [];
    const step = async (fn: () => Promise<unknown>) => {
      try { await fn(); } catch (err) { errors.push(err); }
    };
    await step(() => dropOwnerRole());
    await step(() => owner.unsafe(DROP_FIXTURES));
    await step(() => deleteFixtureLedgerRows());
    await owner.end();
    expect(errors).toEqual([]);
  });

  it('counts each dependent policy once', async () => {
    // ppr_plain_update calls the helper in both slots: still one policy.
    expect(await remaining(['public.ppr_plain'])).toBe(4);
    expect(await remaining(null)).toBeGreaterThanOrEqual(await remaining(CONVERTIBLE));
  });

  it('converts every dependent policy and verifies what was stored', async () => {
    for (const t of CONVERTIBLE) expect(await set(t, 'per_statement'), t).toBeGreaterThan(0);
    expect(await remaining(CONVERTIBLE)).toBe(0);
    expect(await dependsOnThreeArg(CONVERTIBLE)).toBe(true);
    expect(await withCheckOf('public.ppr_all_using_only')).toBeNull(); // absent slot stays absent
    expect(await withCheckOf('public.ppr_plain', 'ppr_plain_select')).toBeNull();
    expect(await qualOf('public.ppr_plain', 'ppr_plain_insert')).toBeNull();
    expect(await rolesCmdPermissive(CONVERTIBLE)).toEqual(originalShape); // names, commands, roles, permissive untouched
    expect(await qualOf('public.ppr_other', 'p')).toContain('ppr_schema.breeze_has_org_access(org_id)'); // other schema untouched
    expect(await qualOf('public.ppr_or', 'p')).toBe(
      '(public.breeze_has_org_access(org_id, ( SELECT public.breeze_current_scope() AS breeze_current_scope), '
      + '( SELECT public.breeze_accessible_org_ids() AS breeze_accessible_org_ids)) OR shared)',
    );

    const stored = (await storedText(['public.ppr_plain'])).find((p) => p.name === 'ppr_plain_update')!;
    const original = originalText.find((p) => p.tbl === 'public.ppr_plain' && p.name === 'ppr_plain_update')!;
    const rows = await ledger('ppr_plain');
    expect(rows.map((r) => r.policy_name)).toEqual(['ppr_plain_delete', 'ppr_plain_insert', 'ppr_plain_select', 'ppr_plain_update']);
    expect(rows.find((r) => r.policy_name === 'ppr_plain_update')).toEqual({
      policy_name: 'ppr_plain_update',
      state: 'per_statement',
      original_qual: original.qual,
      original_with_check: original.with_check,
      installed_hash: hashOf(stored),
      attempts: 1,
      last_sqlstate: null,
    });
  });

  it('round-trips byte for byte', async () => {
    for (const t of CONVERTIBLE) await set(t, 'per_statement');
    for (const t of CONVERTIBLE) expect(await set(t, 'per_row'), t).toBeGreaterThan(0);
    expect(await storedText(CONVERTIBLE)).toEqual(originalText);
    expect(await rolesCmdPermissive(CONVERTIBLE)).toEqual(originalShape);

    const row = (await ledger('ppr_plain')).find((r) => r.policy_name === 'ppr_plain_update')!;
    const original = originalText.find((p) => p.tbl === 'public.ppr_plain' && p.name === 'ppr_plain_update')!;
    expect(row).toMatchObject({
      state: 'per_row',
      original_qual: original.qual,
      original_with_check: original.with_check,
      installed_hash: hashOf(original),
    });
    expect(row.attempts).toBeGreaterThanOrEqual(2);
  });

  it('skips and records an unsupported argument without failing the table', async () => {
    const before = await storedText(['public.ppr_cast']);
    // The table is locked before its policies are read, even when none converts.
    expect(await setInTxAndLockModes('public.ppr_cast', 'per_statement')).toEqual({ changed: 0, modes: ['AccessExclusiveLock'] });
    expect(await storedText(['public.ppr_cast'])).toEqual(before);
    expect(await ledger('ppr_cast')).toEqual([
      expect.objectContaining({ policy_name: 'p', state: 'unsupported_argument', last_sqlstate: 'PPU01', attempts: 1 }),
    ]);
  });

  it('converts the other policies on a table that has an unsupported one', async () => {
    const before = await storedText(['public.ppr_cast_mixed']);
    expect(await set('public.ppr_cast_mixed', 'per_statement')).toBe(1);
    const after = await storedText(['public.ppr_cast_mixed']);
    expect(after.find((p) => p.name === 'a_cast')).toEqual(before.find((p) => p.name === 'a_cast'));
    expect(after.find((p) => p.name === 'b_plain')!.qual).toContain('breeze_accessible_org_ids');
    expect(await ledger('ppr_cast_mixed')).toEqual([
      expect.objectContaining({ policy_name: 'a_cast', state: 'unsupported_argument', last_sqlstate: 'PPU01' }),
      expect.objectContaining({ policy_name: 'b_plain', state: 'per_statement', last_sqlstate: null }),
    ]);
  });

  it('is idempotent and takes no lock when nothing depends on the helper', async () => {
    await set('public.ppr_plain', 'per_statement');
    expect(await setInTxAndLockModes('public.ppr_plain', 'per_statement')).toEqual({ changed: 0, modes: [] });
  });

  it('holds ACCESS EXCLUSIVE on the target while it alters', async () => {
    await set('public.ppr_or', 'per_row');
    expect(await setInTxAndLockModes('public.ppr_or', 'per_statement')).toMatchObject({
      changed: 1,
      modes: expect.arrayContaining(['AccessExclusiveLock']),
    });
  });

  it('waits for the lock no longer than the caller\'s lock_timeout and changes nothing', async () => {
    await set('public.ppr_rowref', 'per_row');
    const before = await storedText(['public.ppr_rowref']);
    const holder = postgres(DATABASE_URL!, { max: 1, onnotice: () => {} });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const holding = holder.begin(async (tx) => {
      await tx`LOCK TABLE public.ppr_rowref IN ACCESS SHARE MODE`;
      locked();
      await released;
    });
    try {
      await isLocked;
      const started = Date.now();
      const outcome = await owner.begin(async (tx) => {
        await tx`SET LOCAL lock_timeout = '200ms'`;
        await tx`SELECT public.breeze_policy_predicates_set('public.ppr_rowref'::regclass, 'per_statement')`;
      }).then(() => 'succeeded', (err: { code?: string }) => ({ code: err.code }));
      expect(outcome).toEqual({ code: '55P03' });
      const elapsed = Date.now() - started;
      // It waited for the lock rather than giving up at once.
      expect(elapsed).toBeGreaterThanOrEqual(150);
      expect(elapsed).toBeLessThan(5_000);
    } finally {
      release();
      await holding;
      await holder.end();
    }
    expect(await storedText(['public.ppr_rowref'])).toEqual(before);
  });

  it('counts partitioned parents and partitions and converts each as its own target', async () => {
    const tree = ['public.ppr_part', 'public.ppr_part_p1'];
    expect(await remaining(tree)).toBe(2);
    // The parent's conversion neither locks nor converts the partition.
    expect(await setInTxAndLockModes('public.ppr_part', 'per_statement', 'public.ppr_part_p1')).toEqual({ changed: 1, modes: [] });
    expect(await remaining(['public.ppr_part'])).toBe(0);
    expect(await remaining(['public.ppr_part_p1'])).toBe(1);
    expect(await set('public.ppr_part_p1', 'per_statement')).toBe(1);
    expect(await remaining(tree)).toBe(0);
  });

  const verifyFailures: Array<[string, string]> = [
    ['a stored policy that still calls the one-argument helper', 'source'],
    ['a stored policy that no longer calls the three-argument helper', 'target'],
    ['stored text that does not reverse to the original', 'text'],
  ];
  it.each(verifyFailures)('undoes the whole table when verification finds %s', async (_name, mode) => {
    const before = await storedText(['public.ppr_verify']);
    await owner.unsafe(`
      CREATE EVENT TRIGGER ppr_verify_tamper ON ddl_command_end
        WHEN TAG IN ('ALTER POLICY') EXECUTE FUNCTION public.ppr_verify_tamper()
    `);
    try {
      // The savepoint stands where a caller's per-table exception block
      // would; the state is read back inside the same transaction.
      const seen = await owner.begin(async (tx) => {
        await tx`SELECT set_config('ppr.tamper_mode', ${mode}, true)`;
        const outcome = await tx
          .savepoint((sp) => sp`SELECT public.breeze_policy_predicates_set('public.ppr_verify'::regclass, 'per_statement')`)
          .then(() => 'succeeded' as const, (err: { code?: string }) => ({ code: err.code }));
        const ledgerRows = await tx<{ n: number }[]>`
          SELECT count(*)::int AS n FROM public.breeze_policy_predicate_ledger WHERE table_name = 'ppr_verify'
        `;
        return { outcome, ledgerRows: ledgerRows[0]!.n };
      });
      expect(seen).toEqual({ outcome: { code: 'PPV01' }, ledgerRows: 0 });
    } finally {
      await owner.unsafe('DROP EVENT TRIGGER IF EXISTS ppr_verify_tamper');
    }
    const triggers = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_event_trigger WHERE evtname = 'ppr_verify_tamper'
    `;
    expect(triggers[0]!.n).toBe(0);
    // a_clean was altered and verified before b_tampered failed: undone too.
    expect(await storedText(['public.ppr_verify'])).toEqual(before);
    expect(await remaining(['public.ppr_verify'])).toBe(2);
    expect(await ledger('ppr_verify')).toEqual([]);
  });

  it('refuses per_row when the ledger holds different original text, and installs nothing from it', async () => {
    await set('public.ppr_plain', 'per_row');
    expect(await set('public.ppr_plain', 'per_statement')).toBe(4);
    const orText = originalText.find((p) => p.tbl === 'public.ppr_or')!.qual!;
    await asOwnerSystem(`
      UPDATE public.breeze_policy_predicate_ledger
         SET original_qual = ${'$t$' + orText + '$t$'}
       WHERE table_schema = 'public' AND table_name = 'ppr_plain' AND policy_name = 'ppr_plain_select'
    `);
    const before = await storedText(['public.ppr_plain']);
    await expect(set('public.ppr_plain', 'per_row')).rejects.toMatchObject({ code: 'PPC01' });
    const after = await storedText(['public.ppr_plain']);
    expect(after).toEqual(before);
    expect(after.map((p) => p.qual)).not.toContain(orText);
    expect(await dependsOnThreeArg(['public.ppr_plain'])).toBe(true);
  });

  it('refuses per_row after someone edited the converted policy', async () => {
    await set('public.ppr_or', 'per_row');
    expect(await set('public.ppr_or', 'per_statement')).toBe(1);
    await owner.unsafe(`
      ALTER POLICY p ON public.ppr_or
        USING (public.breeze_has_org_access(org_id, ${LOOKUPS}) OR shared OR (id = 1))
    `);
    const edited = await storedText(['public.ppr_or']);
    await expect(set('public.ppr_or', 'per_row')).rejects.toMatchObject({ code: 'PPC01' });
    expect(await storedText(['public.ppr_or'])).toEqual(edited);
  });

  it('refuses per_row when a converted call was put back by hand', async () => {
    await set('public.ppr_child', 'per_row');
    expect(await set('public.ppr_child', 'per_statement')).toBe(1);
    await owner.unsafe(`
      ALTER POLICY p ON public.ppr_child USING (
        EXISTS (SELECT 1 FROM public.ppr_plain pp
                 WHERE pp.id = ppr_child.parent_id AND public.breeze_has_org_access(pp.org_id))
        AND public.breeze_has_org_access(org_id, ${LOOKUPS}))
    `);
    const edited = await storedText(['public.ppr_child']);
    // The edit reverses to the original text, so only the installed hash
    // can tell that the stored text changed.
    expect(await reverse(edited[0]!.qual)).toBe(originalText.find((p) => p.tbl === 'public.ppr_child')!.qual);
    await expect(set('public.ppr_child', 'per_row')).rejects.toMatchObject({ code: 'PPC01' });
    expect(await storedText(['public.ppr_child'])).toEqual(edited);
  });

  it('records the new original when a re-created policy is converted again', async () => {
    const t = 'public.ppr_recreated';
    await set(t, 'per_row');
    expect(await set(t, 'per_statement')).toBe(1);
    expect(await set(t, 'per_row')).toBe(1);
    // A later migration drops the policy and creates it again with new text.
    await owner.unsafe(`
      DROP POLICY IF EXISTS p ON public.ppr_recreated;
      CREATE POLICY p ON public.ppr_recreated USING (breeze_has_org_access(org_id) AND (id > 0));
    `);
    const recreated = await storedText([t]);
    expect(recreated[0]!.qual).toBe('(public.breeze_has_org_access(org_id) AND (id > 0))');
    expect(await set(t, 'per_statement')).toBe(1);
    expect(await ledger('ppr_recreated')).toEqual([
      expect.objectContaining({ policy_name: 'p', state: 'per_statement', original_qual: recreated[0]!.qual, original_with_check: null }),
    ]);
    expect(await set(t, 'per_row')).toBe(1);
    expect(await storedText([t])).toEqual(recreated);
    expect((await ledger('ppr_recreated'))[0]).toMatchObject({ state: 'per_row', original_qual: recreated[0]!.qual });
  });

  it('restores a policy whose original text mixed both call forms', async () => {
    const t = 'public.ppr_mixed_forms';
    const mixed = (await storedText([t]))[0]!;
    expect(mixed.qual).toContain('public.breeze_has_org_access(org_id) AND');
    expect(mixed.qual).toContain('public.breeze_has_org_access(other_org_id, ( SELECT');
    expect(await set(t, 'per_statement')).toBe(1);
    expect(await remaining([t])).toBe(0);
    expect(await ledger('ppr_mixed_forms')).toEqual([
      expect.objectContaining({ policy_name: 'p', state: 'per_statement', original_qual: mixed.qual }),
    ]);
    const converted = (await storedText([t]))[0]!;
    expect(await set(t, 'per_row')).toBe(1);
    const restored = (await storedText([t]))[0]!;
    expect(restored.qual).toBe(await reverse(converted.qual));
    expect(restored.qual).toBe(
      '(public.breeze_has_org_access(org_id) AND public.breeze_has_org_access(other_org_id))',
    );
    expect((await ledger('ppr_mixed_forms'))[0]).toMatchObject({ state: 'per_row', original_qual: mixed.qual });
  });

  it('refuses per_row when the ledger original is text the scanner cannot read', async () => {
    const t = 'public.ppr_recreated';
    await set(t, 'per_statement');
    const before = await storedText([t]);
    await asOwnerSystem(`
      UPDATE public.breeze_policy_predicate_ledger SET original_qual = $t$(true /* x */)$t$
       WHERE table_schema = 'public' AND table_name = 'ppr_recreated'
    `);
    await expect(set(t, 'per_row')).rejects.toMatchObject({ code: 'PPC01' });
    expect(await storedText([t])).toEqual(before);
  });

  it('restores the caller scope after its ledger write', async () => {
    const seen = await owner.begin(async (tx) => {
      await tx`SELECT public.breeze_policy_predicates_set('public.ppr_all_using_only'::regclass, 'per_row')`;
      await tx`SELECT set_config('breeze.scope', 'organization', true)`;
      const [row] = await tx<{ changed: number }[]>`
        SELECT public.breeze_policy_predicates_set('public.ppr_all_using_only'::regclass, 'per_statement') AS changed
      `;
      const [scope] = await tx<{ scope: string }[]>`SELECT current_setting('breeze.scope') AS scope`;
      return { changed: row!.changed, scope: scope!.scope };
    });
    expect(seen).toEqual({ changed: 1, scope: 'organization' });
    expect((await ledger('ppr_all_using_only'))[0]).toMatchObject({ state: 'per_statement' });
  });

  it('writes the ledger as a non-superuser owner under its forced row security', async () => {
    const original = (await storedText(['public.ppr_owned']))[0]!;
    const fns = [
      'public.breeze_policy_predicates_set(regclass,text)',
      'public.breeze_policy_expr_rewrite(text,text)',
      'public.breeze_policy_predicates_remaining(regclass[])',
    ];
    const cleanupErrors: unknown[] = [];
    const step = async (statement: string) => {
      try { await owner.unsafe(statement); } catch (err) { cleanupErrors.push(err); }
    };
    await owner.unsafe(`DROP ROLE IF EXISTS ${OWNER_ROLE}`);
    try {
      await owner.unsafe(`CREATE ROLE ${OWNER_ROLE} NOSUPERUSER NOBYPASSRLS NOLOGIN`);
      await owner.unsafe(`ALTER TABLE public.ppr_owned OWNER TO ${OWNER_ROLE}`);
      await owner.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.breeze_policy_predicate_ledger TO ${OWNER_ROLE}`);
      for (const f of fns) await owner.unsafe(`GRANT EXECUTE ON FUNCTION ${f} TO ${OWNER_ROLE}`);

      const asRole = async <T>(fn: (tx: TransactionSql) => Promise<T>) =>
        owner.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL ROLE ${OWNER_ROLE}`);
          await tx`SELECT set_config('breeze.scope', 'organization', true)`;
          return fn(tx);
        });

      const seen = await asRole(async (tx) => {
        const [row] = await tx<{ changed: number }[]>`
          SELECT public.breeze_policy_predicates_set('public.ppr_owned'::regclass, 'per_statement') AS changed
        `;
        const [after] = await tx<{ scope: string; who: string }[]>`
          SELECT current_setting('breeze.scope') AS scope, current_user::text AS who
        `;
        return { changed: row!.changed, ...after! };
      });
      expect(seen).toEqual({ changed: 1, scope: 'organization', who: OWNER_ROLE });
      expect(await dependsOnThreeArg(['public.ppr_owned'])).toBe(true);
      expect(await ledger('ppr_owned')).toEqual([
        expect.objectContaining({ policy_name: 'p', state: 'per_statement', original_qual: original.qual, attempts: 1 }),
      ]);

      // The role's own ledger read sees the row: a changed hash is refused.
      await asOwnerSystem(`
        UPDATE public.breeze_policy_predicate_ledger SET installed_hash = 'x'
         WHERE table_schema = 'public' AND table_name = 'ppr_owned'
      `);
      await expect(asRole((tx) => tx`
        SELECT public.breeze_policy_predicates_set('public.ppr_owned'::regclass, 'per_row')
      `)).rejects.toMatchObject({ code: 'PPC01' });
      expect(await dependsOnThreeArg(['public.ppr_owned'])).toBe(true);
    } finally {
      await step(`REVOKE ALL ON public.breeze_policy_predicate_ledger FROM ${OWNER_ROLE}`);
      for (const f of fns) await step(`REVOKE ALL ON FUNCTION ${f} FROM ${OWNER_ROLE}`);
      await step('ALTER TABLE public.ppr_owned OWNER TO CURRENT_USER');
      await step(`
        DO $d$ BEGIN
          PERFORM set_config('breeze.scope', 'system', true);
          DELETE FROM public.breeze_policy_predicate_ledger
           WHERE table_schema = 'public' AND table_name = 'ppr_owned';
        END $d$
      `);
      await step(`DROP ROLE IF EXISTS ${OWNER_ROLE}`);
    }
    expect(cleanupErrors).toEqual([]);
  });

  it('refuses to run in a transaction that is not read committed', async () => {
    const t = 'public.ppr_isolation';
    const before = await storedText([t]);
    for (const level of ['repeatable read', 'serializable']) {
      // A call that reached the LOCK would time out on the held lock (55P03).
      const release = await holdAccessShare(t);
      let outcome: CallOutcome;
      try {
        outcome = await owner.begin(`isolation level ${level}`, async (tx) => {
          await tx`SET LOCAL lock_timeout = '200ms'`;
          return outcomeIn(tx, t, 'per_statement');
        });
      } finally {
        await release();
      }
      expect(outcome, level).toEqual({ code: '25000' });
      expect(await storedText([t]), level).toEqual(before);
      expect(await ledger('ppr_isolation'), level).toEqual([]);
    }
    const changed = await owner.begin('isolation level read committed', async (tx) => {
      const [row] = await tx<{ changed: number }[]>`
        SELECT public.breeze_policy_predicates_set(${t}::regclass, 'per_statement') AS changed
      `;
      return row!.changed;
    });
    expect(changed).toBe(1);
  });

  it('keeps a policy change committed after the caller took its snapshot', async () => {
    const t = 'public.ppr_isolation';
    const other = postgres(DATABASE_URL!, { max: 1, onnotice: () => {} });
    try {
      const outcome = await owner.begin('isolation level repeatable read', async (txA) => {
        await txA`SELECT 1`;
        await other.unsafe(`
          ALTER POLICY p ON public.ppr_isolation USING (public.breeze_has_org_access(org_id) AND (id > 0))
        `);
        return outcomeIn(txA, t, 'per_statement');
      });
      expect(outcome).toEqual({ code: '25000' });
    } finally {
      await other.end();
    }
    expect(await qualOf(t, 'p')).toBe('(public.breeze_has_org_access(org_id) AND (id > 0))');
  });

  it('refuses per_row as a conflict when the scanner cannot read the current text', async () => {
    const t = 'public.ppr_unreadable';
    await set(t, 'per_row');
    try {
      expect(await set(t, 'per_statement')).toBe(1);
      // Only the current text is unreadable: the recorded original drops the marker.
      await asOwnerSystem(`
        UPDATE public.breeze_policy_predicate_ledger SET original_qual = 'public.breeze_has_org_access(org_id)'
         WHERE table_schema = 'public' AND table_name = 'ppr_unreadable'
      `);
      const before = await storedText([t]);
      const seen = await withRefusingScanner('per_row', 'PPU01', (tx) => outcomeIn(tx, t, 'per_row'));
      expect(seen).toEqual({ code: 'PPC01', detail: 'test scanner refuses this text' });
      expect(await storedText([t])).toEqual(before);
    } finally {
      await asOwnerSystem(`
        DELETE FROM public.breeze_policy_predicate_ledger
         WHERE table_schema = 'public' AND table_name = 'ppr_unreadable'
      `);
    }
  });

  it('reports a stored text the scanner cannot read back as a verification failure', async () => {
    const t = 'public.ppr_unreadable';
    await set(t, 'per_row');
    const seen = await withRefusingScanner('per_row', 'PPU01', async (tx) => {
      const outcome = await outcomeIn(tx, t, 'per_statement');
      const [row] = await tx<{ n: number }[]>`SELECT public.breeze_policy_predicates_remaining(ARRAY[${t}::regclass]) AS n`;
      return { outcome, remaining: row!.n };
    });
    expect(seen).toEqual({ outcome: { code: 'PPV01', detail: 'test scanner refuses this text' }, remaining: 1 });
  });

  it('lets any other scanner error propagate instead of recording a skip or a mismatch', async () => {
    const t = 'public.ppr_unreadable';
    await set(t, 'per_row');
    // The rewrite of the policy itself.
    expect(await withRefusingScanner('per_statement', '22000', (tx) => outcomeIn(tx, t, 'per_statement')))
      .toEqual({ code: '22000' });
    // The read-back in verification.
    expect(await withRefusingScanner('per_row', '22000', (tx) => outcomeIn(tx, t, 'per_statement')))
      .toEqual({ code: '22000' });
    // The per_row check of the current text.
    expect(await set(t, 'per_statement')).toBe(1);
    expect(await withRefusingScanner('per_row', '22000', (tx) => outcomeIn(tx, t, 'per_row')))
      .toEqual({ code: '22000' });
    expect((await ledger('ppr_unreadable'))[0]).toMatchObject({ state: 'per_statement', last_sqlstate: null });
  });

  it('per_row leaves a conversion row alone when the scanner refuses the policy after the ledger check', async () => {
    const t = 'public.ppr_unreadable';
    await set(t, 'per_row');
    try {
      expect(await set(t, 'per_statement')).toBe(1);
      const before = await ledger('ppr_unreadable');
      expect(before.map((r) => [r.state, r.installed_hash !== null])).toEqual([['per_statement', true]]);
      const text = await storedText([t]);
      // The ledger check reads the current text and the recorded original
      // (two texts with the marker), which pass; the rewrite of the policy
      // that follows is refused, so the policy is recorded as one the
      // scanner cannot change.
      const seen = await withRefusingScanner('per_row', 'PPU01', async (tx) => {
        const [row] = await tx<{ changed: number }[]>`
          SELECT public.breeze_policy_predicates_set(${t}::regclass, 'per_row') AS changed
        `;
        await tx`SELECT set_config('breeze.scope', 'system', true)`;
        await tx`SET LOCAL search_path = pg_catalog, pg_temp`;
        const rows = await tx<LedgerRow[]>`
          SELECT policy_name, state, original_qual, original_with_check, installed_hash, attempts, last_sqlstate
            FROM public.breeze_policy_predicate_ledger
           WHERE table_schema = 'public' AND table_name = 'ppr_unreadable'
           ORDER BY policy_name
        `;
        const [stored] = await tx<{ qual: string | null }[]>`
          SELECT pg_get_expr(p.polqual, p.polrelid) AS qual FROM pg_policy p
           WHERE p.polrelid = ${t}::regclass AND p.polname = 'p'
        `;
        return { changed: row!.changed, ledger: [...rows], qual: stored!.qual };
      }, 2);
      expect(seen).toEqual({ changed: 0, ledger: before, qual: text[0]!.qual });
    } finally {
      await set(t, 'per_row');
      await asOwnerSystem(`
        DELETE FROM public.breeze_policy_predicate_ledger
         WHERE table_schema = 'public' AND table_name = 'ppr_unreadable'
      `);
    }
  });

  it('restores a policy written by hand in the three-argument form and records it', async () => {
    const t = 'public.ppr_handwritten';
    expect(await ledger('ppr_handwritten')).toEqual([]);
    expect(await set(t, 'per_row')).toBe(1);
    const stored = (await storedText([t]))[0]!;
    expect(stored.qual).toBe('public.breeze_has_org_access(org_id)');
    expect(await ledger('ppr_handwritten')).toEqual([{
      policy_name: 'p',
      state: 'per_row',
      original_qual: null,
      original_with_check: null,
      installed_hash: hashOf(stored),
      attempts: 1,
      last_sqlstate: null,
    }]);
  });

  it('leaves an unset caller scope empty, which reads as no scope', async () => {
    const t = 'public.ppr_all_using_only';
    await set(t, 'per_statement');
    const fresh = postgres(DATABASE_URL!, { max: 1, onnotice: () => {} });
    try {
      const seen = await fresh.begin(async (tx) => {
        const [before] = await tx<{ v: string | null }[]>`SELECT current_setting('breeze.scope', true) AS v`;
        const [row] = await tx<{ changed: number }[]>`
          SELECT public.breeze_policy_predicates_set(${t}::regclass, 'per_row') AS changed
        `;
        const [after] = await tx<{ v: string | null; scope: string }[]>`
          SELECT current_setting('breeze.scope', true) AS v, public.breeze_current_scope() AS scope
        `;
        return { before: before!.v, changed: row!.changed, after: after!.v, scope: after!.scope };
      });
      expect(seen).toEqual({ before: null, changed: 1, after: '', scope: 'none' });
    } finally {
      await fresh.end();
    }
  });

  it('is owner-only', async () => {
    const rows = await owner<{ fn: string; app: boolean; pub: boolean; definer: boolean; config: string[] | null; volatile: string }[]>`
      SELECT p.oid::regprocedure::text AS fn,
             has_function_privilege('breeze_app', p.oid, 'EXECUTE') AS app,
             COALESCE(p.proacl::text[] && ARRAY['=X/' || pg_get_userbyid(p.proowner)], true) AS pub,
             p.prosecdef AS definer,
             p.proconfig AS config,
             p.provolatile::text AS volatile
        FROM pg_proc p
       WHERE p.oid IN ('public.breeze_policy_predicates_set(regclass,text)'::regprocedure,
                       'public.breeze_policy_expr_rewrite(text,text)'::regprocedure,
                       'public.breeze_policy_predicates_remaining(regclass[])'::regprocedure)
       ORDER BY 1
    `;
    expect(rows.map(({ fn, app, pub, definer }) => ({ fn, app, pub, definer }))).toEqual([
      { fn: 'breeze_policy_expr_rewrite(text,text)', app: false, pub: false, definer: false },
      { fn: 'breeze_policy_predicates_remaining(regclass[])', app: false, pub: false, definer: false },
      { fn: 'breeze_policy_predicates_set(regclass,text)', app: false, pub: false, definer: false },
    ]);
    const setFn = rows.find((r) => r.fn.startsWith('breeze_policy_predicates_set'))!;
    expect(setFn).toMatchObject({ config: ['search_path=pg_catalog, pg_temp'], volatile: 'v' });
    expect(rows.find((r) => r.fn.startsWith('breeze_policy_predicates_remaining'))).toMatchObject({ volatile: 's' });
  });
});
