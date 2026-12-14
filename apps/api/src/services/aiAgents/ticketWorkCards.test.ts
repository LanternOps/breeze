import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const h = vi.hoisted(() => ({
  executed: [] as SQL[],
  returned: [] as Array<{ id: string }>,
  audit: vi.fn(async (..._args: unknown[]) => undefined),
}));

vi.mock('../../db', () => ({
  db: { execute: vi.fn(async (q: SQL) => { h.executed.push(q); return h.returned; }) },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));
vi.mock('../auditService', () => ({ createAuditLogAsync: h.audit }));

import { expireTicketWorkCards } from './ticketWorkCards';

const ORG = '00000000-0000-4000-8000-0000000000b1';
const T = '00000000-0000-4000-8000-0000000000b2';
const R1 = '00000000-0000-4000-8000-0000000000b3';
const I1 = '00000000-0000-4000-8000-0000000000b4';

const rendered = () => new PgDialect().sqlToQuery(h.executed[0]!);

beforeEach(() => {
  h.executed = [];
  h.returned = [];
  h.audit.mockClear();
});

describe('expireTicketWorkCards', () => {
  it('pulls the deadline of pending cards only, org-pinned twice, ticket_work only', async () => {
    h.returned = [{ id: I1 }];
    expect(await expireTicketWorkCards({ orgId: ORG, ticketId: T, cause: 'ticket_resolved' })).toEqual([I1]);
    const { sql, params } = rendered();
    expect(sql).toMatch(/set approval_expires_at = least\(coalesce\(a\.approval_expires_at, a\.expires_at\), now\(\)\)/i);
    expect(sql).toMatch(/a\.status = 'pending_approval'/);
    expect(sql).toMatch(/a\.org_id = r\.org_id/);
    expect(sql).toMatch(/r\.profile = 'ticket_work'/);
    expect(params).toEqual(expect.arrayContaining([ORG, T]));
    expect(sql).not.toMatch(/approved|executing/);
  });

  it('ticket_resolved re-reads the ticket: it must still be resolved or closed, in the same org', async () => {
    await expireTicketWorkCards({ orgId: ORG, ticketId: T, cause: 'ticket_resolved' });
    const { sql } = rendered();
    expect(sql).toMatch(/exists \(select 1 from tickets t where t\.id = r\.ticket_id and t\.org_id = r\.org_id and t\.status in \('resolved', 'closed'\)\)/i);
  });

  it('run_superseded does not depend on the ticket status', async () => {
    await expireTicketWorkCards({ orgId: ORG, ticketId: T, cause: 'run_superseded', runIds: [R1] });
    expect(rendered().sql).not.toMatch(/from tickets/i);
  });

  it('narrows to the given runs on supersede', async () => {
    h.returned = [{ id: I1 }];
    await expireTicketWorkCards({ orgId: ORG, ticketId: T, cause: 'run_superseded', runIds: [R1] });
    const { sql, params } = rendered();
    expect(sql).toMatch(/r\.id = any\(/i);
    expect(params).toEqual(expect.arrayContaining([ORG, T]));
    expect(JSON.stringify(params)).toContain(R1);
  });

  it('an empty runIds list touches nothing and writes no audit', async () => {
    expect(await expireTicketWorkCards({ orgId: ORG, ticketId: T, cause: 'run_superseded', runIds: [] })).toEqual([]);
    expect(h.executed).toHaveLength(0);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('audits the shortened cards with the cause, as the system', async () => {
    h.returned = [{ id: I1 }];
    await expireTicketWorkCards({ orgId: ORG, ticketId: T, cause: 'ticket_resolved' });
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG, actorType: 'system', action: 'ai_agent.ticket_work.cards_expired',
      resourceType: 'ticket', resourceId: T, details: { cause: 'ticket_resolved', intentIds: [I1] }, result: 'success',
    }));
  });

  it('nothing shortened, no audit', async () => {
    expect(await expireTicketWorkCards({ orgId: ORG, ticketId: T, cause: 'ticket_resolved' })).toEqual([]);
    expect(h.audit).not.toHaveBeenCalled();
  });
});
