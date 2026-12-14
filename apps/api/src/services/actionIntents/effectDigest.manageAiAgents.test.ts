/**
 * The effect pin of the promotion intent (`manage_ai_agents:authorize_supervised_key`).
 *
 * Ordinary lane (no `lane` argument): byte-identical to the pin it has always
 * had — the org row's identity and its sorted supervised keys — and it never
 * reads the Wisp promotion table.
 *
 * Wisp lane (`lane: 'wisp'`, #12956 W03a): pins the promotion history of the
 * operation for the org (how many promotions were recorded, how many are
 * revoked), so any grant or revoke between the request and its release,
 * including a grant followed by its revoke, changes the digest and the release
 * fails `content_changed`. It does not pin the ordinary key list, which the
 * Wisp lane never reads or writes.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { getTableName, type Table } from 'drizzle-orm';
import type { Database } from '../../db';
import { computeEffectDigestOutcome } from './effectDigest';

const ORG_ID = '00000000-0000-4000-8000-0000000000b1';
const ORG_AGENT_ID = '00000000-0000-4000-8000-0000000000b2';
const OP_KEY = 'manage_services:restart';
const ARGS = { action: 'authorize_supervised_key', kind: 'triage', opKey: OP_KEY, orgId: ORG_ID };

/** A fake database answering each `select … from <table>` with that table's rows; records the tables read. */
function fakeDb(rowsByTable: Record<string, unknown[]>): { database: Database; tables: string[] } {
  const tables: string[] = [];
  const select = vi.fn(() => ({
    from: vi.fn((table: Table) => {
      const name = getTableName(table);
      tables.push(name);
      const rows = rowsByTable[name] ?? [];
      const chain = {
        where: vi.fn(() => chain),
        limit: vi.fn(async () => rows),
        then: (resolve: (r: unknown[]) => unknown, reject: (e: unknown) => unknown) =>
          Promise.resolve(rows).then(resolve, reject),
      };
      return chain;
    }),
  }));
  return { database: { select } as unknown as Database, tables };
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

async function pinned(args: Record<string, unknown>, rows: Record<string, unknown[]>) {
  const { database, tables } = fakeDb(rows);
  const outcome = await computeEffectDigestOutcome('manage_ai_agents', args, database);
  expect(outcome.kind).toBe('pinned');
  return { digest: (outcome as { digest: string }).digest, tables };
}

describe('manage_ai_agents effect pin — ordinary lane', () => {
  it('a request without lane pins exactly what it always has, and never reads the Wisp table', async () => {
    const { digest, tables } = await pinned(ARGS, {
      ai_agents: [{ id: ORG_AGENT_ID, actAssets: { supervisedActionKeys: ['b:b', 'a:a'] } }],
    });
    expect(digest).toBe(sha256(JSON.stringify({
      orgId: ORG_ID,
      kind: 'triage',
      opKey: OP_KEY,
      orgAgentId: ORG_AGENT_ID,
      orgKeys: ['a:a', 'b:b'],
    })));
    expect(tables).toEqual(['ai_agents']);
  });

  it('an explicit ordinary lane pins the same', async () => {
    const rows = { ai_agents: [{ id: ORG_AGENT_ID, actAssets: { supervisedActionKeys: [OP_KEY] } }] };
    const withoutLane = await pinned(ARGS, rows);
    const ordinary = await pinned({ ...ARGS, lane: 'ordinary' }, rows);
    expect(ordinary.digest).toBe(withoutLane.digest);
    expect(ordinary.tables).toEqual(['ai_agents']);
  });
});

describe('manage_ai_agents effect pin — Wisp lane', () => {
  const WISP = { ...ARGS, lane: 'wisp' };

  /** The aggregate row the resolver reads: promotions recorded, and how many of them are revoked. */
  const history = (recorded: number, revoked: number) => ({ wisp_operation_promotions: [{ recorded, revoked }] });

  it('pins how many promotions were recorded and how many are revoked; none recorded pins zeros', async () => {
    const none = await pinned(WISP, history(0, 0));
    expect(none.digest).toBe(sha256(JSON.stringify({
      orgId: ORG_ID, kind: 'triage', opKey: OP_KEY, lane: 'wisp', promotionsRecorded: 0, promotionsRevoked: 0,
    })));
    expect(none.tables).toEqual(['wisp_operation_promotions']);

    const current = await pinned(WISP, history(2, 1));
    expect(current.digest).toBe(sha256(JSON.stringify({
      orgId: ORG_ID, kind: 'triage', opKey: OP_KEY, lane: 'wisp', promotionsRecorded: 2, promotionsRevoked: 1,
    })));
  });

  it('every grant and every revoke changes the digest, and a grant then its revoke never matches the start', async () => {
    // none -> granted -> revoked -> granted again -> revoked again
    const states = [history(0, 0), history(1, 0), history(1, 1), history(2, 1), history(2, 2)];
    const digests = await Promise.all(states.map(async (rows) => (await pinned(WISP, rows)).digest));
    expect(new Set(digests).size).toBe(states.length);
  });

  it('is independent of the ordinary key list, and differs from the ordinary pin', async () => {
    const a = await pinned(WISP, {
      ...history(0, 0),
      ai_agents: [{ id: ORG_AGENT_ID, actAssets: { supervisedActionKeys: [] } }],
    });
    const b = await pinned(WISP, {
      ...history(0, 0),
      ai_agents: [{ id: ORG_AGENT_ID, actAssets: { supervisedActionKeys: [OP_KEY] } }],
    });
    expect(a.digest).toBe(b.digest);
    const ordinary = await pinned(ARGS, { ai_agents: [] });
    expect(a.digest).not.toBe(ordinary.digest);
  });

  it('a missing argument pins nothing', async () => {
    const { database } = fakeDb({});
    expect(await computeEffectDigestOutcome('manage_ai_agents', { ...WISP, orgId: undefined }, database))
      .toEqual({ kind: 'unresolved', reason: 'missing_arg' });
  });
});
