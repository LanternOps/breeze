/**
 * A bulk ticket action over several orgs writes one audit row per org
 * (real driver, app role).
 *
 * Audit reads are scoped by the row's org, so a partner-scope caller's bulk
 * action over tickets of two orgs must leave each org a row that names only
 * that org's tickets and counts. An id outside the caller's reach is in no
 * row. The route unit suite (routes/tickets/tickets.test.ts) mocks the
 * database and the audit writer; this runs the route, the ticket service and
 * the audit insert against Postgres as `breeze_app`.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import { ticketsRoutes } from '../../routes/tickets';
import { auditLogs, tickets } from '../../db/schema';
import { createIntegrationTestClient, createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';
import { awaitAuditRows } from './auditWait';

function uid(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function insertTicket(orgId: string, partnerId: string, label: string): Promise<string> {
  const admin = getTestDb() as any;
  const sfx = uid();
  const [row] = await admin
    .insert(tickets)
    .values({ orgId, partnerId, ticketNumber: `TBA-${label}-${sfx}`, subject: `bulk ${label} ${sfx}`, source: 'manual' })
    .returning({ id: tickets.id });
  return row!.id as string;
}

type AuditRow = { orgId: string | null; resourceId: string | null; result: string; details: unknown };

describe('bulk ticket action audit per org', () => {
  it('writes one row per org, each naming only its own tickets and counts', async () => {
    const app = new Hono();
    app.route('/tickets', ticketsRoutes);
    const client = await createIntegrationTestClient(app, { scope: 'partner' });
    const { partner, organization: orgA, user } = client.env;
    const orgB = await createOrganization({ partnerId: partner.id });

    const a1 = await insertTicket(orgA.id, partner.id, 'a1');
    const a2 = await insertTicket(orgA.id, partner.id, 'a2');
    const b1 = await insertTicket(orgB.id, partner.id, 'b1');
    // Another partner's ticket: outside the caller's reach.
    const otherPartner = await createPartner();
    const otherOrg = await createOrganization({ partnerId: otherPartner.id });
    const foreign = await insertTicket(otherOrg.id, otherPartner.id, 'x1');

    const res = await client.post('/tickets/bulk', {
      ticketIds: [a1, b1, foreign, a2],
      action: 'assign',
      assigneeId: user.id,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { updated: number; skipped: number; failed: number; total: number } };
    expect(body.data).toMatchObject({ updated: 3, skipped: 1, failed: 0, total: 4 });

    // The change itself landed in both orgs, and not in the foreign one.
    const admin = getTestDb() as any;
    const assigned = await admin
      .select({ id: tickets.id, assignedTo: tickets.assignedTo })
      .from(tickets)
      .where(inArray(tickets.id, [a1, a2, b1, foreign]));
    const assignee = new Map(assigned.map((r: { id: string; assignedTo: string | null }) => [r.id, r.assignedTo]));
    expect(assignee.get(a1)).toBe(user.id);
    expect(assignee.get(a2)).toBe(user.id);
    expect(assignee.get(b1)).toBe(user.id);
    expect(assignee.get(foreign)).toBeNull();

    const rows = await awaitAuditRows<AuditRow>(
      () =>
        admin
          .select({ orgId: auditLogs.orgId, resourceId: auditLogs.resourceId, result: auditLogs.result, details: auditLogs.details })
          .from(auditLogs)
          .where(and(eq(auditLogs.action, 'ticket.bulk_assign'), eq(auditLogs.actorId, user.id))),
      2,
    );
    expect(rows).toHaveLength(2);
    const byOrg = new Map(rows.map((r) => [r.orgId, r]));
    expect([...byOrg.keys()].sort()).toEqual([orgA.id, orgB.id].sort());

    const rowA = byOrg.get(orgA.id)!;
    expect(rowA.result).toBe('success');
    expect([a1, a2]).toContain(rowA.resourceId);
    const detailsA = rowA.details as { ticketIds: string[]; updated: number; skipped: number; failed: number; skippedReasons: Record<string, number> };
    expect([...detailsA.ticketIds].sort()).toEqual([a1, a2].sort());
    expect(detailsA).toMatchObject({ updated: 2, skipped: 0, failed: 0, skippedReasons: {} });

    const rowB = byOrg.get(orgB.id)!;
    expect(rowB.result).toBe('success');
    expect(rowB.resourceId).toBe(b1);
    const detailsB = rowB.details as { ticketIds: string[]; updated: number; skipped: number; failed: number; skippedReasons: Record<string, number> };
    expect(detailsB.ticketIds).toEqual([b1]);
    expect(detailsB).toMatchObject({ updated: 1, skipped: 0, failed: 0, skippedReasons: {} });

    // The out-of-reach id is in neither row.
    expect(JSON.stringify(rows)).not.toContain(foreign);
  });
});
