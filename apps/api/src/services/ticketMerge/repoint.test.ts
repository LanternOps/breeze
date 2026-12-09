import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { repointTicketChildren } from './repoint';

vi.mock('../../db', () => ({ db: {} }));

describe('Assist handoff during a ticket merge', () => {
  it('carries an active request for a person to the survivor before folding the source', async () => {
    const queries: ReturnType<PgDialect['sqlToQuery']>[] = [];
    const dialect = new PgDialect();
    const execute = vi.fn(async (query: SQL) => {
      queries.push(dialect.sqlToQuery(query));
      return [];
    });
    await repointTicketChildren({ execute } as unknown as Parameters<typeof repointTicketChildren>[0],
      'source-ticket', 'survivor-ticket', 'organization');

    const carry = queries.findIndex(q => /SET wants_person = true/i.test(q.sql));
    const fold = queries.findIndex(q => /SET folded_into_request_id/.test(q.sql));
    expect(carry).toBeGreaterThanOrEqual(0);
    expect(carry).toBeLessThan(fold);
    const query = queries[carry]!;
    expect(query.sql).toContain('source.wants_person');
    expect(query.sql).toContain('source.folded_into_request_id IS NULL');
    expect(query.params).toEqual(['survivor-ticket', 'source-ticket', 'organization']);
  });
});
