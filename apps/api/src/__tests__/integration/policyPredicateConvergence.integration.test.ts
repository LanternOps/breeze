/**
 * public.breeze_policy_predicates_converge switches the org-access calls in
 * tenant policies between the two forms, one table per transaction, so that
 * policies can evaluate the caller's tenant context once per statement. A
 * table it cannot lock or convert is skipped and recorded in the ledger, and
 * a later pass picks it up.
 */
import './setup';
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import postgres, { type Sql } from 'postgres';
import {
  MIGRATION_SESSION_RESET_SQL,
  hasNoTransactionDirective,
  migrationSessionSql,
  splitSqlStatements,
} from '../../db/autoMigrate';

const DATABASE_URL = process.env.DATABASE_URL!;

const FIXTURES = [
  'public.ppc_a', 'public.ppc_b', 'public.ppc_c', 'public.ppc_part', 'public.ppc_part_p1', 'public.ppc_part_p2',
];
const PPC_TREE = ['public.ppc_part', 'public.ppc_part_p1', 'public.ppc_part_p2', 'public.ppc_part_p3'];
// Every table this file creates, by the name the ledger records.
const LEDGER_NAMES = [
  'ppc_a', 'ppc_b', 'ppc_c', 'ppc_part', 'ppc_part_p1', 'ppc_part_p2', 'ppc_part_p3', 'ppc_late',
  'ppc_unsupported', 'ppc_mixed', 'ppc_ref', 'ppc_refd', 'ppc_gone', 'ppc_nochange', 'ppc_mixed_unsupported',
  'ppc_unlogged', 'ppc_gone2',
];
// Tables the procedure must never attempt: a temporary table of the calling
// session and a table in another schema. An unlogged table in schema public
// is attempted like any other.
const TEMP_TABLE = 'ppc_tmp';
const OTHER_SCHEMA = 'ppc_other';
const OTHER_TABLE = 'ppc_t';
// ppc_a, ppc_b and ppc_c have two policies each, the partition tree one per table.
const FIXTURE_POLICIES = 9;

const ONE_ARG = 'public.breeze_has_org_access(uuid)';
const THREE_ARG = 'public.breeze_has_org_access(uuid,text,uuid[])';
const OWNER_ROLE = 'ppc_migration_owner';
const ROUTINES_FOR_ROLE = [
  'PROCEDURE public.breeze_policy_predicates_converge(regclass[], text, interval, integer)',
  'FUNCTION public.breeze_policy_predicates_set(regclass, text)',
  'FUNCTION public.breeze_policy_expr_rewrite(text, text)',
  'FUNCTION public.breeze_policy_predicates_remaining(regclass[])',
];

const SUMMARY =
  /^breeze_policy_predicates_converge: (\d+) tables converted, (\d+) tables skipped, (\d+) tables remaining$/;
// The summary when the remaining count could not be read.
const SUMMARY_UNREAD =
  /^breeze_policy_predicates_converge: (\d+) tables converted, (\d+) tables skipped; the tables remaining could not be read \(SQLSTATE (\w+): .+\)$/;
// A skip notice: table, SQLSTATE and the error message.
const skipNotice = (table: string, sqlstate: string, message: RegExp = /.+/) =>
  expect.stringMatching(new RegExp(
    `^breeze_policy_predicates_converge: skipped ${table.replace('.', '[.]')} \\(SQLSTATE ${sqlstate}: `
    + `${message.source}\\); a later pass retries it$`,
  ));
const ISOLATION_NOTICE =
  'breeze_policy_predicates_converge must run in a read committed session; no table was converted';

const DROP_FIXTURES = `
  DROP EVENT TRIGGER IF EXISTS ppc_tamper;
  DROP FUNCTION IF EXISTS public.ppc_tamper();
  DROP VIEW IF EXISTS public.ppc_view;
  DROP TABLE IF EXISTS public.ppc_a, public.ppc_b, public.ppc_c, public.ppc_part, public.ppc_late,
    public.ppc_unsupported, public.ppc_mixed, public.ppc_ref, public.ppc_refd, public.ppc_gone,
    public.ppc_nochange, public.ppc_mixed_unsupported, public.ppc_unlogged, public.ppc_gone2 CASCADE;
  DROP SCHEMA IF EXISTS ppc_shadow CASCADE;
  DROP SCHEMA IF EXISTS ppc_other CASCADE;
`;

const CREATE_FIXTURES = `
  CREATE TABLE public.ppc_a (id integer, org_id uuid);
  CREATE TABLE public.ppc_b (id integer, org_id uuid);
  CREATE TABLE public.ppc_c (id integer, org_id uuid);
  ALTER TABLE public.ppc_a ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.ppc_b ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.ppc_c ENABLE ROW LEVEL SECURITY;
  CREATE POLICY p_select ON public.ppc_a FOR SELECT USING (breeze_has_org_access(org_id));
  CREATE POLICY p_update ON public.ppc_a FOR UPDATE
    USING (breeze_has_org_access(org_id)) WITH CHECK (breeze_has_org_access(org_id));
  CREATE POLICY p_select ON public.ppc_b FOR SELECT USING (breeze_has_org_access(org_id));
  CREATE POLICY p_update ON public.ppc_b FOR UPDATE
    USING (breeze_has_org_access(org_id)) WITH CHECK (breeze_has_org_access(org_id));
  CREATE POLICY p_select ON public.ppc_c FOR SELECT USING (breeze_has_org_access(org_id));
  CREATE POLICY p_update ON public.ppc_c FOR UPDATE
    USING (breeze_has_org_access(org_id)) WITH CHECK (breeze_has_org_access(org_id));

  CREATE TABLE public.ppc_part (id integer, org_id uuid) PARTITION BY LIST (id);
  CREATE TABLE public.ppc_part_p1 PARTITION OF public.ppc_part FOR VALUES IN (1);
  CREATE TABLE public.ppc_part_p2 PARTITION OF public.ppc_part FOR VALUES IN (2);
  ALTER TABLE public.ppc_part ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.ppc_part_p1 ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.ppc_part_p2 ENABLE ROW LEVEL SECURITY;
  CREATE POLICY p ON public.ppc_part USING (breeze_has_org_access(org_id));
  CREATE POLICY p ON public.ppc_part_p1 USING (breeze_has_org_access(org_id));
  CREATE POLICY p ON public.ppc_part_p2 USING (breeze_has_org_access(org_id));

  -- Stands in for a failure while the rewriter alters a policy on the table
  -- named by the session setting ppc.tamper_table. ppc.tamper_mode 'verify'
  -- stores other text once (the rewriter's verification then fails); any
  -- other value is raised as that SQLSTATE.
  CREATE FUNCTION public.ppc_tamper() RETURNS event_trigger LANGUAGE plpgsql AS $f$
  DECLARE
    mode text := pg_catalog.current_setting('ppc.tamper_mode', true);
    target regclass := pg_catalog.to_regclass(coalesce(pg_catalog.current_setting('ppc.tamper_table', true), ''));
    cmd record;
    pol name;
  BEGIN
    IF coalesce(mode, '') = '' OR target IS NULL THEN RETURN; END IF;
    FOR cmd IN SELECT * FROM pg_catalog.pg_event_trigger_ddl_commands() LOOP
      SELECT p.polname INTO pol FROM pg_catalog.pg_policy p WHERE p.oid = cmd.objid AND p.polrelid = target;
      IF cmd.object_type = 'policy' AND pol IS NOT NULL THEN
        IF mode = 'verify' THEN
          PERFORM pg_catalog.set_config('ppc.tamper_mode', '', true);
          EXECUTE pg_catalog.format('ALTER POLICY %I ON %s USING (org_id IS NOT NULL)', pol, target);
        ELSE
          RAISE EXCEPTION USING ERRCODE = mode, MESSAGE = 'test trigger refuses this policy change';
        END IF;
      END IF;
    END LOOP;
  END
  $f$;
`;

type CallOptions = {
  form?: 'per_statement' | 'per_row' | string;
  budget?: string;
  maxTables?: number;
  session?: string[];
  // Run on the calling session before the CALL (after `session`) and after it.
  beforeCall?: (client: Sql) => Promise<void>;
  afterCall?: (client: Sql) => Promise<void>;
  // Set to the duration of the CALL statement alone, in milliseconds.
  timing?: { ms: number };
};
type LedgerRow = {
  table_name: string; policy_name: string; state: string; original_qual: string | null;
  original_with_check: string | null; installed_hash: string | null; attempts: number;
  last_sqlstate: string | null; updated_at: string;
};
type StoredPolicy = { tbl: string; name: string; qual: string | null; with_check: string | null };

const qualified = (t: string) => (t.includes('.') ? t : `public.${t}`);
const regclassArray = (tables: string[]) => `ARRAY[${tables.map((t) => `'${qualified(t)}'::regclass`).join(', ')}]`;

// tables null passes NULL: every table in the source form.
function callSql(tables: string[] | null, o: CallOptions = {}): string {
  const args = [`p_tables => ${tables === null ? 'NULL' : regclassArray(tables)}`];
  if (o.form !== undefined) args.push(`p_form => '${o.form}'`);
  if (o.budget !== undefined) args.push(`p_budget => interval '${o.budget}'`);
  if (o.maxTables !== undefined) args.push(`p_max_tables => ${o.maxTables}`);
  return `CALL public.breeze_policy_predicates_converge(${args.join(', ')})`;
}

// Collects each notice's message. A notice without a message is left out, so
// it can never stand in for an expected notice; the tests compare the whole
// list, so a missing one still fails them.
const collectNotices = (notices: string[]) => (n: postgres.Notice) => {
  const message = n.message;
  if (message !== undefined) notices.push(message);
};

// Runs the procedure on its own session, as a top-level simple-protocol
// statement, and returns the notices it sent.
async function call(tables: string[] | null, o: CallOptions = {}): Promise<string[]> {
  const notices: string[] = [];
  const client = postgres(DATABASE_URL, { max: 1, onnotice: collectNotices(notices) });
  try {
    for (const statement of o.session ?? []) await client.unsafe(statement);
    await o.beforeCall?.(client);
    const started = performance.now();
    await client.unsafe(callSql(tables, o));
    if (o.timing) o.timing.ms = performance.now() - started;
    await o.afterCall?.(client);
  } finally {
    await client.end();
  }
  return notices;
}

function summary(notices: string[]) {
  const last = notices.at(-1) ?? '';
  const m = SUMMARY.exec(last);
  if (!m) throw new Error(`no summary notice in ${JSON.stringify(notices)}`);
  return { converted: Number(m[1]), skipped: Number(m[2]), remaining: Number(m[3]) };
}

describe('converge procedure', () => {
  let owner: Sql;

  async function remaining(tables: string[]): Promise<number> {
    const rows = await owner<{ n: number }[]>`
      SELECT public.breeze_policy_predicates_remaining(
        (SELECT array_agg(t::regclass) FROM unnest(${tables.map(qualified)}::text[]) AS t)) AS n
    `;
    return rows[0]!.n;
  }
  async function dependent(tables: string[], fn: string, per: 'policy' | 'table'): Promise<number> {
    const rows = await owner<{ policies: number; tables: number }[]>`
      SELECT count(DISTINCT p.oid)::int AS policies, count(DISTINCT p.polrelid)::int AS tables
        FROM pg_policy p
        JOIN pg_depend d ON d.classid = 'pg_policy'::regclass AND d.objid = p.oid
       WHERE d.refclassid = 'pg_proc'::regclass AND d.refobjid = ${fn}::regprocedure
         AND p.polrelid IN (SELECT t::regclass FROM unnest(${tables.map(qualified)}::text[]) AS t)
    `;
    return per === 'policy' ? rows[0]!.policies : rows[0]!.tables;
  }
  // Relations in schema public with a policy that depends on fn.
  async function dependentPublicTables(fn: string): Promise<string[]> {
    const rows = await owner<{ name: string }[]>`
      SELECT DISTINCT format('%I.%I', n.nspname, c.relname) AS name
        FROM pg_policy p
        JOIN pg_depend d ON d.classid = 'pg_policy'::regclass AND d.objid = p.oid
        JOIN pg_class c ON c.oid = p.polrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE d.refclassid = 'pg_proc'::regclass AND d.refobjid = ${fn}::regprocedure AND n.nspname = 'public'
       ORDER BY 1
    `;
    return rows.map((r) => r.name);
  }
  // Policies in the statement-context (three-argument) form.
  const convertedCount = (tables: string[]) => dependent(tables, THREE_ARG, 'policy');

  async function storedText(tables: string[]): Promise<StoredPolicy[]> {
    return owner.begin(async (tx) => {
      await tx`SET LOCAL search_path = pg_catalog, pg_temp`;
      return tx<StoredPolicy[]>`
        SELECT c.oid::regclass::text AS tbl, p.polname AS name,
               pg_get_expr(p.polqual, p.polrelid) AS qual,
               pg_get_expr(p.polwithcheck, p.polrelid) AS with_check
          FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
         WHERE p.polrelid IN (SELECT t::regclass FROM unnest(${tables}::text[]) AS t)
         ORDER BY 1, 2
      `;
    });
  }

  async function ledgerRows(names: string[]): Promise<LedgerRow[]> {
    return owner.begin(async (tx) => {
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      return tx<LedgerRow[]>`
        SELECT table_name, policy_name, state, original_qual, original_with_check, installed_hash,
               attempts, last_sqlstate, updated_at::text AS updated_at
          FROM public.breeze_policy_predicate_ledger
         WHERE table_schema = 'public' AND table_name = ANY (${names}::text[])
         ORDER BY table_name, policy_name
      `;
    });
  }
  const ledgerStates = (name: string) => ledgerRows([name]);

  async function asSystem(statement: string) {
    await owner.begin(async (tx) => {
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      await tx.unsafe(statement);
    });
  }
  const deleteLedgerRows = (names: string[]) =>
    asSystem(`
      DELETE FROM public.breeze_policy_predicate_ledger
       WHERE table_schema = 'public' AND table_name IN (${names.map((n) => `'${n}'`).join(', ')})
    `);
  // Ledger rows of the tables outside schema public, in any schema.
  async function outsideLedgerRows(): Promise<Array<{ table_schema: string; table_name: string }>> {
    return owner.begin(async (tx) => {
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      return tx<Array<{ table_schema: string; table_name: string }>>`
        SELECT table_schema, table_name FROM public.breeze_policy_predicate_ledger
         WHERE table_schema <> 'public' AND table_name IN (${TEMP_TABLE}, ${OTHER_TABLE})
         ORDER BY 1, 2
      `;
    });
  }
  const deleteOutsideLedgerRows = () =>
    asSystem(`
      DELETE FROM public.breeze_policy_predicate_ledger
       WHERE table_schema <> 'public' AND table_name IN ('${TEMP_TABLE}', '${OTHER_TABLE}')
    `);

  // Runs the call and, until the CALL statement returns, records every lock
  // request of the calling session that is queued, or stronger than ACCESS
  // SHARE, on the relations in `watch.oids` (which the caller may fill in
  // from beforeCall), as "oid mode granted". Reading a policy's text with
  // pg_get_expr opens its table in ACCESS SHARE mode for a moment, which
  // conflicts with nothing but ACCESS EXCLUSIVE.
  async function callWatchingLocks(
    tables: string[] | null, o: CallOptions, watch: { oids: number[] },
  ): Promise<{ notices: string[]; locks: string[] }> {
    let pid: number | undefined;
    // Set when the CALL returns, before the session runs anything else (its
    // end drops a temporary table, which takes ACCESS EXCLUSIVE).
    let callDone = false;
    const locks = new Set<string>();
    const running = call(tables, {
      ...o,
      beforeCall: async (client) => {
        await o.beforeCall?.(client);
        pid = (await client<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
      },
      afterCall: async (client) => {
        callDone = true;
        await o.afterCall?.(client);
      },
    }).finally(() => { callDone = true; });
    try {
      while (!callDone) {
        if (pid !== undefined && watch.oids.length > 0) {
          const rows = await owner<{ lock: string }[]>`
            SELECT relation::int8::text || ' ' || mode || ' ' || granted::text AS lock
              FROM pg_locks
             WHERE pid = ${pid} AND relation::int8 = ANY (${watch.oids}::int8[])
               AND (NOT granted OR mode <> 'AccessShareLock')
          `;
          // A row read after the CALL returned may belong to what the session
          // does next.
          if (!callDone) for (const r of rows) locks.add(r.lock);
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    } finally {
      await running.catch(() => undefined);
    }
    return { notices: await running, locks: [...locks] };
  }

  // Holds `mode` on one table from another session until released. The
  // connection is closed on release, and also when the LOCK itself fails.
  // With autoReleaseMs the lock is also let go after that long, so a call
  // that waits on it without a bound ends instead of hanging the run.
  // commitWith(statement) runs the statement in the holding transaction and
  // then commits it.
  async function holdLock(
    table: string, mode: string, autoReleaseMs?: number,
  ): Promise<{ release: () => Promise<void>; commitWith: (statement: string) => Promise<void> }> {
    const holder = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    let release!: (statement?: string) => void;
    const released = new Promise<string | undefined>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    // The server ends the hold itself if this process stops before releasing
    // it, and the holder does not queue for long behind another session.
    const holding = holder.unsafe(`SET idle_in_transaction_session_timeout = '15s'`).then(() => holder.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL lock_timeout = '2s'`);
      await tx.unsafe(`LOCK TABLE ONLY ${qualified(table)} IN ${mode} MODE`);
      locked();
      const statement = await released;
      if (statement !== undefined) await tx.unsafe(statement);
    }));
    try {
      await Promise.race([isLocked, holding]);
    } catch (err) {
      await holder.end();
      throw err;
    }
    const timer = autoReleaseMs === undefined ? undefined : setTimeout(() => release(), autoReleaseMs);
    let ended: Promise<void> | undefined;
    const end = (statement?: string) => {
      ended ??= (async () => {
        clearTimeout(timer);
        release(statement);
        try { await holding; } finally { await holder.end(); }
      })();
      return ended;
    };
    return { release: () => end(), commitWith: (statement: string) => end(statement) };
  }

  // Waits until the session `pid()` names is in pg_sleep (the procedure's
  // back-off between two lock attempts) and returns true, or returns false
  // once `done()` is true or 5 s have passed.
  async function waitForBackOffSleep(pid: () => number | undefined, done: () => boolean): Promise<boolean> {
    const deadline = Date.now() + 5_000;
    while (!done() && Date.now() < deadline) {
      const p = pid();
      if (p !== undefined) {
        const rows = await owner`SELECT 1 FROM pg_stat_activity WHERE pid = ${p} AND wait_event = 'PgSleep'`;
        if (rows.length > 0) return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    return false;
  }

  // Releases every holder, even when one release fails, then reports the
  // first failure.
  async function releaseAll(holds: Array<{ release: () => Promise<void> }>) {
    const errors: unknown[] = [];
    for (const h of holds) {
      try { await h.release(); } catch (err) { errors.push(err); }
    }
    if (errors.length > 0) throw errors[0];
  }

  async function withTamperTrigger<T>(fn: () => Promise<T>): Promise<T> {
    await owner.unsafe(`
      CREATE EVENT TRIGGER ppc_tamper ON ddl_command_end
        WHEN TAG IN ('ALTER POLICY') EXECUTE FUNCTION public.ppc_tamper()
    `);
    try {
      return await fn();
    } finally {
      await owner.unsafe('DROP EVENT TRIGGER IF EXISTS ppc_tamper');
    }
  }
  // The scanner function as the migration installed it: oid and a hash of
  // its source, recorded in beforeAll.
  type ScannerIdentity = { oid: number; src: string; stand_in: boolean };
  async function scannerIdentity(): Promise<ScannerIdentity> {
    const [row] = await owner<ScannerIdentity[]>`
      SELECT p.oid::int8::float8 AS oid, md5(p.prosrc) AS src,
             to_regprocedure('public.ppc_real_expr_rewrite(text,text)') IS NOT NULL AS stand_in
        FROM pg_proc p
       WHERE p.oid = 'public.breeze_policy_expr_rewrite(text,text)'::regprocedure
    `;
    return row!;
  }
  let shippedScanner: ScannerIdentity;
  async function scannerIsTheShippedOne(): Promise<boolean> {
    const now = await scannerIdentity();
    return now.oid === shippedScanner.oid && now.src === shippedScanner.src && !now.stand_in;
  }
  // Puts the shipped scanner back if a committed stand-in is in its place
  // (a run that stopped inside withCommittedRefusingScanner).
  const RESTORE_SCANNER = `
    DO $d$ BEGIN
      IF to_regprocedure('public.ppc_real_expr_rewrite(text,text)') IS NOT NULL THEN
        DROP FUNCTION public.breeze_policy_expr_rewrite(text, text);
        ALTER FUNCTION public.ppc_real_expr_rewrite(text, text) RENAME TO breeze_policy_expr_rewrite;
      END IF;
    END $d$
  `;
  // Commits a stand-in for the scanner that refuses (PPU01) every text under
  // `form` and otherwise calls the shipped scanner, runs fn, and always puts
  // the shipped scanner back. The procedure commits per table, so the
  // stand-in has to be committed to be seen by it.
  async function withCommittedRefusingScanner<T>(form: string, fn: () => Promise<T>): Promise<T> {
    await owner.begin(async (tx) => {
      await tx.unsafe(`
        ALTER FUNCTION public.breeze_policy_expr_rewrite(text, text) RENAME TO ppc_real_expr_rewrite;
        CREATE FUNCTION public.breeze_policy_expr_rewrite(expr text, form text) RETURNS text
          LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $f$
        BEGIN
          IF form = '${form}' AND expr IS NOT NULL THEN
            RAISE EXCEPTION USING ERRCODE = 'PPU01', MESSAGE = 'test scanner refuses this text';
          END IF;
          RETURN public.ppc_real_expr_rewrite(expr, form);
        END
        $f$;
      `);
    });
    try {
      return await fn();
    } finally {
      await owner.unsafe(RESTORE_SCANNER);
    }
  }

  async function tamperTriggerCount(): Promise<number> {
    const rows = await owner<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_event_trigger WHERE evtname = 'ppc_tamper'`;
    return rows[0]!.n;
  }

  async function createOldFormTable(name: string) {
    await owner.unsafe(`
      CREATE TABLE public.${name} (id integer, org_id uuid);
      ALTER TABLE public.${name} ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.${name} USING (breeze_has_org_access(org_id));
    `);
  }
  async function createPartitionWithOldPolicies(name: string) {
    await owner.unsafe(`
      CREATE TABLE public.${name} PARTITION OF public.ppc_part FOR VALUES IN (3);
      ALTER TABLE public.${name} ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.${name} USING (breeze_has_org_access(org_id));
    `);
  }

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

  let originalText: StoredPolicy[];

  beforeAll(async () => {
    owner = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    await owner.unsafe(RESTORE_SCANNER);
    shippedScanner = await scannerIdentity();
    await dropOwnerRole();
    await owner.unsafe(DROP_FIXTURES);
    await deleteLedgerRows(LEDGER_NAMES);
    await deleteOutsideLedgerRows();
    await owner.unsafe(CREATE_FIXTURES);
    await owner.unsafe(`CREATE ROLE ${OWNER_ROLE} NOSUPERUSER NOBYPASSRLS NOLOGIN`);
    originalText = await storedText(FIXTURES);
  });

  afterEach(async () => {
    await call(FIXTURES, { form: 'per_row', budget: '10 minutes' });
    expect(await convertedCount(FIXTURES)).toBe(0);
    expect(await remaining(FIXTURES)).toBe(FIXTURE_POLICIES);
  });

  afterAll(async () => {
    // Independent steps: one failing step must not skip the others.
    const errors: unknown[] = [];
    const step = async (fn: () => Promise<unknown>) => {
      try { await fn(); } catch (err) { errors.push(err); }
    };
    await step(() => owner.unsafe('DROP EVENT TRIGGER IF EXISTS ppc_tamper'));
    await step(async () => {
      await owner.unsafe(RESTORE_SCANNER);
      if (!(await scannerIsTheShippedOne())) throw new Error('the scanner function is not the shipped one');
    });
    await step(() => dropOwnerRole());
    await step(() => owner.unsafe(DROP_FIXTURES));
    await step(() => deleteLedgerRows(LEDGER_NAMES));
    await step(() => deleteOutsideLedgerRows());
    await owner.end();
    expect(errors).toEqual([]);
  });

  it('converges every listed table in one pass', async () => {
    const notices = await call(FIXTURES);
    expect(await remaining(FIXTURES)).toBe(0);
    expect(await convertedCount(FIXTURES)).toBe(FIXTURE_POLICIES);
    expect(summary(notices)).toEqual({ converted: FIXTURES.length, skipped: 0, remaining: 0 });
    expect(notices).toHaveLength(1);
  });

  it('per_row over the same tables restores every policy to its original text', async () => {
    await call(FIXTURES);
    expect(await remaining(FIXTURES)).toBe(0);
    const notices = await call(FIXTURES, { form: 'per_row' });
    expect(summary(notices)).toEqual({ converted: FIXTURES.length, skipped: 0, remaining: 0 });
    expect(await convertedCount(FIXTURES)).toBe(0);
    expect(await storedText(FIXTURES)).toEqual(originalText);
  });

  it('skips a locked table, records why, and finishes it on the next pass', async () => {
    const hold = await holdLock('public.ppc_b', 'ACCESS SHARE');
    let ms: number;
    let notices: string[];
    try {
      const t0 = Date.now();
      notices = await call(FIXTURES);
      ms = Date.now() - t0;
      expect(ms).toBeLessThan(2_000);
      expect(await remaining(['ppc_b'])).toBeGreaterThan(0);
      expect(await remaining(['ppc_a', 'ppc_c'])).toBe(0);
      expect(await ledgerStates('ppc_b')).toEqual(expect.arrayContaining([
        expect.objectContaining({ state: 'lock_skipped', last_sqlstate: '55P03' }),
      ]));
    } finally {
      await hold.release();
    }
    // It retried under the back-off before it gave up.
    expect(ms).toBeGreaterThanOrEqual(500);
    expect(summary(notices)).toEqual({ converted: FIXTURES.length - 1, skipped: 1, remaining: 1 });
    expect(notices).toContainEqual(skipNotice('public.ppc_b', '55P03', /canceling statement due to lock timeout/));
    await call(FIXTURES);
    expect(await remaining(FIXTURES)).toBe(0);
    expect(await ledgerStates('ppc_b')).toEqual([
      expect.objectContaining({ policy_name: 'p_select', state: 'per_statement', last_sqlstate: null }),
      expect.objectContaining({ policy_name: 'p_update', state: 'per_statement', last_sqlstate: null }),
    ]);
  });

  it('records a skip on every policy still in the source form, with no original text', async () => {
    await deleteLedgerRows(['ppc_b']);
    const hold = await holdLock('public.ppc_b', 'ACCESS SHARE');
    try {
      await call(['public.ppc_b']);
      await call(['public.ppc_b']);
    } finally {
      await hold.release();
    }
    const rows = await ledgerStates('ppc_b');
    expect(rows.map(({ updated_at: _u, ...r }) => r)).toEqual(['p_select', 'p_update'].map((policy_name) => ({
      table_name: 'ppc_b',
      policy_name,
      state: 'lock_skipped',
      original_qual: null,
      original_with_check: null,
      installed_hash: null,
      attempts: 2,
      last_sqlstate: '55P03',
    })));
  });

  it('returns within budget when every table is held', async () => {
    const holds: Array<{ release: () => Promise<void> }> = [];
    try {
      for (const t of FIXTURES) holds.push(await holdLock(t, 'ACCESS SHARE'));
      const t0 = Date.now();
      const notices = await call(FIXTURES);
      expect(Date.now() - t0).toBeLessThan(FIXTURES.length * 1_000 + 1_000);
      expect(summary(notices)).toEqual({ converted: 0, skipped: FIXTURES.length, remaining: FIXTURES.length });
    } finally {
      await releaseAll(holds);
    }
    expect(await remaining(FIXTURES)).toBe(FIXTURE_POLICIES);
  });

  it('a pass stopped between tables keeps what it committed and the next pass finishes', async () => {
    const notices = await call(FIXTURES, { maxTables: 1 });
    expect(await remaining(FIXTURES)).toBeGreaterThan(0);
    expect(await convertedCount(FIXTURES)).toBeGreaterThan(0);
    expect(summary(notices)).toEqual({ converted: 1, skipped: 0, remaining: FIXTURES.length - 1 });
    await call(FIXTURES);
    expect(await remaining(FIXTURES)).toBe(0);
  });

  it('stops when its time budget is spent, keeps what it committed and reports what remains', async () => {
    const notices = await call(FIXTURES, { budget: '1 microsecond' });
    const seen = summary(notices);
    const remainingTables = await dependent(FIXTURES, ONE_ARG, 'table');
    const convertedTables = await dependent(FIXTURES, THREE_ARG, 'table');
    expect(seen).toEqual({ converted: 1, skipped: 0, remaining: FIXTURES.length - 1 });
    expect({ converted: convertedTables, remaining: remainingTables })
      .toEqual({ converted: seen.converted, remaining: seen.remaining });
    await call(FIXTURES);
    expect(await remaining(FIXTURES)).toBe(0);
  });

  it('a table created with the old form after a pass is converted by the next pass', async () => {
    try {
      await call(FIXTURES);
      await createOldFormTable('ppc_late'); // stands in for a late-enabled extension
      await call([...FIXTURES, 'ppc_late']);
      expect(await remaining([...FIXTURES, 'ppc_late'])).toBe(0);
    } finally {
      await owner.unsafe('DROP TABLE IF EXISTS public.ppc_late');
    }
  });

  it('a partition created between passes is converted by the next pass', async () => {
    try {
      await call(FIXTURES);
      await createPartitionWithOldPolicies('ppc_part_p3');
      expect(await remaining(PPC_TREE)).toBe(1);
      await call(PPC_TREE);
      expect(await remaining(PPC_TREE)).toBe(0);
    } finally {
      await owner.unsafe('DROP TABLE IF EXISTS public.ppc_part_p3');
    }
  });

  it('records a verification failure and still converts the tables after it in the same pass', async () => {
    // A converted and restored table has ledger rows with original text.
    await call(['public.ppc_a']);
    await call(['public.ppc_a'], { form: 'per_row' });
    const before = await ledgerStates('ppc_a');
    expect(before.map((r) => r.state)).toEqual(['per_row', 'per_row']);

    const notices = await withTamperTrigger(() => call(FIXTURES, {
      session: [`SET ppc.tamper_mode = 'verify'`, `SET ppc.tamper_table = 'public.ppc_a'`],
    }));
    expect(await tamperTriggerCount()).toBe(0);

    expect(await remaining(['ppc_a'])).toBe(2);
    expect(await remaining(FIXTURES.filter((t) => t !== 'public.ppc_a'))).toBe(0);
    expect(summary(notices)).toEqual({ converted: FIXTURES.length - 1, skipped: 1, remaining: 1 });
    const after = await ledgerStates('ppc_a');
    expect(after.map(({ updated_at: _u, ...r }) => r)).toEqual(before.map(({ updated_at: _u, ...r }) => ({
      ...r, state: 'verify_failed', attempts: r.attempts + 1, last_sqlstate: 'PPV01',
    })));
    for (const [i, row] of after.entries()) expect(row.updated_at > before[i]!.updated_at).toBe(true);
  });

  it('records any other error with its SQLSTATE and still converts the tables after it in the same pass', async () => {
    await deleteLedgerRows(['ppc_a']);
    const notices = await withTamperTrigger(() => call(FIXTURES, {
      session: [`SET ppc.tamper_mode = '22012'`, `SET ppc.tamper_table = 'public.ppc_a'`],
    }));
    expect(await tamperTriggerCount()).toBe(0);

    expect(await remaining(['ppc_a'])).toBe(2);
    expect(await remaining(FIXTURES.filter((t) => t !== 'public.ppc_a'))).toBe(0);
    expect(summary(notices)).toEqual({ converted: FIXTURES.length - 1, skipped: 1, remaining: 1 });
    expect(notices).toContainEqual(skipNotice('public.ppc_a', '22012', /test trigger refuses this policy change/));
    expect((await ledgerStates('ppc_a')).map(({ updated_at: _u, ...r }) => r)).toEqual(
      ['p_select', 'p_update'].map((policy_name) => ({
        table_name: 'ppc_a', policy_name, state: 'error', original_qual: null, original_with_check: null,
        installed_hash: null, attempts: 1, last_sqlstate: '22012',
      })),
    );
  });

  it('records a restore conflict and leaves the recorded text and hash alone', async () => {
    try {
      await call(['public.ppc_c']);
      await asSystem(`
        UPDATE public.breeze_policy_predicate_ledger SET installed_hash = 'x'
         WHERE table_schema = 'public' AND table_name = 'ppc_c' AND policy_name = 'p_select'
      `);
      const before = await ledgerStates('ppc_c');
      const text = await storedText(['public.ppc_c']);

      const notices = await call(FIXTURES, { form: 'per_row' });
      expect(summary(notices)).toEqual({ converted: 0, skipped: 1, remaining: 1 });
      expect(await storedText(['public.ppc_c'])).toEqual(text);
      const after = await ledgerStates('ppc_c');
      expect(after.map(({ updated_at: _u, ...r }) => r)).toEqual(before.map(({ updated_at: _u, ...r }) => ({
        ...r, state: 'conflict', attempts: r.attempts + 1, last_sqlstate: 'PPC01',
      })));
      expect(after.find((r) => r.policy_name === 'p_select')!.installed_hash).toBe('x');
    } finally {
      // Without the tampered rows the restore in afterEach goes through.
      await deleteLedgerRows(['ppc_c']);
    }
  });

  it.each(['repeatable read', 'serializable'])(
    'in a %s session it attempts no table, writes no ledger row and sends one notice',
    async (level) => {
      const ledgerBefore = await ledgerRows(LEDGER_NAMES);
      const notices = await call(FIXTURES, { session: [`SET default_transaction_isolation = '${level}'`] });
      expect(notices).toEqual([ISOLATION_NOTICE]);
      expect(await remaining(FIXTURES)).toBe(FIXTURE_POLICIES);
      expect(await ledgerRows(LEDGER_NAMES)).toEqual(ledgerBefore);
    },
  );

  it('refusing a repeatable read transaction leaves the caller\'s search path as it was', async () => {
    const notices: string[] = [];
    const client = postgres(DATABASE_URL, { max: 1, onnotice: collectNotices(notices) });
    try {
      const seen = await client.begin('isolation level repeatable read', async (tx) => {
        await tx.unsafe(`SET LOCAL search_path = public, pg_catalog`);
        await tx.unsafe(callSql(FIXTURES));
        const [row] = await tx<{ search_path: string }[]>`SELECT current_setting('search_path') AS search_path`;
        return row;
      });
      expect(seen).toEqual({ search_path: 'public, pg_catalog' });
      expect(notices).toEqual([ISOLATION_NOTICE]);
    } finally {
      await client.end();
    }
  });

  it('inside an outer transaction block it fails with PostgreSQL\'s own error and changes nothing', async () => {
    const ledgerBefore = await ledgerRows(LEDGER_NAMES);
    const client = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    let outcome: unknown = 'succeeded';
    try {
      await client.begin(async (tx) => { await tx.unsafe(callSql(FIXTURES)); });
    } catch (err) {
      const e = err as { code?: string; message: string };
      outcome = { code: e.code, message: e.message };
    } finally {
      await client.end();
    }
    expect(outcome).toEqual({ code: '2D000', message: 'invalid transaction termination' });
    expect(await remaining(FIXTURES)).toBe(FIXTURE_POLICIES);
    expect(await ledgerRows(LEDGER_NAMES)).toEqual(ledgerBefore);
  });

  it('leaves the caller\'s scope and lock_timeout as they were when it commits nothing', async () => {
    const client = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    try {
      const seen = await client.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL breeze.scope = 'organization'`);
        await tx.unsafe(`SET LOCAL lock_timeout = '5s'`);
        await tx.unsafe(`SET LOCAL search_path = public, pg_catalog`);
        await tx.unsafe(callSql(FIXTURES, { maxTables: 0 }));
        const [row] = await tx<{ scope: string; lock_timeout: string; search_path: string }[]>`
          SELECT current_setting('breeze.scope') AS scope, current_setting('lock_timeout') AS lock_timeout,
                 current_setting('search_path') AS search_path
        `;
        return row;
      });
      expect(seen).toEqual({ scope: 'organization', lock_timeout: '5s', search_path: 'public, pg_catalog' });
    } finally {
      await client.end();
    }
  });

  it('refuses an unknown form or a missing budget before it attempts any table', async () => {
    const ledgerBefore = await ledgerRows(LEDGER_NAMES);
    await expect(call(FIXTURES, { form: 'sideways' })).rejects.toMatchObject({ code: '22023' });
    const client = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    try {
      await expect(client.unsafe(
        `CALL public.breeze_policy_predicates_converge(${regclassArray(FIXTURES)}, 'per_statement', NULL)`,
      )).rejects.toMatchObject({ code: '22023' });
    } finally {
      await client.end();
    }
    expect(await remaining(FIXTURES)).toBe(FIXTURE_POLICIES);
    expect(await ledgerRows(LEDGER_NAMES)).toEqual(ledgerBefore);
  });

  it('runs through the migration runner path: simple protocol, pinned connection, session scope', async () => {
    const file = "-- @no-transaction\nCALL public.breeze_policy_predicates_converge(ARRAY['public.ppc_a'::regclass]);\n";
    expect(hasNoTransactionDirective(file)).toBe(true);
    const statements = splitSqlStatements(file);
    expect(statements).toHaveLength(1);
    const notices: string[] = [];
    const client = postgres(DATABASE_URL, { max: 1, max_lifetime: 0, onnotice: collectNotices(notices) });
    try {
      await client.unsafe(migrationSessionSql('session'));
      for (const statement of statements) await client.unsafe(statement);
      await client.unsafe(MIGRATION_SESSION_RESET_SQL);
    } finally {
      await client.end();
    }
    expect(await remaining(['ppc_a'])).toBe(0);
    expect(summary(notices)).toEqual({ converted: 1, skipped: 0, remaining: 0 });
  });

  describe('as a non-superuser owner of the tables', () => {
    const OWNED = ['public.ppc_a', 'public.ppc_c'];

    async function asRoleSetup(statements: string[]) {
      for (const s of statements) await owner.unsafe(s);
    }
    async function undo(statements: string[]) {
      const errors: unknown[] = [];
      for (const s of statements) {
        try { await owner.unsafe(s); } catch (err) { errors.push(err); }
      }
      return errors;
    }
    const roleSession = [`SET breeze.scope = 'organization'`, `SET ROLE ${OWNER_ROLE}`];
    const ownTables = OWNED.map((t) => `ALTER TABLE ${t} OWNER TO ${OWNER_ROLE}`);
    const giveBack = OWNED.map((t) => `ALTER TABLE ${t} OWNER TO CURRENT_USER`);
    const grantRoutines = ROUTINES_FOR_ROLE.map((r) => `GRANT EXECUTE ON ${r} TO ${OWNER_ROLE}`);
    const revokeRoutines = ROUTINES_FOR_ROLE.map((r) => `REVOKE ALL ON ${r} FROM ${OWNER_ROLE}`);
    const grantLedger = `GRANT SELECT, INSERT, UPDATE, DELETE ON public.breeze_policy_predicate_ledger TO ${OWNER_ROLE}`;
    const revokeLedger = `REVOKE ALL ON public.breeze_policy_predicate_ledger FROM ${OWNER_ROLE}`;

    it('elects system scope again after each commit for its ledger writes under forced row security', async () => {
      await deleteLedgerRows(['ppc_a', 'ppc_c']);
      let cleanupErrors: unknown[] = [];
      try {
        await asRoleSetup([...ownTables, ...grantRoutines, grantLedger]);
        // ppc_a converts and commits first; the skip of ppc_c is written in
        // the next transaction.
        const hold = await holdLock('public.ppc_c', 'ACCESS SHARE');
        let notices: string[];
        try {
          notices = await call(OWNED, { session: roleSession });
        } finally {
          await hold.release();
        }
        expect(summary(notices)).toEqual({ converted: 1, skipped: 1, remaining: 1 });
        expect(await remaining(['ppc_a'])).toBe(0);
        expect(await remaining(['ppc_c'])).toBe(2);
        expect((await ledgerStates('ppc_a')).map((r) => r.state)).toEqual(['per_statement', 'per_statement']);
        expect((await ledgerStates('ppc_c')).map((r) => [r.state, r.last_sqlstate, r.attempts])).toEqual([
          ['lock_skipped', '55P03', 1], ['lock_skipped', '55P03', 1],
        ]);

        const second = await call(OWNED, { session: roleSession });
        expect(summary(second)).toEqual({ converted: 1, skipped: 0, remaining: 0 });
        expect((await ledgerStates('ppc_c')).map((r) => [r.state, r.last_sqlstate, r.attempts])).toEqual([
          ['per_statement', null, 2], ['per_statement', null, 2],
        ]);
      } finally {
        cleanupErrors = await undo([revokeLedger, ...revokeRoutines, ...giveBack]);
      }
      expect(cleanupErrors).toEqual([]);
    });

    it('reports a skip it cannot record and still finishes the pass', async () => {
      await deleteLedgerRows(['ppc_a', 'ppc_c']);
      let cleanupErrors: unknown[] = [];
      try {
        // No privilege on the ledger: the rewriter's ledger write fails, and
        // so does the record of the skip.
        await asRoleSetup([...ownTables, ...grantRoutines]);
        const notices = await call(OWNED, { session: roleSession });
        expect(summary(notices)).toEqual({ converted: 0, skipped: 2, remaining: 2 });
        expect(notices).toEqual(expect.arrayContaining([
          expect.stringMatching(/^breeze_policy_predicates_converge: could not record the skip of public[.]ppc_a in the ledger \(SQLSTATE 42501: permission denied for table breeze_policy_predicate_ledger\)$/),
          expect.stringMatching(/^breeze_policy_predicates_converge: could not record the skip of public[.]ppc_c in the ledger \(SQLSTATE 42501: permission denied for table breeze_policy_predicate_ledger\)$/),
        ]));
        expect(await remaining(OWNED)).toBe(4);
        expect(await ledgerRows(['ppc_a', 'ppc_c'])).toEqual([]);
      } finally {
        cleanupErrors = await undo([...revokeRoutines, ...giveBack]);
      }
      expect(cleanupErrors).toEqual([]);
    });
  });

  it('commits each table before it waits on the next one', async () => {
    const hold = await holdLock('public.ppc_b', 'ACCESS SHARE');
    const probe = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    let pid: number | undefined;
    let running: Promise<string[]> | undefined;
    try {
      running = call(FIXTURES, {
        beforeCall: async (client) => {
          pid = (await client<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
        },
      });
      // Wait until the call is queued behind the held lock on ppc_b, which
      // it reaches only after ppc_a.
      let waiting = false;
      const deadline = Date.now() + 5_000;
      while (!waiting && Date.now() < deadline) {
        if (pid !== undefined) {
          const rows = await owner`
            SELECT 1 FROM pg_locks WHERE pid = ${pid} AND relation = 'public.ppc_b'::regclass AND NOT granted
          `;
          waiting = rows.length > 0;
        }
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      const heldOnA = await owner<{ mode: string }[]>`
        SELECT mode FROM pg_locks WHERE pid = ${pid!} AND relation = 'public.ppc_a'::regclass
      `;
      const readA = await probe.begin(async (tx) => {
        await tx`SET LOCAL lock_timeout = '50ms'`;
        await tx`SELECT count(*) FROM public.ppc_a`;
      }).then(() => 'read', (err: { code?: string }) => ({ code: err.code }));
      expect(heldOnA).toEqual([]);
      expect(readA).toBe('read');
      expect(await remaining(['ppc_a'])).toBe(0);
    } finally {
      await hold.release();
      await running?.catch(() => undefined);
      await probe.end();
    }
  });

  it('pins its own search path and leaves the caller\'s as it was', async () => {
    try {
      // Operators that shadow the built-in ones for a session that puts
      // ppc_shadow before pg_catalog.
      await owner.unsafe(`
        CREATE SCHEMA ppc_shadow;
        CREATE FUNCTION ppc_shadow.never_equal(oid, oid) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT false';
        CREATE OPERATOR ppc_shadow.= (LEFTARG = oid, RIGHTARG = oid, FUNCTION = ppc_shadow.never_equal);
        CREATE FUNCTION ppc_shadow.always_differ(text, text) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true';
        CREATE OPERATOR ppc_shadow.<> (LEFTARG = text, RIGHTARG = text, FUNCTION = ppc_shadow.always_differ);
      `);
      const paths: string[] = [];
      const showPath = async (client: Sql) => {
        paths.push((await client.unsafe<{ search_path: string }[]>('SHOW search_path'))[0]!.search_path);
      };
      const notices = await call(FIXTURES, {
        session: ['SET search_path = ppc_shadow, pg_catalog, public'],
        beforeCall: showPath,
        afterCall: showPath,
      });
      expect(paths).toEqual(['ppc_shadow, pg_catalog, public', 'ppc_shadow, pg_catalog, public']);
      expect(summary(notices)).toEqual({ converted: FIXTURES.length, skipped: 0, remaining: 0 });
      expect(await remaining(FIXTURES)).toBe(0);
    } finally {
      await owner.unsafe('DROP SCHEMA IF EXISTS ppc_shadow CASCADE');
    }
  });

  it('ends the pass with a notice, not an error, when it cannot read the catalog', async () => {
    // The catalog read for the next table, and the final count, wait on this
    // lock under the pass's lock_timeout.
    const hold = await holdLock('pg_catalog.pg_depend', 'ACCESS EXCLUSIVE', 10_000);
    const timing = { ms: 0 };
    let notices: string[];
    try {
      notices = await call(FIXTURES, { timing });
    } finally {
      await hold.release();
    }
    expect(timing.ms).toBeLessThan(2_000);
    expect(notices).toEqual([
      expect.stringMatching(
        /^breeze_policy_predicates_converge: stopped; the next table could not be read \(SQLSTATE 55P03: .+\)$/,
      ),
      expect.stringMatching(SUMMARY_UNREAD),
    ]);
    expect(SUMMARY_UNREAD.exec(notices.at(-1)!)!.slice(1)).toEqual(['0', '0', '55P03']);
    expect(await remaining(FIXTURES)).toBe(FIXTURE_POLICIES);
  });

  it('records a cancelled table, attempts no further table and returns without an error', async () => {
    await deleteLedgerRows(['ppc_a']);
    const others = LEDGER_NAMES.filter((n) => n !== 'ppc_a');
    const othersBefore = await ledgerRows(others);
    // ppc_a is the first table. The statement timeout fires while the call
    // is in ppc_a's lock steps, which last about 0.8 s.
    const hold = await holdLock('public.ppc_a', 'ACCESS SHARE');
    let notices: string[];
    let afterwards: unknown;
    try {
      notices = await call(FIXTURES, {
        session: [`SET statement_timeout = '300ms'`],
        afterCall: async (client) => { afterwards = (await client`SELECT 1 AS one`)[0]; },
      });
    } finally {
      await hold.release();
    }
    expect(afterwards).toEqual({ one: 1 });
    expect(notices).toEqual([
      skipNotice('public.ppc_a', '57014', /canceling statement due to statement timeout/),
      expect.stringMatching(SUMMARY),
    ]);
    expect(summary(notices)).toEqual({ converted: 0, skipped: 1, remaining: FIXTURES.length });
    expect((await ledgerStates('ppc_a')).map((r) => [r.policy_name, r.state, r.last_sqlstate, r.attempts])).toEqual([
      ['p_select', 'error', '57014', 1], ['p_update', 'error', '57014', 1],
    ]);
    expect(await remaining(FIXTURES)).toBe(FIXTURE_POLICIES);
    expect(await ledgerRows(others)).toEqual(othersBefore);
  });

  it('counts every attempted table once, and a table it could not change as skipped', async () => {
    try {
      await owner.unsafe(`
        CREATE TABLE public.ppc_unsupported (id integer, org_text text);
        ALTER TABLE public.ppc_unsupported ENABLE ROW LEVEL SECURITY;
        CREATE POLICY p ON public.ppc_unsupported USING (breeze_has_org_access(org_text::uuid));
      `);
      const notices = await call([...FIXTURES, 'public.ppc_unsupported']);
      const seen = summary(notices);
      expect(seen).toEqual({ converted: FIXTURES.length, skipped: 1, remaining: 1 });
      expect(seen.converted + seen.skipped).toBe(FIXTURES.length + 1);
      expect(notices).toContain(
        'breeze_policy_predicates_converge: skipped public.ppc_unsupported; no policy on it can be changed',
      );
      expect((await ledgerStates('ppc_unsupported')).map((r) => r.state)).toEqual(['unsupported_argument']);
    } finally {
      await owner.unsafe('DROP TABLE IF EXISTS public.ppc_unsupported');
    }
  });

  it('does not lock a table on which no policy can be changed, and records it once', async () => {
    let hold: { release: () => Promise<void> } | undefined;
    try {
      await deleteLedgerRows(['ppc_nochange']);
      await owner.unsafe(`
        CREATE TABLE public.ppc_nochange (id integer, org_text text);
        ALTER TABLE public.ppc_nochange ENABLE ROW LEVEL SECURITY;
        CREATE POLICY p ON public.ppc_nochange USING (breeze_has_org_access(org_text::uuid));
      `);
      const [row] = await owner<{ oid: number }[]>`SELECT 'public.ppc_nochange'::regclass::oid::int8::float8 AS oid`;
      // Any lock request for the table would queue behind this hold.
      hold = await holdLock('public.ppc_nochange', 'ACCESS SHARE');
      const watch = { oids: [row!.oid] };
      const first = await callWatchingLocks(['public.ppc_nochange'], {}, watch);
      const afterFirst = await ledgerStates('ppc_nochange');
      const second = await callWatchingLocks(['public.ppc_nochange'], {}, watch);

      expect(first.locks).toEqual([]);
      expect(second.locks).toEqual([]);
      for (const notices of [first.notices, second.notices]) {
        expect(notices).toEqual([
          'breeze_policy_predicates_converge: skipped public.ppc_nochange; no policy on it can be changed',
          expect.stringMatching(SUMMARY),
        ]);
        expect(summary(notices)).toEqual({ converted: 0, skipped: 1, remaining: 1 });
      }
      expect(afterFirst.map(({ updated_at: _u, ...r }) => r)).toEqual([{
        table_name: 'ppc_nochange', policy_name: 'p', state: 'unsupported_argument',
        original_qual: null, original_with_check: null, installed_hash: null, attempts: 1, last_sqlstate: 'PPU01',
      }]);
      // A repeated pass leaves the row as it was.
      expect(await ledgerStates('ppc_nochange')).toEqual(afterFirst);
    } finally {
      await hold?.release();
      await owner.unsafe('DROP TABLE IF EXISTS public.ppc_nochange');
    }
  });

  it('moves an earlier ledger row of such a policy to unsupported_argument and keeps its text and hash', async () => {
    try {
      await deleteLedgerRows(['ppc_nochange']);
      await owner.unsafe(`
        CREATE TABLE public.ppc_nochange (id integer, org_text text);
        ALTER TABLE public.ppc_nochange ENABLE ROW LEVEL SECURITY;
        CREATE POLICY p ON public.ppc_nochange USING (breeze_has_org_access(org_text::uuid));
      `);
      await asSystem(`
        INSERT INTO public.breeze_policy_predicate_ledger
          (table_schema, table_name, policy_name, state, original_qual, original_with_check, installed_hash,
           attempts, last_sqlstate, updated_at)
        VALUES ('public', 'ppc_nochange', 'p', 'lock_skipped', 'recorded text', NULL, 'recorded hash', 3, '55P03', now())
      `);
      const notices = await call(['public.ppc_nochange']);
      expect(summary(notices)).toEqual({ converted: 0, skipped: 1, remaining: 1 });
      expect((await ledgerStates('ppc_nochange')).map(({ updated_at: _u, ...r }) => r)).toEqual([{
        table_name: 'ppc_nochange', policy_name: 'p', state: 'unsupported_argument',
        original_qual: 'recorded text', original_with_check: null, installed_hash: 'recorded hash',
        attempts: 4, last_sqlstate: 'PPU01',
      }]);
    } finally {
      await owner.unsafe('DROP TABLE IF EXISTS public.ppc_nochange');
    }
  });

  it('still locks and converts a table with one policy it can change and one it cannot', async () => {
    let hold: { release: () => Promise<void> } | undefined;
    try {
      await deleteLedgerRows(['ppc_mixed_unsupported']);
      await owner.unsafe(`
        CREATE TABLE public.ppc_mixed_unsupported (id integer, org_id uuid, org_text text);
        ALTER TABLE public.ppc_mixed_unsupported ENABLE ROW LEVEL SECURITY;
        CREATE POLICY p_bad ON public.ppc_mixed_unsupported FOR SELECT USING (breeze_has_org_access(org_text::uuid));
        CREATE POLICY p_ok ON public.ppc_mixed_unsupported FOR UPDATE USING (breeze_has_org_access(org_id));
      `);
      hold = await holdLock('public.ppc_mixed_unsupported', 'ACCESS SHARE');
      const held = await call(['public.ppc_mixed_unsupported']);
      await hold.release();
      hold = undefined;
      expect(summary(held)).toEqual({ converted: 0, skipped: 1, remaining: 1 });
      expect(held).toContainEqual(skipNotice('public.ppc_mixed_unsupported', '55P03'));

      const notices = await call(['public.ppc_mixed_unsupported']);
      expect(summary(notices)).toEqual({ converted: 1, skipped: 0, remaining: 1 });
      expect(await dependent(['ppc_mixed_unsupported'], THREE_ARG, 'policy')).toBe(1);
      expect(await dependent(['ppc_mixed_unsupported'], ONE_ARG, 'policy')).toBe(1);
      expect((await ledgerStates('ppc_mixed_unsupported')).map((r) => [r.policy_name, r.state, r.last_sqlstate, r.attempts]))
        .toEqual([['p_bad', 'unsupported_argument', 'PPU01', 2], ['p_ok', 'per_statement', null, 2]]);
    } finally {
      await hold?.release();
      await owner.unsafe('DROP TABLE IF EXISTS public.ppc_mixed_unsupported');
    }
  });

  describe('considers only tables in schema public that are not temporary', () => {
    const UNLOGGED = 'public.ppc_unlogged';
    const THREE_ARG_CALL =
      'public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids()))';

    // Creates the temporary table on the calling session, the table in the
    // other schema and the unlogged table, each with a policy in the source
    // form for `form`, holds ACCESS SHARE on the temporary table and the
    // other-schema table from other sessions, and runs the call with those
    // two added to `tables`. `locks` covers those two tables only.
    async function callBesideOutsideTables(tables: string[] | null, form: 'per_statement' | 'per_row') {
      const expr = form === 'per_statement' ? 'breeze_has_org_access(org_id)' : THREE_ARG_CALL;
      await owner.unsafe(`
        CREATE SCHEMA ${OTHER_SCHEMA};
        CREATE TABLE ${OTHER_SCHEMA}.${OTHER_TABLE} (id integer, org_id uuid);
        ALTER TABLE ${OTHER_SCHEMA}.${OTHER_TABLE} ENABLE ROW LEVEL SECURITY;
        CREATE POLICY p ON ${OTHER_SCHEMA}.${OTHER_TABLE} USING (${expr});
        CREATE UNLOGGED TABLE ${UNLOGGED} (id integer, org_id uuid);
        ALTER TABLE ${UNLOGGED} ENABLE ROW LEVEL SECURITY;
        CREATE POLICY p ON ${UNLOGGED} USING (${expr});
      `);
      const holds: Array<{ release: () => Promise<void> }> = [];
      // Released before the calling session ends, which drops its
      // temporary table and would otherwise wait for the hold.
      let tempHold: { release: () => Promise<void> } | undefined;
      const watch = { oids: [] as number[] };
      let tempPolicies: string[] = [];
      try {
        const otherTable = `${OTHER_SCHEMA}.${OTHER_TABLE}`;
        holds.push(await holdLock(otherTable, 'ACCESS SHARE'));
        const [rel] = await owner<{ oid: number }[]>`SELECT ${otherTable}::regclass::oid::int8::float8 AS oid`;
        watch.oids.push(rel!.oid);
        const tableList = tables === null ? null : [...tables, `pg_temp.${TEMP_TABLE}`, otherTable];
        const run = await callWatchingLocks(tableList, {
          form,
          beforeCall: async (client) => {
            await client.unsafe(`
              CREATE TEMP TABLE ${TEMP_TABLE} (id integer, org_id uuid);
              ALTER TABLE ${TEMP_TABLE} ENABLE ROW LEVEL SECURITY;
              CREATE POLICY p ON ${TEMP_TABLE} USING (${expr});
            `);
            const [temp] = await client<{ oid: number; schema: string }[]>`
              SELECT c.oid::int8::float8 AS oid, n.nspname AS schema
                FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE c.oid = ${`pg_temp.${TEMP_TABLE}`}::regclass
            `;
            tempHold = await holdLock(`${temp!.schema}.${TEMP_TABLE}`, 'ACCESS SHARE');
            watch.oids.push(temp!.oid);
          },
          afterCall: async (client) => {
            tempPolicies = (await client<{ fn: string }[]>`
              SELECT CASE WHEN d.refobjid = ${ONE_ARG}::regprocedure THEN ${ONE_ARG} ELSE ${THREE_ARG} END AS fn
                FROM pg_policy p
                JOIN pg_depend d ON d.classid = 'pg_policy'::regclass AND d.objid = p.oid
                                AND d.refclassid = 'pg_proc'::regclass
               WHERE p.polrelid = ${`pg_temp.${TEMP_TABLE}`}::regclass
                 AND d.refobjid IN (${ONE_ARG}::regprocedure, ${THREE_ARG}::regprocedure)
            `).map((r) => r.fn);
            const h = tempHold;
            tempHold = undefined;
            await h?.release();
          },
        }, watch);
        const [inSource] = await owner<{ other: number; unlogged: number }[]>`
          SELECT count(*) FILTER (WHERE p.polrelid = ${`${OTHER_SCHEMA}.${OTHER_TABLE}`}::regclass)::int AS other,
                 count(*) FILTER (WHERE p.polrelid = ${UNLOGGED}::regclass)::int AS unlogged
            FROM pg_policy p
            JOIN pg_depend d ON d.classid = 'pg_policy'::regclass AND d.objid = p.oid
           WHERE d.refclassid = 'pg_proc'::regclass
             AND d.refobjid = ${form === 'per_statement' ? ONE_ARG : THREE_ARG}::regprocedure
        `;
        return {
          ...run,
          tempPolicies,
          otherStillInSourceForm: inSource!.other === 1,
          unloggedStillInSourceForm: inSource!.unlogged === 1,
        };
      } finally {
        await releaseAll(tempHold === undefined ? holds : [tempHold, ...holds]);
      }
    }

    afterEach(async () => {
      await owner.unsafe(`DROP SCHEMA IF EXISTS ${OTHER_SCHEMA} CASCADE`);
      await owner.unsafe(`DROP TABLE IF EXISTS ${UNLOGGED}`);
      await deleteOutsideLedgerRows();
      await deleteLedgerRows(['ppc_unlogged']);
    });

    it('attempts an unlogged table and never a temporary or other-schema one; remaining counts only what it can visit', async () => {
      const run = await callBesideOutsideTables(['public.ppc_a', UNLOGGED], 'per_statement');
      expect(run.locks).toEqual([]);
      expect(run.notices).toEqual([expect.stringMatching(SUMMARY)]);
      expect(summary(run.notices)).toEqual({ converted: 2, skipped: 0, remaining: 0 });
      expect(run.tempPolicies).toEqual([ONE_ARG]);
      expect(run.otherStillInSourceForm).toBe(true);
      expect(run.unloggedStillInSourceForm).toBe(false);
      expect(await outsideLedgerRows()).toEqual([]);
      expect((await ledgerStates('ppc_unlogged')).map((r) => r.state)).toEqual(['per_statement']);
      expect(await remaining(['ppc_a', 'ppc_unlogged'])).toBe(0);
    });

    // Public relations outside this file's fixtures whose policies are in the
    // statement-context form already, for example a partition created after
    // the partition functions began writing that form.
    const preexistingStatementContext = async () =>
      (await dependentPublicTables(THREE_ARG)).filter((t) => !t.startsWith('public.ppc_'));
    const bareName = (t: string) => t.replace(/^public\./, '');
    const ledgerKey = (r: LedgerRow) => `${r.table_name}.${r.policy_name}`;

    it('with no list attempts an unlogged table and never a temporary or other-schema one', async () => {
      // With no list the call visits every public table in the source form,
      // which for per_row is the statement-context form: the unlogged fixture
      // and every table already in that form. Those tables are recorded first
      // and put back as they were afterwards.
      const preexisting = await preexistingStatementContext();
      const preexistingText = await storedText(preexisting);
      const preexistingLedger = await ledgerRows(preexisting.map(bareName));

      let failure: unknown;
      try {
        const run = await callBesideOutsideTables(null, 'per_row');
        expect(run.locks).toEqual([]);
        expect(run.notices).toEqual([expect.stringMatching(SUMMARY)]);
        expect(summary(run.notices)).toEqual({ converted: 1 + preexisting.length, skipped: 0, remaining: 0 });
        expect(run.tempPolicies).toEqual([THREE_ARG]);
        expect(run.otherStillInSourceForm).toBe(true);
        expect(run.unloggedStillInSourceForm).toBe(false);
        expect(await outsideLedgerRows()).toEqual([]);
        expect((await ledgerStates('ppc_unlogged')).map((r) => r.state)).toEqual(['per_row']);
        expect(await dependent(preexisting, THREE_ARG, 'table')).toBe(0);
      } catch (err) {
        failure = err;
      }

      // Put the tables that were already in the statement-context form back
      // exactly. Independent steps: one failing step does not skip the others.
      const problems: string[] = [];
      const step = async (what: string, fn: () => Promise<unknown>) => {
        try { await fn(); } catch (err) { problems.push(`${what}: ${err instanceof Error ? err.message : String(err)}`); }
      };
      if (preexisting.length > 0) {
        const differing = async () => {
          const now = await storedText(preexisting);
          return preexisting.filter((t) => {
            const pick = (rows: StoredPolicy[]) => JSON.stringify(rows.filter((r) => r.tbl === t));
            return pick(now) !== pick(preexistingText);
          });
        };
        const restore = (tables: string[]) =>
          call(tables, { form: 'per_statement', budget: '2 minutes', session: [`SET statement_timeout = '180s'`] });
        await step('restore', () => restore(preexisting));
        await step('restore what the first pass left', async () => {
          const left = await differing();
          if (left.length > 0) await restore(left);
        });
        await step('delete the ledger rows this test created', async () => {
          const before = new Set(preexistingLedger.map(ledgerKey));
          const created = (await ledgerRows(preexisting.map(bareName))).filter((r) => !before.has(ledgerKey(r)));
          for (const r of created) {
            await owner.begin(async (tx) => {
              await tx`SELECT set_config('breeze.scope', 'system', true)`;
              await tx`
                DELETE FROM public.breeze_policy_predicate_ledger
                 WHERE table_schema = 'public' AND table_name = ${r.table_name} AND policy_name = ${r.policy_name}
              `;
            });
          }
        });
        await step('ledger rows that existed before keep their recorded text and state', async () => {
          const now = new Map((await ledgerRows(preexisting.map(bareName))).map((r) => [ledgerKey(r), r]));
          for (const was of preexistingLedger) {
            const is = now.get(ledgerKey(was));
            const pick = (r: LedgerRow | undefined) => (r === undefined ? null : {
              state: r.state, original_qual: r.original_qual, original_with_check: r.original_with_check,
              installed_hash: r.installed_hash,
            });
            if (JSON.stringify(pick(is)) !== JSON.stringify(pick(was))) {
              problems.push(`ledger row ${ledgerKey(was)} was ${JSON.stringify(pick(was))}, now ${JSON.stringify(pick(is))}`);
            }
          }
        });
        // Only the bookkeeping columns are written back; the text, state and
        // hash were compared above.
        await step('write back the attempt count and times of the ledger rows that existed before', async () => {
          if (preexistingLedger.length === 0) return;
          await owner.begin(async (tx) => {
            await tx`SELECT set_config('breeze.scope', 'system', true)`;
            await tx`
              UPDATE public.breeze_policy_predicate_ledger l
                 SET attempts = r.attempts, last_sqlstate = r.last_sqlstate, updated_at = r.updated_at::timestamptz
                FROM jsonb_to_recordset(${JSON.stringify(preexistingLedger)}::jsonb) AS r(
                       table_name text, policy_name text, state text, original_qual text, original_with_check text,
                       installed_hash text, attempts integer, last_sqlstate text, updated_at text)
               WHERE l.table_schema = 'public' AND l.table_name = r.table_name AND l.policy_name = r.policy_name
            `;
          });
        });
        await step('compare with the record', async () => {
          const textLeft = await differing();
          if (textLeft.length > 0) problems.push(`stored policy text differs on ${textLeft.join(', ')}`);
          const ledgerNow = await ledgerRows(preexisting.map(bareName));
          if (JSON.stringify(ledgerNow) !== JSON.stringify(preexistingLedger)) {
            problems.push(`ledger rows differ: was ${JSON.stringify(preexistingLedger)}, now ${JSON.stringify(ledgerNow)}`);
          }
          const setNow = await preexistingStatementContext();
          if (JSON.stringify(setNow) !== JSON.stringify(preexisting)) {
            problems.push(`statement-context tables were ${preexisting.join(', ')}, now ${setNow.join(', ')}`);
          }
        });
      }
      if (problems.length > 0) {
        throw new Error(
          `the tables already in the statement-context form were not put back:\n${problems.join('\n')}`
          + (failure === undefined ? '' : `\n(the test itself also failed: ${String(failure)})`),
        );
      }
      if (failure !== undefined) throw failure;
    }, 600_000);
  });

  it('reports the rewriter changing no policy when the policy changed after the pre-check', async () => {
    await deleteLedgerRows(['ppc_b']);
    // The call reads ppc_b's policies, cannot lock the table, and sleeps
    // before its next attempt; during that sleep the holder changes both
    // policies so that neither calls the helper, and commits.
    const hold = await holdLock('public.ppc_b', 'ACCESS SHARE');
    let pid: number | undefined;
    let finished = false;
    let running: Promise<string[]> | undefined;
    let sawSleep = false;
    try {
      running = call(['public.ppc_b'], {
        beforeCall: async (client) => {
          pid = (await client<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
        },
      }).finally(() => { finished = true; });
      sawSleep = await waitForBackOffSleep(() => pid, () => finished);
      if (sawSleep) {
        await hold.commitWith(`
          ALTER POLICY p_select ON public.ppc_b USING (org_id IS NOT NULL);
          ALTER POLICY p_update ON public.ppc_b USING (org_id IS NOT NULL) WITH CHECK (org_id IS NOT NULL);
        `);
      }
      const notices = await running;
      expect(sawSleep, 'the call was not seen in its back-off sleep, so the policies were not changed in the window')
        .toBe(true);
      expect(notices).toEqual([
        'breeze_policy_predicates_converge: skipped public.ppc_b; the rewriter changed no policy',
        expect.stringMatching(SUMMARY),
      ]);
      expect(summary(notices)).toEqual({ converted: 0, skipped: 1, remaining: 0 });
      expect(await ledgerStates('ppc_b')).toEqual([]);
    } finally {
      await hold.release();
      await running?.catch(() => undefined);
      await owner.unsafe(`
        ALTER POLICY p_select ON public.ppc_b USING (breeze_has_org_access(org_id));
        ALTER POLICY p_update ON public.ppc_b
          USING (breeze_has_org_access(org_id)) WITH CHECK (breeze_has_org_access(org_id));
      `);
    }
    expect(await storedText(['public.ppc_b'])).toEqual(originalText.filter((p) => p.tbl === 'public.ppc_b'));
  });

  it('skips a table dropped between the pre-check and the lock and converts the next table', async () => {
    await owner.unsafe(`
      CREATE TABLE public.ppc_gone2 (id integer, org_id uuid);
      ALTER TABLE public.ppc_gone2 ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppc_gone2 USING (breeze_has_org_access(org_id));
    `);
    const [row] = await owner<{ oid: number }[]>`SELECT 'public.ppc_gone2'::regclass::oid::int AS oid`;
    const oid = row!.oid;
    // The call reads ppc_gone2's policy, cannot lock the table, and sleeps
    // before its next attempt; during that sleep the holder drops the table
    // and commits.
    const hold = await holdLock('public.ppc_gone2', 'ACCESS SHARE');
    let pid: number | undefined;
    let finished = false;
    let running: Promise<string[]> | undefined;
    let sawSleep = false;
    try {
      running = call(['public.ppc_gone2', ...FIXTURES], {
        beforeCall: async (client) => {
          pid = (await client<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
        },
      }).finally(() => { finished = true; });
      sawSleep = await waitForBackOffSleep(() => pid, () => finished);
      if (sawSleep) await hold.commitWith('DROP TABLE public.ppc_gone2');
      const notices = await running;
      expect(sawSleep, 'the call was not seen in its back-off sleep, so the table was not dropped in the window')
        .toBe(true);
      expect(notices).toHaveLength(2);
      expect(notices[0]).toMatch(new RegExp(
        `^breeze_policy_predicates_converge: skipped ${oid} \\(SQLSTATE (42601|42P01): .+\\); a later pass retries it$`,
      ));
      expect(summary(notices)).toEqual({ converted: FIXTURES.length, skipped: 1, remaining: 0 });
      expect(await ledgerStates('ppc_gone2')).toEqual([]);
    } finally {
      await hold.release();
      await running?.catch(() => undefined);
      await owner.unsafe('DROP TABLE IF EXISTS public.ppc_gone2');
    }
  });

  it('a per_row pass leaves a conversion row alone when the reverse refuses the policy', async () => {
    await deleteLedgerRows(['ppc_a']);
    await call(['public.ppc_a']);
    const before = await ledgerStates('ppc_a');
    expect(before.map((r) => [r.state, r.installed_hash !== null])).toEqual([
      ['per_statement', true], ['per_statement', true],
    ]);
    const notices = await withCommittedRefusingScanner('per_row', () => call(['public.ppc_a'], { form: 'per_row' }));
    expect(notices).toEqual([
      'breeze_policy_predicates_converge: skipped public.ppc_a; no policy on it can be changed',
      expect.stringMatching(SUMMARY),
    ]);
    expect(await ledgerStates('ppc_a')).toEqual(before);
    expect(await scannerIsTheShippedOne()).toBe(true);
  });

  it('records a skip only on the policies still in the source form', async () => {
    let hold: { release: () => Promise<void> } | undefined;
    try {
      await owner.unsafe(`
        CREATE TABLE public.ppc_mixed (id integer, org_id uuid);
        ALTER TABLE public.ppc_mixed ENABLE ROW LEVEL SECURITY;
        CREATE POLICY p_converted ON public.ppc_mixed USING (breeze_has_org_access(org_id));
      `);
      await call(['public.ppc_mixed']);
      await owner.unsafe(`CREATE POLICY p_new ON public.ppc_mixed FOR SELECT USING (breeze_has_org_access(org_id))`);
      hold = await holdLock('public.ppc_mixed', 'ACCESS SHARE');
      await call(['public.ppc_mixed']);
      expect((await ledgerStates('ppc_mixed')).map((r) => [r.policy_name, r.state, r.last_sqlstate, r.attempts])).toEqual([
        ['p_converted', 'per_statement', null, 1],
        ['p_new', 'lock_skipped', '55P03', 1],
      ]);
    } finally {
      await hold?.release();
      await owner.unsafe('DROP TABLE IF EXISTS public.ppc_mixed');
    }
  });

  it('bounds a wait inside the rewriter on a table that a policy reads', async () => {
    let hold: { release: () => Promise<void> } | undefined;
    try {
      await owner.unsafe(`
        CREATE TABLE public.ppc_refd (id integer);
        CREATE TABLE public.ppc_ref (id integer, org_id uuid);
        ALTER TABLE public.ppc_ref ENABLE ROW LEVEL SECURITY;
        CREATE POLICY p ON public.ppc_ref USING (
          EXISTS (SELECT 1 FROM public.ppc_refd r WHERE r.id = ppc_ref.id) AND breeze_has_org_access(org_id));
      `);
      // ppc_ref itself is free; changing its policy has to read ppc_refd.
      hold = await holdLock('public.ppc_refd', 'ACCESS EXCLUSIVE', 8_000);
      const timing = { ms: 0 };
      const notices = await call(['public.ppc_ref'], { timing });
      expect(timing.ms).toBeLessThan(2_000);
      expect(summary(notices)).toEqual({ converted: 0, skipped: 1, remaining: 1 });
      expect((await ledgerStates('ppc_ref')).map((r) => [r.state, r.last_sqlstate])).toEqual([['lock_skipped', '55P03']]);
    } finally {
      await hold?.release();
      await owner.unsafe('DROP TABLE IF EXISTS public.ppc_ref, public.ppc_refd');
    }
  });

  it('waits for a held table only in the designed steps: no lock wait first, two timed waits', async () => {
    // NOWAIT (never queued), 0.1 s, a 250 ms wait, 0.2 s, a 250 ms wait. The
    // queued waits are read from pg_locks while the call runs.
    const hold = await holdLock('public.ppc_b', 'ACCESS SHARE');
    const timing = { ms: 0 };
    let pid: number | undefined;
    let startedMs: number | undefined;
    let finished = false;
    const waitStarts = new Set<number>();
    let running: Promise<string[]> | undefined;
    try {
      running = call(['public.ppc_b'], {
        timing,
        beforeCall: async (client) => {
          const [row] = await client<{ pid: number; ms: number }[]>`
            SELECT pg_backend_pid() AS pid, (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms
          `;
          pid = row!.pid;
          startedMs = row!.ms;
        },
      }).finally(() => { finished = true; });
      const deadline = Date.now() + 5_000;
      while (!finished && Date.now() < deadline) {
        if (pid !== undefined) {
          const rows = await owner<{ ms: number }[]>`
            SELECT (extract(epoch FROM waitstart) * 1000)::float8 AS ms
              FROM pg_locks
             WHERE pid = ${pid} AND relation = 'public.ppc_b'::regclass AND NOT granted AND waitstart IS NOT NULL
          `;
          for (const r of rows) waitStarts.add(r.ms);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await running;
    } finally {
      await hold.release();
      await running?.catch(() => undefined);
    }
    const waits = [...waitStarts].sort((a, b) => a - b);
    expect(waits).toHaveLength(2);
    expect(waits[0]! - startedMs!).toBeGreaterThanOrEqual(90);
    expect(waits[1]! - waits[0]!).toBeGreaterThanOrEqual(400);
    expect(timing.ms).toBeLessThan(2_000);
  });

  it('a cancel while it records a skip ends the pass', async () => {
    // ppc_a gets ledger rows, then is held so that it is skipped; another
    // session holds those ledger rows, so recording the skip waits, and the
    // call is cancelled during that wait.
    await call(['public.ppc_a']);
    await call(['public.ppc_a'], { form: 'per_row' });
    const stateAndAttempts = async () =>
      (await ledgerStates('ppc_a')).map((r) => [r.policy_name, r.state, r.attempts]);
    const ledgerBefore = await stateAndAttempts();
    expect(ledgerBefore).toHaveLength(2);
    const tableHold = await holdLock('public.ppc_a', 'ACCESS SHARE');
    const rowHolder = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    let releaseRows!: () => void;
    const rowsReleased = new Promise<void>((resolve) => { releaseRows = resolve; });
    let rowsLocked!: () => void;
    const rowsAreLocked = new Promise<void>((resolve) => { rowsLocked = resolve; });
    const holdingRows = rowHolder.unsafe(`SET idle_in_transaction_session_timeout = '15s'`).then(() => rowHolder.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL lock_timeout = '2s'`);
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      await tx`
        SELECT 1 FROM public.breeze_policy_predicate_ledger
         WHERE table_schema = 'public' AND table_name = 'ppc_a' FOR UPDATE
      `;
      rowsLocked();
      await rowsReleased;
    }));
    let pid: number | undefined;
    let running: Promise<string[]> | undefined;
    let cancelled = false;
    try {
      await Promise.race([rowsAreLocked, holdingRows]);
      running = call(FIXTURES, {
        beforeCall: async (client) => {
          pid = (await client<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
        },
      });
      const deadline = Date.now() + 5_000;
      while (!cancelled && Date.now() < deadline) {
        if (pid !== undefined) {
          // A row lock wait: the only transaction-id wait the call makes.
          const rows = await owner`
            SELECT 1 FROM pg_locks WHERE pid = ${pid} AND locktype = 'transactionid' AND NOT granted
          `;
          if (rows.length > 0) {
            await owner`SELECT pg_cancel_backend(${pid})`;
            cancelled = true;
          }
        }
        if (!cancelled) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(cancelled).toBe(true);
      const notices = await running;
      expect(notices).toEqual([
        skipNotice('public.ppc_a', '55P03'),
        'breeze_policy_predicates_converge: could not record the skip of public.ppc_a in the ledger'
          + ' (SQLSTATE 57014: canceling statement due to user request)',
        expect.stringMatching(SUMMARY),
      ]);
      expect(summary(notices)).toEqual({ converted: 0, skipped: 1, remaining: FIXTURES.length });
      expect(await remaining(FIXTURES)).toBe(FIXTURE_POLICIES);
      // The cancelled ledger write left ppc_a's rows as they were, and its
      // policies are still in the source form.
      expect(await stateAndAttempts()).toEqual(ledgerBefore);
      expect(await convertedCount(['public.ppc_a'])).toBe(0);
      expect(await storedText(['public.ppc_a'])).toEqual(originalText.filter((p) => p.tbl === 'public.ppc_a'));
    } finally {
      releaseRows();
      await holdingRows.catch(() => undefined);
      await rowHolder.end();
      await tableHold.release();
      await running?.catch(() => undefined);
    }
  });

  it('skips a table dropped after it was selected and goes on to the next table', async () => {
    await owner.unsafe(`
      CREATE TABLE public.ppc_gone (id integer, org_id uuid);
      ALTER TABLE public.ppc_gone ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppc_gone USING (breeze_has_org_access(org_id));
    `);
    const [row] = await owner<{ oid: number }[]>`SELECT 'public.ppc_gone'::regclass::oid::int AS oid`;
    const oid = row!.oid;
    // The drop holds the table from before the call starts and commits while
    // the call waits to read its policy text, so the call has already
    // selected it. The text reads back as nothing, so there is nothing to
    // change and nothing to lock.
    const dropper = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    let commitDrop!: () => void;
    const dropMayCommit = new Promise<void>((resolve) => { commitDrop = resolve; });
    let dropped!: () => void;
    const isDropped = new Promise<void>((resolve) => { dropped = resolve; });
    const dropping = dropper.unsafe(`SET idle_in_transaction_session_timeout = '15s'`).then(() => dropper.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL lock_timeout = '2s'`);
      await tx.unsafe('DROP TABLE public.ppc_gone');
      dropped();
      await dropMayCommit;
    }));
    let pid: number | undefined;
    let running: Promise<string[]> | undefined;
    let sawWait = false;
    try {
      await Promise.race([isDropped, dropping]);
      running = call(['public.ppc_gone', ...FIXTURES], {
        beforeCall: async (client) => {
          pid = (await client<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
        },
      });
      const deadline = Date.now() + 5_000;
      while (!sawWait && Date.now() < deadline) {
        if (pid !== undefined) {
          const rows = await owner`
            SELECT 1 FROM pg_locks WHERE pid = ${pid} AND relation = ${oid} AND NOT granted
          `;
          if (rows.length > 0) sawWait = true;
        }
        if (!sawWait) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(sawWait, 'the call never queued for the dropped table').toBe(true);
      commitDrop();
      await dropping;
      const notices = await running;
      expect(notices).toEqual([
        `breeze_policy_predicates_converge: skipped ${oid}; no policy on it can be changed`,
        expect.stringMatching(SUMMARY),
      ]);
      expect(summary(notices)).toEqual({ converted: FIXTURES.length, skipped: 1, remaining: 0 });
      expect(await ledgerStates('ppc_gone')).toEqual([]);
    } finally {
      commitDrop();
      await dropping.catch(() => undefined);
      await dropper.end();
      await running?.catch(() => undefined);
      await owner.unsafe('DROP TABLE IF EXISTS public.ppc_gone');
    }
  });

  it('attempts a table listed twice only once', async () => {
    await deleteLedgerRows(['ppc_a']);
    const notices = await call(['public.ppc_a', 'public.ppc_a']);
    expect(notices).toEqual([expect.stringMatching(SUMMARY)]);
    expect(summary(notices)).toEqual({ converted: 1, skipped: 0, remaining: 0 });
    expect((await ledgerStates('ppc_a')).map((r) => [r.policy_name, r.state, r.attempts])).toEqual([
      ['p_select', 'per_statement', 1], ['p_update', 'per_statement', 1],
    ]);
  });

  it('passes over a view in the list without an error', async () => {
    try {
      await owner.unsafe('CREATE VIEW public.ppc_view AS SELECT * FROM public.ppc_a');
      const notices = await call(['public.ppc_view']);
      expect(notices).toEqual([expect.stringMatching(SUMMARY)]);
      expect(summary(notices)).toEqual({ converted: 0, skipped: 0, remaining: 0 });
      expect(await remaining(FIXTURES)).toBe(FIXTURE_POLICIES);
    } finally {
      await owner.unsafe('DROP VIEW IF EXISTS public.ppc_view');
    }
  });

  it('inside an outer transaction block with nothing to do it returns without an error', async () => {
    const ledgerBefore = await ledgerRows(LEDGER_NAMES);
    const notices: string[] = [];
    const client = postgres(DATABASE_URL, { max: 1, onnotice: collectNotices(notices) });
    try {
      await client.begin(async (tx) => {
        await tx.unsafe(callSql(FIXTURES, { form: 'per_row' }));
      });
    } finally {
      await client.end();
    }
    expect(notices).toEqual([expect.stringMatching(SUMMARY)]);
    expect(summary(notices)).toEqual({ converted: 0, skipped: 0, remaining: 0 });
    expect(await remaining(FIXTURES)).toBe(FIXTURE_POLICIES);
    expect(await ledgerRows(LEDGER_NAMES)).toEqual(ledgerBefore);
  });

  it('is invoker-rights, has no SET clause, and grants no execute to the request role', async () => {
    const rows = await owner<{ kind: string; definer: boolean; config: string[] | null; app: boolean; pub: boolean }[]>`
      SELECT p.prokind::text AS kind, p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('breeze_app', p.oid, 'EXECUTE') AS app,
             COALESCE(p.proacl::text[] && ARRAY['=X/' || pg_get_userbyid(p.proowner)], true) AS pub
        FROM pg_proc p
       WHERE p.oid = 'public.breeze_policy_predicates_converge(regclass[],text,interval,integer)'::regprocedure
    `;
    expect(rows).toEqual([{ kind: 'p', definer: false, config: null, app: false, pub: false }]);
  });
});
