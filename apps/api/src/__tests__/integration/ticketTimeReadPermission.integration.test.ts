/**
 * Per-ticket time data needs `time_entries:read` (real driver, app role).
 *
 * `GET /tickets/:id/time-entries` and `GET /tickets/:id/billing-summary` carry
 * time-entry rows, minutes, rates and amounts. A partner role that can read
 * tickets but not time entries is refused both; the same role with
 * `time_entries:read` is served both, and the ticket's parts list stays
 * readable on `tickets:read` alone.
 *
 * The route unit suite (routes/tickets/parts.test.ts) mocks the permission
 * middleware; this runs the real middleware chain, the real role grant
 * resolution and the request transaction as `breeze_app`.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { ticketsRoutes } from '../../routes/tickets';
import { timeEntriesRoutes } from '../../routes/timeEntries';
import { partnerUsers, tickets, timeEntries } from '../../db/schema';
import { createIntegrationTestClient, createOrganization, type IntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

function uid(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function buildApp(): Hono {
  const app = new Hono();
  app.route('/tickets', ticketsRoutes);
  app.route('/time-entries', timeEntriesRoutes);
  return app;
}

/** A partner-scope caller holding exactly `perms`, plus one ticket with one closed time entry in its org. */
async function seedCaller(perms: Array<{ resource: string; action: string }>) {
  const client = await createIntegrationTestClient(buildApp(), { scope: 'partner', rolePermissions: perms });
  const { partner, organization, user } = client.env;
  const admin = getTestDb() as any;
  const sfx = uid();
  const [ticket] = await admin
    .insert(tickets)
    .values({
      orgId: organization.id,
      partnerId: partner.id,
      ticketNumber: `TTR-${sfx}`,
      subject: `time read ${sfx}`,
      source: 'manual',
    })
    .returning({ id: tickets.id });
  await admin.insert(timeEntries).values({
    partnerId: partner.id,
    orgId: organization.id,
    userId: user.id,
    ticketId: ticket!.id,
    startedAt: new Date(Date.now() - 3_600_000),
    endedAt: new Date(Date.now() - 1_800_000),
    durationMinutes: 30,
    isBillable: true,
    hourlyRate: '120.00',
    currencyCode: 'USD',
    description: `marker ${sfx}`,
  });
  return { client, ticketId: ticket!.id as string };
}

async function readTime(client: IntegrationTestClient, ticketId: string) {
  const list = await client.get(`/tickets/${ticketId}/time-entries`);
  const summary = await client.get(`/tickets/${ticketId}/billing-summary`);
  return { list, summary };
}

describe('per-ticket time data requires time_entries:read', () => {
  it('refuses a ticket reader without time read, and still serves the parts list', async () => {
    const { client, ticketId } = await seedCaller([{ resource: 'tickets', action: 'read' }]);

    // Positive control: the ticket is in this caller's reach.
    const parts = await client.get(`/tickets/${ticketId}/parts`);
    expect(parts.status).toBe(200);

    const { list, summary } = await readTime(client, ticketId);
    expect(list.status).toBe(403);
    expect(summary.status).toBe(403);
    const listText = await list.text();
    const summaryText = await summary.text();
    expect(listText).not.toContain('marker ');
    expect(summaryText).not.toContain('totalMinutes');
  });

  it('serves a ticket reader that also holds time read', async () => {
    const { client, ticketId } = await seedCaller([
      { resource: 'tickets', action: 'read' },
      { resource: 'time_entries', action: 'read' },
    ]);

    const { list, summary } = await readTime(client, ticketId);
    expect(list.status).toBe(200);
    expect(summary.status).toBe(200);
    const listBody = (await list.json()) as { data: Array<{ description: string | null }>; total: number };
    expect(listBody.total).toBe(1);
    expect(listBody.data[0]!.description).toMatch(/^marker /);
    const summaryBody = (await summary.json()) as { data: { time: { totalMinutes: number } } };
    expect(summaryBody.data.time.totalMinutes).toBe(30);
  });
});

describe('the timesheet names the ticket and its organization', () => {
  const PERMS = [
    { resource: 'tickets', action: 'read' },
    { resource: 'time_entries', action: 'read' },
  ];

  /** Monday 00:00 UTC of the week that holds `d`, as the timesheet asks for it. */
  function weekOf(d: Date): string {
    const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
    return day.toISOString().slice(0, 10);
  }

  async function readSheetAndList(client: IntegrationTestClient, startedAt: Date) {
    const sheet = await client.get(`/time-entries/timesheet?weekStart=${weekOf(startedAt)}`);
    const list = await client.get('/time-entries');
    expect(sheet.status).toBe(200);
    expect(list.status).toBe(200);
    return { sheet: await sheet.text(), list: await list.text() };
  }

  it('answers ticket subject and organization name to a person who may see the ticket', async () => {
    const { client, ticketId } = await seedCaller(PERMS);
    const [entry] = await (getTestDb() as any).select().from(timeEntries).where(eq(timeEntries.ticketId, ticketId));
    const { sheet, list } = await readSheetAndList(client, entry.startedAt);

    const row = (JSON.parse(sheet) as { data: { days: Array<{ entries: Array<Record<string, unknown>> }> } })
      .data.days.flatMap((d) => d.entries)[0]!;
    expect(row).toMatchObject({ ticketId, orgName: client.env.organization.name });
    expect(row.ticketSubject).toMatch(/^time read /);
    expect((JSON.parse(list) as { data: Array<Record<string, unknown>> }).data[0])
      .toMatchObject({ ticketId, orgName: client.env.organization.name });
  });

  it('answers neither the entry, the ticket nor the organization to a person whose access ends at another organization', async () => {
    const { client, ticketId } = await seedCaller(PERMS);
    const admin = getTestDb() as any;
    const [entry] = await admin.select().from(timeEntries).where(eq(timeEntries.ticketId, ticketId));
    const other = await createOrganization({ partnerId: client.env.partner.id });
    await admin.update(partnerUsers).set({ orgAccess: 'selected', orgIds: [other.id] })
      .where(eq(partnerUsers.userId, client.env.user.id));

    const { sheet, list } = await readSheetAndList(client, entry.startedAt);
    for (const body of [sheet, list]) {
      expect(body).not.toContain(ticketId);
      expect(body).not.toContain('time read ');
      expect(body).not.toContain(client.env.organization.name);
    }
  });
});
