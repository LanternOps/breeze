import { describe, expect, it, vi } from 'vitest';
import type postgres from 'postgres';
import {
  PolicyPredicateCheckError,
  RoundTripCommittedError,
  roundTripEveryPolicy,
} from './policyPredicateChecks';

type Callback = (tx: unknown) => Promise<unknown>;

// A stand-in for postgres.js: answers the checker's catalog reads outside a
// transaction and hands each transaction to `begin`.
function fakeSql(input: { missing?: string[]; begin: (cb: Callback) => Promise<unknown> }) {
  const begin = vi.fn(async (_mode: string, cb: Callback) => input.begin(cb));
  const sql = Object.assign(
    async (strings: TemplateStringsArray) => {
      const text = strings.join('?');
      if (text.includes('to_regprocedure')) return (input.missing ?? []).map((name) => ({ name }));
      if (text.includes('FROM pg_catalog.pg_class c')) {
        return [{ oid: 1, name: 'public.a' }, { oid: 2, name: 'public.b' }];
      }
      throw new Error(`unexpected query: ${text}`);
    },
    { begin },
  );
  return { sql: sql as unknown as postgres.Sql, begin };
}

// Every statement in the transaction fails.
const failingTx = async () => { throw new Error('statement failed'); };

describe('roundTripEveryPolicy', () => {
  it('stops the whole sweep at the first table whose transaction commits', async () => {
    // A driver that ends the transaction normally even though the callback threw.
    const { sql, begin } = fakeSql({ begin: async (cb) => { await cb(failingTx).catch(() => {}); } });
    await expect(roundTripEveryPolicy(sql)).rejects.toBeInstanceOf(RoundTripCommittedError);
    expect(begin).toHaveBeenCalledTimes(1);
  });

  it('reports an error that is not a server error by its class and code only', async () => {
    const lost = Object.assign(new Error('write CONNECTION_CLOSED db.internal.example:5432'), { code: 'CONNECTION_CLOSED' });
    const { sql } = fakeSql({ begin: async () => { throw lost; } });
    const report = await roundTripEveryPolicy(sql);
    expect(report.failures).toHaveLength(2);
    expect(report.failures[0]).toMatchObject({ table: 'public.a', sqlstate: null, detail: 'Error (CONNECTION_CLOSED)' });
    expect(JSON.stringify(report)).not.toMatch(/db\.internal\.example|5432/);
  });

  it('names the policy a server error concerns and keeps the server message', async () => {
    const message = 'breeze_policy_predicates_set: stored text of policy "Odd ""name""" on public.a did not verify; '
      + 'no policy on the table was changed';
    const refused = Object.assign(new Error(message), { name: 'PostgresError', code: 'PPV01', severity: 'ERROR' });
    const { sql } = fakeSql({ begin: async () => { throw refused; } });
    const report = await roundTripEveryPolicy(sql);
    expect(report.failures[0]).toMatchObject({ table: 'public.a', policy: 'Odd "name"', sqlstate: 'PPV01', detail: message });
  });

  it('refuses to start when a database function it drives is missing, naming it', async () => {
    const { sql, begin } = fakeSql({ missing: ['public.breeze_policy_predicates_set(regclass,text)'], begin: async () => {} });
    const sweep = roundTripEveryPolicy(sql);
    await expect(sweep).rejects.toBeInstanceOf(PolicyPredicateCheckError);
    await expect(sweep).rejects.toThrow(/breeze_policy_predicates_set\(regclass,text\)/);
    expect(begin).not.toHaveBeenCalled();
  });
});
