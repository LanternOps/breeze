/**
 * The Service Management switch on ticket creation, through the real sign-in
 * checks, routes and row security. No mocks. `siteFixture` asserts that the API
 * connects as the unprivileged `breeze_app` role.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { withDbAccessContext } from '../../db';
import { partnerTicketSequences, partners, portalUsers, psaConnections, ticketEmailInbound, tickets } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { portalRoutes } from '../../routes/portal';
import { ticketsRoutes } from '../../routes/tickets';
import { hashPassword } from '../../services/password';
import { convertEmailInbound } from '../../services/ticketConfigService';
import { getTestDb } from './setup';
import { createUser } from './db-utils';
import { request, siteFixture } from './siteHttpFixtures';

const app = new Hono();
app.route('/portal', portalRoutes);
app.use('/tickets/*', authMiddleware);
app.route('/tickets', ticketsRoutes);

type Fixture = Awaited<ReturnType<typeof siteFixture>>;
type Mode = 'native' | 'external' | 'off';

/** `external` is storable only together with a partner-wide PSA connection. */
const setMode = async (f: Fixture, mode: Mode) => {
  let connectionId: string | null = null;
  if (mode === 'external') {
    const [connection] = await getTestDb().insert(psaConnections).values({
      orgId: null, partnerId: f.partner.id, provider: 'halo', name: 'PSA', credentials: {},
    }).returning({ id: psaConnections.id });
    connectionId = connection!.id;
  }
  await getTestDb().update(partners)
    .set({ serviceManagementMode: mode, serviceManagementPsaConnectionId: connectionId }).where(eq(partners.id, f.partner.id));
};
const written = async (f: Fixture) => ({
  tickets: (await getTestDb().select({ id: tickets.id }).from(tickets).where(eq(tickets.orgId, f.org.id))).length,
  numbers: (await getTestDb().select({ counter: partnerTicketSequences.counter }).from(partnerTicketSequences)
    .where(eq(partnerTicketSequences.partnerId, f.partner.id))).reduce((sum, row) => sum + row.counter, 0),
});

const asOrganizationUser = async (f: Fixture) => {
  const { token } = await f.actor(null, [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'write' }]);
  return () => request(app, token, 'POST', '/tickets', { orgId: f.org.id, subject: 'Printer broken' });
};

const asPortalUser = async (f: Fixture) => {
  const email = `portal-gate-${randomUUID()}@example.test`;
  const password = 'PortalPass123!';
  await getTestDb().insert(portalUsers).values({
    browserAccess: 'granted', orgId: f.org.id, email, name: 'Portal person', status: 'active', passwordHash: await hashPassword(password),
  });
  const login = await request(app, undefined, 'POST', '/portal/auth/login', { email, password, orgId: f.org.id });
  expect(login.status).toBe(200);
  const { accessToken } = await login.json() as { accessToken: string };
  return () => request(app, accessToken, 'POST', '/portal/tickets', {
    subject: 'Printer broken', description: 'It makes a loud clicking noise now',
  });
};

it.each([['organization', asOrganizationUser], ['portal', asPortalUser]] as const)(
  'answers 409 to an %s user while the mode is off and writes neither a ticket nor a number; native and external create',
  async (_who, prepare) => {
    const f = await siteFixture();
    // The other partner's mode never decides.
    await getTestDb().update(partners).set({ serviceManagementMode: 'off' }).where(eq(partners.id, f.foreignPartner.id));
    const create = await prepare(f);

    await setMode(f, 'off');
    const refused = await create();
    const text = await refused.text();
    expect(refused.status, text).toBe(409);
    expect(JSON.parse(text)).toMatchObject({ code: 'service_management_off', error: expect.stringMatching(/turned off/i) });
    expect(await written(f)).toEqual({ tickets: 0, numbers: 0 });

    for (const [index, mode] of (['native', 'external'] as const).entries()) {
      await setMode(f, mode);
      const created = await create();
      expect(created.status, `${mode}: ${await created.text()}`).toBe(201);
      expect(await written(f)).toEqual({ tickets: index + 1, numbers: index + 1 });
    }
  }, 60_000);

it('a refused conversion leaves the email in the review queue, also when the caller handles the refusal', async () => {
  const f = await siteFixture();
  await setMode(f, 'off');
  const staff = await createUser({ partnerId: f.partner.id, email: `${randomUUID()}@example.test` });
  const [mail] = await getTestDb().insert(ticketEmailInbound).values({
    partnerId: f.partner.id, provider: 'mailgun', providerMessageId: `<${randomUUID()}@example.test>`, fromAddress: 'sender@example.test',
    toAddress: 'help@example.test', subject: 'Printer broken', parseStatus: 'quarantined', raw: { bodyText: 'help' },
  }).returning({ id: ticketEmailInbound.id });

  await withDbAccessContext({
    scope: 'partner', orgId: null, accessibleOrgIds: [f.org.id], accessiblePartnerIds: [f.partner.id],
    currentPartnerId: f.partner.id, userId: staff.id,
  }, () => expect(convertEmailInbound(f.partner.id, mail!.id, f.org.id, { kind: 'user', userId: staff.id, name: 'Tech' }))
    .rejects.toMatchObject({ status: 409, code: 'service_management_off' }));

  const [after] = await getTestDb().select({ parseStatus: ticketEmailInbound.parseStatus, ticketId: ticketEmailInbound.ticketId })
    .from(ticketEmailInbound).where(eq(ticketEmailInbound.id, mail!.id));
  expect(after).toEqual({ parseStatus: 'quarantined', ticketId: null });
  expect(await written(f)).toEqual({ tickets: 0, numbers: 0 });
});
