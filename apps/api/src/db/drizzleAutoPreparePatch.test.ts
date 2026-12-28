import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { drizzle as drizzleEsm } from 'drizzle-orm/postgres-js';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

// Pins patches/drizzle-orm@0.45.4.patch (#13913). The patch lands in two
// independent builds: this file's ESM import resolves postgres-js/*.js, while
// production (dist/*.cjs; tsup leaves drizzle-orm external) require()s
// postgres-js/*.cjs. Exercising only one would stay green while the other's
// hunk silently stopped applying, so every case runs against both, as
// postgresJsPoolPoisoning.test.ts does for the postgres patch.
//
// If this fails after a drizzle-orm bump: pnpm dropped the patch (the version
// key in package.json `pnpm.patchedDependencies` no longer matches). Re-apply
// it to the new version's postgres-js adapter (driver + session, js + cjs +
// d.ts) or confirm the new version has an equivalent hook; DB_AUTO_PREPARE=on
// is otherwise silently inert.
const require_ = createRequire(import.meta.url);
const drizzleCjs = (require_('drizzle-orm/postgres-js') as { drizzle: typeof drizzleEsm }).drizzle;
const BUILDS = [
  ['esm (postgres-js/*.js)', drizzleEsm],
  ['cjs (postgres-js/*.cjs — what production loads)', drizzleCjs],
] as const;

const things = pgTable('things', { id: integer('id').primaryKey(), name: text('name') });

interface UnsafeCall {
  scope: string;
  query: string;
  params: unknown[];
  prepare: unknown;
}

/** Just enough of a postgres.js `Sql` for drizzle: unsafe, begin and savepoint. */
function fakeClient(calls: UnsafeCall[], scope = 'root'): any {
  const client: any = {
    options: { parsers: {}, serializers: {} },
    unsafe(query: string, params: unknown[] = [], options: { prepare?: unknown } = {}) {
      calls.push({ scope, query, params, prepare: options.prepare });
      const result: any = Promise.resolve([]);
      result.values = () => Promise.resolve([]);
      return result;
    },
    begin(fn: (tx: unknown) => unknown) {
      return Promise.resolve(fn(fakeClient(calls, 'begin')));
    },
    savepoint(fn: (sp: unknown) => unknown) {
      return Promise.resolve(fn(fakeClient(calls, `${scope}>savepoint`)));
    },
  };
  return client;
}

describe('installed drizzle-orm is the patched 0.45.4', () => {
  it('is version 0.45.4 (the version the patch is written against)', () => {
    const entry = require_.resolve('drizzle-orm/postgres-js');
    const pkg = JSON.parse(readFileSync(path.join(path.dirname(entry), '..', 'package.json'), 'utf8'));
    expect(pkg.version).toBe('0.45.4');
  });
});

describe.each(BUILDS)('drizzle postgres-js autoPrepare patch — %s', (_label, drizzle) => {
  it('without a callback every unnamed query is sent with prepare: false (unpatched behaviour)', async () => {
    const calls: UnsafeCall[] = [];
    const db = drizzle(fakeClient(calls));
    await db.select().from(things).where(sql`${things.id} = ${1}`);
    await db.insert(things).values({ id: 1, name: 'a' });
    await db.execute(sql`select ${1}::int`);
    expect(calls.map((c) => c.prepare)).toEqual([false, false, false]);
  });

  it('consults the callback at execution with the SQL text and params on all three paths', async () => {
    const calls: UnsafeCall[] = [];
    const seen: Array<[string, unknown[]]> = [];
    let answer = false;
    const autoPrepare = vi.fn((query: string, params: unknown[]) => {
      seen.push([query, params]);
      return answer;
    });
    const db = drizzle(fakeClient(calls), { autoPrepare });

    const select = db.select().from(things).where(sql`${things.id} = ${7}`); // execute(), with fields
    await select;
    await db.execute(sql`select ${2}::int`); // execute(), no fields
    answer = true;
    await select; // same builder, re-executed: the answer is read now, not at build
    await db.execute(sql`select ${2}::int`);

    expect(calls.map((c) => c.prepare)).toEqual([false, false, true, true]);
    expect(seen[0]![0]).toBe(calls[0]!.query);
    expect(seen[0]![1]).toEqual([7]);
    expect(seen[1]![1]).toEqual([2]);
  });

  it('covers PreparedQuery.all() (the third unnamed path)', async () => {
    const calls: UnsafeCall[] = [];
    const db = drizzle(fakeClient(calls), { autoPrepare: () => true });
    const prepared = db.select().from(things).where(sql`${things.id} = ${3}`).prepare(undefined as unknown as string);
    await (prepared as unknown as { all(): Promise<unknown> }).all();
    expect(calls.at(-1)!.prepare).toBe(true);
  });

  it('forwards the callback into transaction and savepoint sessions', async () => {
    const calls: UnsafeCall[] = [];
    const db = drizzle(fakeClient(calls), { autoPrepare: (_q, params) => params.length > 0 });
    await db.transaction(async (tx) => {
      await tx.select().from(things).where(sql`${things.id} = ${1}`);
      await tx.transaction(async (sp) => {
        await sp.update(things).set({ name: 'b' }).where(sql`${things.id} = ${1}`);
        await sp.execute(sql`select ${1}::int`);
      });
    });
    expect(calls.map((c) => [c.scope, c.prepare])).toEqual([
      ['begin', true],
      ['begin>savepoint', true],
      ['begin>savepoint', true],
    ]);
  });

  it('leaves an explicitly named prepare alone and never asks the callback about it', async () => {
    const calls: UnsafeCall[] = [];
    const autoPrepare = vi.fn(() => false);
    const db = drizzle(fakeClient(calls), { autoPrepare });
    await db.select().from(things).where(sql`${things.id} = ${1}`).prepare('named_q').execute();
    expect(calls.at(-1)!.prepare).toBe(true);
    expect(autoPrepare).not.toHaveBeenCalled();
  });

  it('treats any non-true answer as false', async () => {
    const calls: UnsafeCall[] = [];
    const db = drizzle(fakeClient(calls), { autoPrepare: (() => 'yes') as unknown as () => boolean });
    await db.execute(sql`select ${1}::int`);
    expect(calls.at(-1)!.prepare).toBe(false);
  });
});
