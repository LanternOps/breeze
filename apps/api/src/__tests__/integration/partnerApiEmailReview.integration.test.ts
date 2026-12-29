/**
 * #15065: the inbound email review queue on the Partner API, with real
 * authentication, row level security, ticket creation and audit.
 */
import './setup';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '../../db';
import { auditLogs, customerEmailDomains, organizations, partnerServicePrincipals, ticketEmailInbound, tickets } from '../../db/schema';
import { partnerApiAuthMiddleware } from '../../middleware/partnerApiAuth';
import { partnerEmailReviewRoutes } from '../../routes/partnerApi/emailReview';
import { issuePartnerServicePrincipalKey } from '../../services/partnerServicePrincipalKeys';
import type { PartnerServicePrincipalScope } from '../../services/partnerServicePrincipalScopes';
import { createOrganization, createPartner, createUser, userEpochs, ensurePartnerServicePrincipalOwner } from './db-utils';
import { getTestDb } from './setup';

vi.mock('../../config/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/env')>();
  return { ...actual, PARTNER_API_CURSOR_SIGNING_KEY: Buffer.from('0123456789abcdef0123456789abcdef', 'utf8') };
});

const runDb = it.runIf(!!process.env.DATABASE_URL);
const BOTH: PartnerServicePrincipalScope[] = ['email-review:read', 'email-review:write'];

async function issueKey(partnerId: string, userId: string, scopes: PartnerServicePrincipalScope[]) {
  const admin = getTestDb();
  const [principal] = await admin.insert(partnerServicePrincipals).values({
    partnerId, name: `Email review ${crypto.randomUUID()}`, scopes,
    sourceCidrs: [], expiresAt: null, createdBy: userId, updatedBy: userId,
  }).returning();
  if (!principal) throw new Error('principal seed failed');
  await ensurePartnerServicePrincipalOwner(userId, partnerId);
  const { rawKey } = await issuePartnerServicePrincipalKey(admin as unknown as Database, {
    partnerServicePrincipalId: principal.id, partnerId, name: 'Email review key',
    actorId: userId, actorSessionEpochs: await userEpochs(userId),
  });
  return { principal, rawKey };
}

async function seed() {
  const partner = await createPartner();
  const user = await createUser({ partnerId: partner.id });
  const org = await createOrganization({ partnerId: partner.id });
  return { partner, user, org };
}

async function heldMail(partnerId: string, over: Partial<typeof ticketEmailInbound.$inferInsert> = {}) {
  const [row] = await getTestDb().insert(ticketEmailInbound).values({
    partnerId, provider: 'mailgun', providerMessageId: crypto.randomUUID(),
    fromAddress: 'jane@customer.example', toAddress: 'help@tickets.example', subject: 'Printer is down',
    parseStatus: 'quarantined', error: 'unknown sender', raw: { 'stripped-text': 'It does not print.' }, ...over,
  }).returning();
  return row!;
}

const stored = async (id: string) => (await getTestDb().select().from(ticketEmailInbound).where(eq(ticketEmailInbound.id, id)))[0]!;

function client(key: string) {
  const app = new Hono();
  app.use('*', partnerApiAuthMiddleware);
  app.route('/', partnerEmailReviewRoutes);
  return async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method, headers: { 'X-API-Key': key, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* the middleware answers some refusals as text */ }
    return { status: res.status, json };
  };
}

describe('Partner API email review (#15065)', () => {
  runDb('lists the held mail of its own partner in pages, and handling one between two pages skips none', async () => {
    const mine = await seed();
    const other = await seed();
    await heldMail(other.partner.id);
    const held = [await heldMail(mine.partner.id), await heldMail(mine.partner.id, { parseStatus: 'failed' }), await heldMail(mine.partner.id)]
      .map((row) => row.id).sort();
    await heldMail(mine.partner.id, { parseStatus: 'created' });
    await heldMail(mine.partner.id, { parseStatus: 'ignored' });
    const call = client((await issueKey(mine.partner.id, mine.user.id, BOTH)).rawKey);

    const first = await call('GET', '/email-review?limit=1');
    expect(first.status).toBe(200);
    expect(first.json.data).toEqual([expect.objectContaining({
      id: held[0], fromAddress: 'jane@customer.example', subject: 'Printer is down',
    })]);
    expect((await call('POST', `/email-review/${held[0]}/dismiss`)).status).toBe(200);
    const rest = await call('GET', `/email-review?limit=5&cursor=${encodeURIComponent(first.json.nextCursor)}`);
    expect(rest.json.data.map((row: { id: string }) => row.id)).toEqual(held.slice(1));
    expect(rest.json).toMatchObject({ hasMore: false, nextCursor: null });
  });

  runDb('keeps an email listed when its subject holds a secret, without the subject', async () => {
    const mine = await seed();
    const row = await heldMail(mine.partner.id, { subject: 'password: Hunter2-Summer!' });
    const call = client((await issueKey(mine.partner.id, mine.user.id, BOTH)).rawKey);
    const { json } = await call('GET', '/email-review');
    expect(json.data).toEqual([expect.objectContaining({ id: row.id, subject: null, withheldFields: ['subject'] })]);
    expect(JSON.stringify(json)).not.toContain('Hunter2');
  });

  runDb('does not tell the error of a failed email, which can quote its text', async () => {
    const mine = await seed();
    const held = await heldMail(mine.partner.id);
    const row = await heldMail(mine.partner.id, {
      parseStatus: 'failed', error: 'Failed query: insert into "tickets" ... params: Printer is down,It does not print.',
    });
    const call = client((await issueKey(mine.partner.id, mine.user.id, BOTH)).rawKey);
    const { json } = await call('GET', '/email-review');
    expect(json.data).toHaveLength(2);
    expect(json.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: row.id, status: 'failed', reason: 'processing failed' }),
      expect.objectContaining({ id: held.id, status: 'quarantined', reason: 'unknown sender' }),
    ]));
    expect(JSON.stringify(json)).not.toContain('It does not print');
  });

  runDb('converts into a ticket of the chosen organization, once, as the principal', async () => {
    const mine = await seed();
    const row = await heldMail(mine.partner.id);
    const { principal, rawKey } = await issueKey(mine.partner.id, mine.user.id, BOTH);
    const call = client(rawKey);

    const done = await call('POST', `/email-review/${row.id}/convert`, { orgId: mine.org.id });
    expect(done.status, JSON.stringify(done.json)).toBe(201);
    const ticketId = done.json.data.ticketId as string;
    expect(done.json.data).toEqual({ id: row.id, status: 'created', ticketId, orgId: mine.org.id });
    const [ticket] = await getTestDb().select().from(tickets).where(eq(tickets.id, ticketId));
    expect(ticket).toMatchObject({
      orgId: mine.org.id, source: 'email', subject: 'Printer is down', description: 'It does not print.', submitterEmail: 'jane@customer.example',
    });

    const again = await call('POST', `/email-review/${row.id}/convert`, { orgId: mine.org.id });
    expect(again).toMatchObject({ status: 409, json: { code: 'partner_email_review_already_handled', details: { status: 'created', ticketId } } });
    expect((await call('POST', `/email-review/${row.id}/dismiss`)).status).toBe(409);
    expect(await stored(row.id)).toMatchObject({ parseStatus: 'created', ticketId });
    expect(await getTestDb().select().from(tickets).where(eq(tickets.orgId, mine.org.id))).toHaveLength(1);

    await vi.waitFor(async () => {
      const entries = await getTestDb().select().from(auditLogs)
        .where(and(eq(auditLogs.resourceId, row.id), eq(auditLogs.action, 'ticket_email_inbound.convert')));
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ actorType: 'api_key', actorId: principal.id, partnerId: mine.partner.id });
      expect(entries[0]!.details).toMatchObject({ orgId: mine.org.id, ticketId, partnerServicePrincipalId: principal.id });
    }, { timeout: 5_000 });
  });

  runDb('convert and dismiss sent together: one wins, and a ticket is never left on an ignored email', async () => {
    const mine = await seed();
    const call = client((await issueKey(mine.partner.id, mine.user.id, BOTH)).rawKey);
    for (let round = 0; round < 6; round++) {
      const row = await heldMail(mine.partner.id);
      const answers = await Promise.all([
        call('POST', `/email-review/${row.id}/convert`, { orgId: mine.org.id }), call('POST', `/email-review/${row.id}/dismiss`),
      ]);
      expect(answers.filter((answer) => answer.status < 300)).toHaveLength(1);
      expect(answers.filter((answer) => answer.status === 409)).toHaveLength(1);
      const after = await stored(row.id);
      expect(after.parseStatus === 'created').toBe(after.ticketId !== null);
    }
  });

  runDb('refuses other partners, organizations out of reach, and keys without the scope', async () => {
    const mine = await seed();
    const other = await seed();
    const inactive = await createOrganization({ partnerId: mine.partner.id });
    await getTestDb().update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, inactive.id));
    const [own, foreign] = [await heldMail(mine.partner.id), await heldMail(other.partner.id)];
    const call = client((await issueKey(mine.partner.id, mine.user.id, BOTH)).rawKey);

    expect(await call('POST', `/email-review/${foreign.id}/convert`, { orgId: mine.org.id })).toMatchObject({ status: 404, json: { code: 'partner_email_review_not_found' } });
    expect((await call('POST', `/email-review/${foreign.id}/dismiss`)).status).toBe(404);
    for (const orgId of [other.org.id, inactive.id]) {
      expect(await call('POST', `/email-review/${own.id}/convert`, { orgId })).toMatchObject({ status: 403, json: { code: 'partner_email_review_org_access_denied' } });
    }

    const reader = client((await issueKey(mine.partner.id, mine.user.id, ['email-review:read', 'tickets:write'])).rawKey);
    expect((await reader('GET', '/email-review')).status).toBe(200);
    expect((await reader('POST', `/email-review/${own.id}/dismiss`)).status).toBe(403);
    const writer = client((await issueKey(mine.partner.id, mine.user.id, ['email-review:write', 'tickets:read'])).rawKey);
    expect((await writer('GET', '/email-review')).status).toBe(403);
    expect((await writer('GET', '/customer-email-domains')).status).toBe(403);
    expect([(await stored(own.id)).parseStatus, (await stored(foreign.id)).parseStatus]).toEqual(['quarantined', 'quarantined']);
  });

  runDb('lists the customer email domains of its own partner, without the DNS token', async () => {
    const mine = await seed();
    const other = await seed();
    await getTestDb().insert(customerEmailDomains).values([
      { partnerId: mine.partner.id, orgId: mine.org.id, domain: 'customer.example' },
      { partnerId: other.partner.id, orgId: other.org.id, domain: 'elsewhere.example' },
    ]);
    const call = client((await issueKey(mine.partner.id, mine.user.id, BOTH)).rawKey);
    const { status, json } = await call('GET', '/customer-email-domains');
    expect(status).toBe(200);
    expect(json.data).toHaveLength(1);
    expect(Object.keys(json.data[0]).sort()).toEqual(['autoCreateContact', 'domain', 'id', 'isActive', 'orgId', 'verifiedAt']);
    expect(json.data[0]).toMatchObject({ orgId: mine.org.id, domain: 'customer.example' });
  });
});
