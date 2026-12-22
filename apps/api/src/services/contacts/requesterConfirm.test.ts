import { describe, expect, it, vi } from 'vitest';
import { getTableName } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../db', () => ({ db: {} }));

import { confirmContactsAsRequester } from './requesterConfirm';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const USER = '00000000-0000-4000-8000-0000000000e1';
const C1 = '00000000-0000-4000-8000-0000000000c1';
const C2 = '00000000-0000-4000-8000-0000000000c2';
const C3 = '00000000-0000-4000-8000-0000000000c3';
const dialect = new PgDialect();

/** A recording executor: `update` returns `updated`, the follow-up `select` returns `existing`. */
function executor(updated: Array<{ id: string; name: string | null; createdVia: string }>, existing: Array<{ id: string }>) {
  const calls: Array<{ op: string; table: string; set?: Record<string, unknown>; where?: unknown }> = [];
  const exec = {
    update: vi.fn((table: unknown) => ({
      set: (set: Record<string, unknown>) => ({
        where: (where: unknown) => ({
          returning: async () => {
            calls.push({ op: 'update', table: getTableName(table as never), set, where });
            return updated;
          },
        }),
      }),
    })),
    select: vi.fn(() => ({
      from: (table: unknown) => ({
        where: async (where: unknown) => {
          calls.push({ op: 'select', table: getTableName(table as never), where });
          return existing;
        },
      }),
    })),
  };
  return { exec: exec as never, calls };
}

describe('confirmContactsAsRequester', () => {
  it('confirms once with a compare-and-set: only unconfirmed rows of this org are written', async () => {
    const { exec, calls } = executor([{ id: C1, name: 'A', createdVia: 'email' }], []);
    const out = await confirmContactsAsRequester(exec, { orgId: ORG, contactIds: [C1] }, { userId: USER });
    expect(out).toMatchObject({ confirmed: [C1], alreadyConfirmed: [], notFound: [] });
    const update = calls.find((c) => c.op === 'update')!;
    expect(update.table).toBe('contacts');
    expect(update.set).toMatchObject({ requesterConfirmedBy: USER });
    expect(update.set!.requesterConfirmedAt).toBeInstanceOf(Date);
    const where = dialect.sqlToQuery(update.where as never);
    expect(where.sql).toMatch(/"contacts"\."org_id" = \$\d+/);
    expect(where.sql).toMatch(/"contacts"\."requester_confirmed_by" is null/);
    expect(where.params).toEqual(expect.arrayContaining([ORG, C1]));
  });

  it('a second confirm reports alreadyConfirmed and keeps the first stamp (no write matched)', async () => {
    const { exec } = executor([], [{ id: C1 }]);
    expect(await confirmContactsAsRequester(exec, { orgId: ORG, contactIds: [C1] }, { userId: USER }))
      .toMatchObject({ confirmed: [], alreadyConfirmed: [C1], notFound: [] });
  });

  it('a contact in another org is notFound, and nothing is written for it', async () => {
    const { exec, calls } = executor([{ id: C1, name: null, createdVia: 'ai' }], [{ id: C2 }]);
    const out = await confirmContactsAsRequester(exec, { orgId: ORG, contactIds: [C1, C2, C3, C1] }, { userId: USER });
    expect(out).toMatchObject({ confirmed: [C1], alreadyConfirmed: [C2], notFound: [C3] });
    const select = calls.find((c) => c.op === 'select')!;
    expect(dialect.sqlToQuery(select.where as never).sql).toMatch(/"contacts"\."org_id" = \$\d+/);
  });

  it('confirming never updates tickets', async () => {
    const { exec, calls } = executor([{ id: C1, name: 'A', createdVia: 'email' }], []);
    await confirmContactsAsRequester(exec, { orgId: ORG, contactIds: [C1] }, { userId: USER });
    expect(calls.filter((c) => c.op === 'update').map((c) => c.table)).toEqual(['contacts']);
  });

  it('an empty list writes nothing', async () => {
    const { exec, calls } = executor([], []);
    expect(await confirmContactsAsRequester(exec, { orgId: ORG, contactIds: [] }, { userId: USER }))
      .toMatchObject({ confirmed: [], alreadyConfirmed: [], notFound: [] });
    expect(calls).toEqual([]);
  });
});
