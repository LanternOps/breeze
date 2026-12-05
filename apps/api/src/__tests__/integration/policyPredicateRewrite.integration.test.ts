/**
 * Policies can evaluate the caller's tenant context once per statement. Each
 * change to a policy's stored text is recorded in
 * public.breeze_policy_predicate_ledger, which only the table owner may touch.
 */
import './setup';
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

async function appPrivileges(client: Sql) {
  const rows = await client<{ select: boolean; insert: boolean; update: boolean; delete: boolean; truncate: boolean }[]>`
    SELECT
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'SELECT') AS select,
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'INSERT') AS insert,
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'UPDATE') AS update,
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'DELETE') AS delete,
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'TRUNCATE') AS truncate
  `;
  return { ...rows[0]! };
}

describe('policy predicate ledger', () => {
  it('the policy ledger is owner-only after the boot grants run', async () => {
    await ensureAppRole();

    const privRows = (await db.execute(sql`
      SELECT
        has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'SELECT') AS select,
        has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'INSERT') AS insert,
        has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'UPDATE') AS update,
        has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'DELETE') AS delete
    `)) as unknown as Array<{ select: boolean; insert: boolean; update: boolean; delete: boolean }>;
    const privs = privRows[0];
    expect(privs).toEqual({ select: false, insert: false, update: false, delete: false });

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

      // The owner writes the ledger in system scope. The row also gives the
      // row-level UPDATE and DELETE attempts below something to hit.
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
      await owner.begin(async (tx) => {
        await tx`SELECT set_config('breeze.scope', 'system', true)`;
        await tx`DELETE FROM public.breeze_policy_predicate_ledger WHERE table_name = ${PROBE_TABLE}`;
      });
      await owner`REVOKE ALL ON public.breeze_policy_predicate_ledger FROM breeze_app`;
      const privsAfter = await appPrivileges(owner);
      await app.end();
      await owner.end();
      expect(privsAfter).toEqual({ select: false, insert: false, update: false, delete: false, truncate: false });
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

  it('per_row reverses every converted edge case from the stored form', async () => {
    for (const [, input, expected] of tokenCases) {
      if (expected === null) continue;
      const stored = toStored(expected);
      expect((await rewrite(stored, 'per_row')) ?? stored, stored).toBe(input.replace('( org_id )', '(org_id)'));
    }
  });

  it('returns NULL for NULL text and refuses an unknown form', async () => {
    expect(await rewrite(null, 'per_statement')).toBeNull();
    await expect(rewrite('public.breeze_has_org_access(org_id)', 'sideways')).rejects.toMatchObject({ code: '22023' });
  });

  it('is immutable, pins its search path and grants no execute to the request role', async () => {
    const rows = await owner<{ volatile: string; config: string[] | null; app: boolean; pub: boolean }[]>`
      SELECT p.provolatile AS volatile,
             p.proconfig AS config,
             has_function_privilege('breeze_app', p.oid, 'EXECUTE') AS app,
             COALESCE(p.proacl::text[] && ARRAY['=X/' || pg_get_userbyid(p.proowner)], true) AS pub
        FROM pg_proc p
       WHERE p.oid = 'public.breeze_policy_expr_rewrite(text,text)'::regprocedure
    `;
    expect(rows[0]).toEqual({ volatile: 'i', config: ['search_path=pg_catalog, pg_temp'], app: false, pub: false });
  });
});
