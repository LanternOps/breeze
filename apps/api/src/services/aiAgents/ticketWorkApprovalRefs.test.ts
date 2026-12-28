import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const h = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  selects: 0,
  where: [] as SQL[],
  joins: [] as SQL[],
}));

vi.mock('../../db', () => {
  const chain: Record<string, unknown> = {
    from: () => chain,
    innerJoin: (_t: unknown, on: SQL) => { h.joins.push(on); return chain; },
    where: async (w: SQL) => { h.where.push(w); return h.rows; },
  };
  return {
    db: { select: () => { h.selects += 1; return chain; } },
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
  };
});

import { lookupTicketWorkRefs } from './ticketWorkApprovalRefs';

const dialect = new PgDialect();

beforeEach(() => {
  h.rows = [];
  h.selects = 0;
  h.where = [];
  h.joins = [];
});

describe('lookupTicketWorkRefs', () => {
  it('a ticket_work card carries its ticket link; other agent cards carry none; one query per page', async () => {
    h.rows = [{ runId: 'run-tw', runOrgId: 'org-1', ticketId: 't-1', number: 'T-2026-0004' }];
    const refs = await lookupTicketWorkRefs([
      { key: 'a-tw', runId: 'run-tw', orgId: 'org-1' },
      { key: 'a-tw-2', runId: 'run-tw', orgId: 'org-1' },
      { key: 'a-other', runId: 'run-alert', orgId: 'org-1' },
      { key: 'a-none', runId: null, orgId: 'org-1' },
    ]);
    expect(refs.get('a-tw')).toEqual({ id: 't-1', number: 'T-2026-0004' });
    expect(refs.get('a-tw-2')).toEqual({ id: 't-1', number: 'T-2026-0004' });
    expect(refs.has('a-other')).toBe(false);
    expect(refs.has('a-none')).toBe(false);
    expect(h.selects).toBe(1);
    const { sql, params } = dialect.sqlToQuery(h.where[0]!);
    expect(params).toEqual(expect.arrayContaining(['run-tw', 'run-alert', 'ticket_work']));
    expect(sql).toMatch(/"profile" = \$/);
    // The ticket is joined in the run's own org.
    expect(dialect.sqlToQuery(h.joins[0]!).sql).toMatch(/"org_id" = "ai_agent_runs"\."org_id"/);
  });

  it('a run in another org than the intent links nothing', async () => {
    h.rows = [{ runId: 'run-tw', runOrgId: 'org-2', ticketId: 't-1', number: 'T-1' }];
    const refs = await lookupTicketWorkRefs([{ key: 'a-tw', runId: 'run-tw', orgId: 'org-1' }]);
    expect(refs.size).toBe(0);
  });

  it('a page with no agent intent issues no query', async () => {
    expect((await lookupTicketWorkRefs([{ key: 'a', runId: null, orgId: null }])).size).toBe(0);
    expect(h.selects).toBe(0);
  });

  it('a ticket with no internal number links with number null', async () => {
    h.rows = [{ runId: 'run-tw', runOrgId: 'org-1', ticketId: 't-1', number: null }];
    expect((await lookupTicketWorkRefs([{ key: 'a', runId: 'run-tw', orgId: 'org-1' }])).get('a')).toEqual({ id: 't-1', number: null });
  });
});
