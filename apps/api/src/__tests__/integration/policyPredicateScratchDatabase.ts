/**
 * A disposable database migrated by the real autoMigrate(), for tests that
 * must not change the shared integration database: the start-up policy pass
 * and the check that migrations alone leave every policy in the form they
 * create. Callers drop it in afterAll.
 */
import crypto from 'node:crypto';
import postgres, { type Sql } from 'postgres';
import { vi } from 'vitest';

const BASE_URL = process.env.DATABASE_URL
  ?? 'postgresql://breeze_test:breeze_test@localhost:5433/breeze_test';
const APP_URL = process.env.DATABASE_URL_APP
  ?? 'postgresql://breeze_app:breeze_test@localhost:5433/breeze_test';

export interface ScratchDatabase {
  name: string;
  url: string;
  owner: Sql;
  drop(): Promise<void>;
}

function withDatabase(url: string, name: string): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

export async function createMigratedScratchDatabase(prefix: string): Promise<ScratchDatabase> {
  const admin = postgres(BASE_URL, { max: 1, onnotice: () => {} });
  const name = `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`;
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const url = withDatabase(BASE_URL, name);

  const keys = ['DATABASE_URL', 'DATABASE_URL_APP'] as const;
  const saved = keys.map((k) => process.env[k]);
  process.env.DATABASE_URL = url;
  process.env.DATABASE_URL_APP = withDatabase(APP_URL, name);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    vi.resetModules();
    const { autoMigrate } = await import('../../db/autoMigrate');
    await autoMigrate();
    const db = await import('../../db');
    await db.closeDb().catch(() => {});
  } finally {
    log.mockRestore();
    keys.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k];
      else process.env[k] = saved[i];
    });
    vi.resetModules();
  }

  const owner = postgres(url, { max: 4, onnotice: () => {} });
  return {
    name,
    url,
    owner,
    async drop() {
      await owner.end({ timeout: 5 }).catch(() => {});
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end({ timeout: 5 });
    },
  };
}

/** Every table the canary list names in this database, schema-qualified. */
export async function canary(owner: Sql): Promise<string[]> {
  const rows = await owner<{ t: string }[]>`
    SELECT format('%I.%I', n.nspname, c.relname) AS t
      FROM unnest(public.breeze_policy_predicate_canary_tables()) AS l(oid)
      JOIN pg_catalog.pg_class c ON c.oid = l.oid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     ORDER BY 1`;
  return rows.map((r) => r.t);
}

/** Policies on the given tables still depending on the one-argument helper. */
export async function remainingIn(owner: Sql, tables: string[]): Promise<number> {
  const [row] = await owner<{ n: number }[]>`
    SELECT public.breeze_policy_predicates_remaining(${tables}::text[]::regclass[]) AS n`;
  return row!.n;
}

export async function ledgerCount(owner: Sql): Promise<number> {
  const [row] = await owner.begin(async (tx) => {
    await tx`SELECT set_config('breeze.scope', 'system', true)`;
    return tx<{ n: number }[]>`SELECT count(*)::int AS n FROM public.breeze_policy_predicate_ledger`;
  });
  return row!.n;
}

/** A session holding a lock on each table, in one open transaction. */
export interface Hold { release(): Promise<void> }

export async function holdLocks(url: string, tables: string[], mode = 'ACCESS SHARE'): Promise<Hold> {
  const c = postgres(url, { max: 1, onnotice: () => {} });
  await c.unsafe('BEGIN');
  for (const t of tables) await c.unsafe(`LOCK TABLE ONLY ${t} IN ${mode} MODE`);
  return {
    async release() {
      await c.unsafe('ROLLBACK').catch(() => {});
      await c.end({ timeout: 5 });
    },
  };
}
