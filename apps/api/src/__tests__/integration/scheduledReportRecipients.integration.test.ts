/**
 * Who a scheduled report runs as, and who it is mailed to, against real
 * PostgreSQL through the production middleware chain.
 *
 * - Every recipient writer (contact add, convert, remove, PUT of the typed
 *   list) re-stamps the report to the caller who passed the export + MFA rule,
 *   and nothing else does.
 * - The re-stamp writes from the row as it stands under its own lock, so a
 *   reauthorize that committed after the writer's first read is kept.
 * - A contact's email address is where a scheduled report goes: changing it
 *   is a recipient change, so it needs the same rule and re-stamps.
 * - `generate_report` carries the stored typed list over at write time, so a
 *   recipient removed after the tool's read does not come back.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  billingProfiles,
  contactRoles,
  contacts,
  m365Connections,
  orgBillingProfileAssignments,
  organizationUsers,
  organizations,
  reportScheduleRecipients,
  reportSeries,
  reports,
  sites,
} from '../../db/schema';
import { authMiddleware, requirePermission, type AuthContext } from '../../middleware/auth';
import { invoiceSettingsRoutes } from '../../routes/invoices/settings';
import { orgRoutes } from '../../routes/orgs';
import { reportRoutes } from '../../routes/reports';
import { restampAfterRecipientChange } from '../../routes/reports/recipientRestamp';
import { registerFleetTools } from '../../services/aiToolsFleet';
import type { AiTool } from '../../services/aiTools';
import { importDirectoryContact } from '../../services/contacts/import';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { clearPermissionCache, type UserPermissions } from '../../services/permissions';
import { siteScopeFingerprint, type SiteScopeV1 } from '../../services/siteScope';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
  setupTestEnvironment,
} from './db-utils';
import { getTestDb } from './setup';

// The directory binding reads the directory user through the Graph read
// service; that read is the one piece replaced here.
const { directoryRead } = vi.hoisted(() => ({ directoryRead: vi.fn() }));
vi.mock('../../services/m365ControlPlane/readActionService', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  executeM365ReadAction: directoryRead,
}));

const runDb = it.runIf(!!process.env.DATABASE_URL);

const EVERYTHING = [{ resource: '*', action: '*' }];
const NO_EXPORT = [
  { resource: 'organizations', action: 'read' },
  { resource: 'organizations', action: 'write' },
  { resource: 'reports', action: 'read' },
  { resource: 'reports', action: 'write' },
  { resource: 'devices', action: 'read' },
  { resource: 'sites', action: 'read' },
  { resource: 'sites', action: 'write' },
];

interface Principal {
  id: string;
  token: string;
}

interface Fixture {
  partnerId: string;
  orgId: string;
  siteA: string;
  creator: Principal;
  exporter: Principal;
  exporter2: Principal;
  editor: Principal;
}

function buildApp(): Hono {
  return new Hono().route('/orgs', orgRoutes).route('/reports', reportRoutes);
}

async function principal(partnerId: string, orgId: string, permissions: Array<{ resource: string; action: string }>): Promise<Principal> {
  const user = await createUser({ partnerId, orgId });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, permissions);
  await assignUserToOrganization(user.id, orgId, role.id);
  await clearPermissionCache(user.id);
  const payload: Omit<TokenPayload, 'type'> = {
    sub: user.id,
    email: user.email,
    roleId: role.id,
    orgId,
    partnerId,
    scope: 'organization',
    mfa: true,
    mfa_src: 'factor',
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  };
  return { id: user.id, token: await createAccessToken(payload) };
}

async function fixture(): Promise<Fixture> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  return {
    partnerId: partner.id,
    orgId: org.id,
    siteA: site.id,
    creator: await principal(partner.id, org.id, EVERYTHING),
    exporter: await principal(partner.id, org.id, EVERYTHING),
    exporter2: await principal(partner.id, org.id, EVERYTHING),
    editor: await principal(partner.id, org.id, NO_EXPORT),
  };
}

function request(app: Hono, token: string, method: string, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** The request's own AuthContext and permission set, as a route handler sees them. */
async function captureAuth(token: string): Promise<{ auth: AuthContext; permissions: UserPermissions }> {
  let captured: { auth: AuthContext; permissions: UserPermissions } | null = null;
  const probe = new Hono();
  probe.use('*', authMiddleware);
  probe.get('/probe', requirePermission('reports', 'read'), (c) => {
    captured = { auth: c.get('auth') as AuthContext, permissions: c.get('permissions') as UserPermissions };
    return c.json({ ok: true });
  });
  const res = await probe.request('/probe', { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  return captured!;
}

function scopeColumns(scope: SiteScopeV1, userId: string) {
  return {
    executionScopeVersion: 1,
    executionScopeKind: scope.kind,
    executionScopeSiteIds: scope.kind === 'restricted' ? scope.siteIds : null,
    executionScopeUserId: userId,
    executionScopeFingerprint: siteScopeFingerprint(scope),
    executionScopeCapturedAt: new Date('2026-07-01T00:00:00.000Z'),
    executionScopePrincipalKind: 'user' as const,
  };
}

async function seedReport(f: Fixture, opts: {
  scope?: SiteScopeV1;
  schedule?: 'one_time' | 'weekly';
  emailRecipients?: string[];
} = {}): Promise<string> {
  const scope: SiteScopeV1 = opts.scope ?? { version: 1, kind: 'unrestricted', orgId: f.orgId };
  const [row] = await getTestDb().insert(reports).values({
    orgId: f.orgId,
    name: `Weekly ${randomUUID().slice(0, 6)}`,
    type: 'device_inventory',
    config: opts.emailRecipients ? { emailRecipients: opts.emailRecipients } : {},
    schedule: opts.schedule ?? 'weekly',
    format: 'csv',
    createdBy: f.creator.id,
    ...scopeColumns(scope, f.creator.id),
  }).returning({ id: reports.id });
  return row!.id;
}

async function seedContact(orgId: string, email: string, opts: { primary?: boolean } = {}): Promise<string> {
  const [row] = await getTestDb().insert(contacts).values({
    orgId,
    name: email.split('@')[0]!,
    email,
    roles: [],
    isPrimary: opts.primary ?? false,
  }).returning({ id: contacts.id });
  return row!.id;
}

async function addRecipientRow(reportId: string, orgId: string, contactId: string, mode: 'add' | 'remove' = 'add') {
  await getTestDb().insert(reportScheduleRecipients).values({ reportId, orgId, contactId, mode });
}

async function reportRow(reportId: string) {
  const [row] = await getTestDb().select().from(reports).where(eq(reports.id, reportId)).limit(1);
  return row!;
}

async function contactEmail(contactId: string) {
  const [row] = await getTestDb().select({ email: contacts.email }).from(contacts).where(eq(contacts.id, contactId)).limit(1);
  return row?.email ?? null;
}

describe('recipient writers re-stamp who a scheduled report runs as', () => {
  runDb('a contact add by an export holder re-stamps the report to that caller and keeps its scope', async () => {
    const f = await fixture();
    const app = buildApp();
    const reportId = await seedReport(f, { scope: { version: 1, kind: 'restricted', orgId: f.orgId, siteIds: [f.siteA] } });
    const contactId = await seedContact(f.orgId, 'add@example.test');

    const res = await request(app, f.exporter.token, 'POST', `/reports/${reportId}/recipients`, { contactId });
    expect(res.status).toBe(201);

    const row = await reportRow(reportId);
    expect(row.executionScopeUserId).toBe(f.exporter.id);
    expect(row.executionScopeKind).toBe('restricted');
    expect(row.executionScopeSiteIds).toEqual([f.siteA]);
  });

  runDb('a convert by an export holder re-stamps the report', async () => {
    const f = await fixture();
    const app = buildApp();
    const reportId = await seedReport(f, { emailRecipients: ['legacy@example.test'] });

    const res = await request(app, f.exporter.token, 'POST', `/reports/${reportId}/recipients/convert`, { email: 'legacy@example.test' });
    expect(res.status).toBe(201);
    expect((await reportRow(reportId)).executionScopeUserId).toBe(f.exporter.id);
  });

  runDb('a remove re-stamps an export holder, and keeps the stamp for a caller without export', async () => {
    const f = await fixture();
    const app = buildApp();
    const reportId = await seedReport(f);
    const first = await seedContact(f.orgId, 'first@example.test');
    const second = await seedContact(f.orgId, 'second@example.test');
    await addRecipientRow(reportId, f.orgId, first);
    await addRecipientRow(reportId, f.orgId, second);

    expect((await request(app, f.editor.token, 'DELETE', `/reports/${reportId}/recipients/${first}`)).status).toBe(200);
    expect((await reportRow(reportId)).executionScopeUserId).toBe(f.creator.id);

    expect((await request(app, f.exporter.token, 'DELETE', `/reports/${reportId}/recipients/${second}`)).status).toBe(200);
    expect((await reportRow(reportId)).executionScopeUserId).toBe(f.exporter.id);
  });

  runDb('PUT re-stamps on a changed typed list, not on an equal one, and not for a narrowing without export', async () => {
    const f = await fixture();
    const app = buildApp();
    const reportId = await seedReport(f, { emailRecipients: ['a@example.test', 'b@example.test'] });

    const equal = await request(app, f.exporter.token, 'PUT', `/reports/${reportId}`, {
      config: { emailRecipients: ['B@example.test', 'a@example.test'] },
    });
    expect(equal.status).toBe(200);
    expect((await reportRow(reportId)).executionScopeUserId).toBe(f.creator.id);

    const narrowed = await request(app, f.editor.token, 'PUT', `/reports/${reportId}`, { config: {} });
    expect(narrowed.status).toBe(200);
    expect((await reportRow(reportId)).executionScopeUserId).toBe(f.creator.id);

    const changed = await request(app, f.exporter.token, 'PUT', `/reports/${reportId}`, {
      config: { emailRecipients: ['c@example.test'] },
    });
    expect(changed.status).toBe(200);
    expect((await reportRow(reportId)).executionScopeUserId).toBe(f.exporter.id);
  });
});

describe('the re-stamp writes from the row under its own lock', () => {
  runDb('a reauthorize that committed after the writer read the row is kept', async () => {
    const f = await fixture();
    const app = buildApp();
    const reportId = await seedReport(f, { scope: { version: 1, kind: 'restricted', orgId: f.orgId, siteIds: [f.siteA] } });
    const stale = await reportRow(reportId);

    // Another export holder widens the report to the whole organization.
    expect((await request(app, f.exporter2.token, 'POST', `/reports/${reportId}/reauthorize`)).status).toBe(200);
    expect((await reportRow(reportId)).executionScopeKind).toBe('unrestricted');

    const caller = await captureAuth(f.exporter.token);
    const moved = await withSystemDbAccessContext(() =>
      db.transaction((tx) => restampAfterRecipientChange(tx, stale, caller.auth, caller.permissions)));
    expect(moved).toBe(true);

    const row = await reportRow(reportId);
    expect(row.executionScopeUserId).toBe(f.exporter.id);
    expect(row.executionScopeKind).toBe('unrestricted');
    expect(row.executionScopeSiteIds).toBeNull();
    expect(row.executionScopeFingerprint).toBe(siteScopeFingerprint({ version: 1, kind: 'unrestricted', orgId: f.orgId }));
  });

  runDb('a reauthorize still holding the row when the re-stamp starts is kept', async () => {
    const f = await fixture();
    const reportId = await seedReport(f, { scope: { version: 1, kind: 'restricted', orgId: f.orgId, siteIds: [f.siteA] } });
    const stale = await reportRow(reportId);
    const caller = await captureAuth(f.exporter.token);
    const wide: SiteScopeV1 = { version: 1, kind: 'unrestricted', orgId: f.orgId };

    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let written!: () => void;
    const reauthorizeWritten = new Promise<void>((resolve) => { written = resolve; });
    // A reauthorize's write, held open on the row.
    const reauthorize = getTestDb().transaction(async (tx) => {
      await tx.update(reports).set(scopeColumns(wide, f.exporter2.id)).where(eq(reports.id, reportId));
      written();
      await held;
    });
    await reauthorizeWritten;

    const restamp = withSystemDbAccessContext(() =>
      db.transaction((tx) => restampAfterRecipientChange(tx, stale, caller.auth, caller.permissions)));
    for (let i = 0; i < 100; i += 1) {
      const [waiting] = await getTestDb().execute(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'`) as unknown as Array<{ n: number }>;
      if ((waiting?.n ?? 0) > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    release();
    await reauthorize;
    expect(await restamp).toBe(true);

    const row = await reportRow(reportId);
    expect(row.executionScopeUserId).toBe(f.exporter.id);
    expect(row.executionScopeKind).toBe('unrestricted');
    expect(row.executionScopeFingerprint).toBe(siteScopeFingerprint(wide));
  });

  runDb('two re-stamps at once from stale reads leave one consistent stamp', async () => {
    const f = await fixture();
    const app = buildApp();
    const reportId = await seedReport(f, { scope: { version: 1, kind: 'restricted', orgId: f.orgId, siteIds: [f.siteA] } });
    const stale = await reportRow(reportId);
    expect((await request(app, f.creator.token, 'POST', `/reports/${reportId}/reauthorize`)).status).toBe(200);

    const one = await captureAuth(f.exporter.token);
    const two = await captureAuth(f.exporter2.token);
    const results = await Promise.all([one, two].map((caller) => withSystemDbAccessContext(() =>
      db.transaction((tx) => restampAfterRecipientChange(tx, stale, caller.auth, caller.permissions)))));
    expect(results).toEqual([true, true]);

    const row = await reportRow(reportId);
    expect([f.exporter.id, f.exporter2.id]).toContain(row.executionScopeUserId);
    expect(row.executionScopeKind).toBe('unrestricted');
    expect(row.executionScopeFingerprint).toBe(siteScopeFingerprint({ version: 1, kind: 'unrestricted', orgId: f.orgId }));
  });

  runDb('two contact adds at once both land, without a deadlock, and the stamp names one of the two callers', async () => {
    const f = await fixture();
    const app = buildApp();
    const reportId = await seedReport(f);
    const c1 = await seedContact(f.orgId, 'one@example.test');
    const c2 = await seedContact(f.orgId, 'two@example.test');

    const [r1, r2] = await Promise.all([
      request(app, f.exporter.token, 'POST', `/reports/${reportId}/recipients`, { contactId: c1 }),
      request(app, f.exporter2.token, 'POST', `/reports/${reportId}/recipients`, { contactId: c2 }),
    ]);
    expect([r1.status, r2.status]).toEqual([201, 201]);

    const rows = await getTestDb().select({ contactId: reportScheduleRecipients.contactId })
      .from(reportScheduleRecipients).where(eq(reportScheduleRecipients.reportId, reportId));
    expect(rows.map((r) => r.contactId).sort()).toEqual([c1, c2].sort());
    const row = await reportRow(reportId);
    expect([f.exporter.id, f.exporter2.id]).toContain(row.executionScopeUserId);
    expect(row.executionScopeFingerprint).toBe(siteScopeFingerprint({ version: 1, kind: 'unrestricted', orgId: f.orgId }));
  });
});

describe('changing the address of a contact who receives a scheduled report', () => {
  runDb('is refused for a caller without export, before any write, with the cause and what to do', async () => {
    const f = await fixture();
    const app = buildApp();
    const reportId = await seedReport(f);
    const contactId = await seedContact(f.orgId, 'recipient@example.test');
    await addRecipientRow(reportId, f.orgId, contactId);

    const res = await request(app, f.editor.token, 'PATCH', `/orgs/contacts/${contactId}`, {
      email: 'elsewhere@example.test',
      name: 'Renamed in the same request',
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: string; code?: string };
    expect(body.code).toBe('contact_receives_scheduled_reports');
    expect(body.error).toMatch(/receives scheduled reports/i);
    expect(body.error).toMatch(/export/i);
    expect(body.error).toMatch(/remove the contact from/i);

    expect(await contactEmail(contactId)).toBe('recipient@example.test');
    const [named] = await getTestDb().select({ name: contacts.name }).from(contacts).where(eq(contacts.id, contactId));
    expect(named!.name).toBe('recipient');
    expect((await reportRow(reportId)).executionScopeUserId).toBe(f.creator.id);
  });

  runDb('every other field stays editable by that caller, and the same address in another case is no change', async () => {
    const f = await fixture();
    const app = buildApp();
    const reportId = await seedReport(f);
    const contactId = await seedContact(f.orgId, 'recipient@example.test');
    await addRecipientRow(reportId, f.orgId, contactId);

    const res = await request(app, f.editor.token, 'PATCH', `/orgs/contacts/${contactId}`, {
      name: 'New name', phone: '+1 555 0100', title: 'Office manager',
    });
    expect(res.status).toBe(200);
    const sameAddress = await request(app, f.editor.token, 'PATCH', `/orgs/contacts/${contactId}`, { email: 'Recipient@Example.test' });
    expect(sameAddress.status).toBe(200);
    expect(await contactEmail(contactId)).toBe('recipient@example.test');
    expect((await reportRow(reportId)).executionScopeUserId).toBe(f.creator.id);
  });

  runDb('the address of a contact who receives no scheduled report stays editable without export', async () => {
    const f = await fixture();
    const app = buildApp();
    const unused = await seedContact(f.orgId, 'nobody@example.test');

    expect((await request(app, f.editor.token, 'PATCH', `/orgs/contacts/${unused}`, { email: 'moved2@example.test' })).status).toBe(200);
    expect(await contactEmail(unused)).toBe('moved2@example.test');
  });

  runDb('a one-time report counts, so a later schedule-only save cannot start mailing a moved address', async () => {
    const f = await fixture();
    const app = buildApp();
    const oneTime = await seedReport(f, { schedule: 'one_time' });
    const contactId = await seedContact(f.orgId, 'one-time@example.test');
    await addRecipientRow(oneTime, f.orgId, contactId);

    const moved = await request(app, f.editor.token, 'PATCH', `/orgs/contacts/${contactId}`, { email: 'elsewhere@example.test' });
    expect(moved.status).toBe(403);
    expect(((await moved.json()) as { code?: string }).code).toBe('contact_receives_scheduled_reports');

    // Switching the report back to a schedule is a plain report edit.
    expect((await request(app, f.editor.token, 'PUT', `/reports/${oneTime}`, { schedule: 'weekly' })).status).toBe(200);
    const row = await reportRow(oneTime);
    expect(row.schedule).toBe('weekly');
    expect(row.executionScopeUserId).toBe(f.creator.id);
    expect(await contactEmail(contactId)).toBe('one-time@example.test');

    // An export holder may still change it, and takes the report on.
    expect((await request(app, f.exporter.token, 'PATCH', `/orgs/contacts/${contactId}`, { email: 'elsewhere@example.test' })).status).toBe(200);
    expect(await contactEmail(contactId)).toBe('elsewhere@example.test');
    expect((await reportRow(oneTime)).executionScopeUserId).toBe(f.exporter.id);
  });

  runDb('an archived report counts too', async () => {
    const f = await fixture();
    const app = buildApp();
    const archived = await seedReport(f);
    await getTestDb().update(reports).set({ archivedAt: new Date() }).where(eq(reports.id, archived));
    const contactId = await seedContact(f.orgId, 'archived@example.test');
    await addRecipientRow(archived, f.orgId, contactId);

    expect((await request(app, f.editor.token, 'PATCH', `/orgs/contacts/${contactId}`, { email: 'elsewhere@example.test' })).status).toBe(403);
    expect(await contactEmail(contactId)).toBe('archived@example.test');
  });

  runDb('an export holder with MFA may change it, and the report is re-stamped to them in the same transaction', async () => {
    const f = await fixture();
    const app = buildApp();
    const reportId = await seedReport(f, { scope: { version: 1, kind: 'restricted', orgId: f.orgId, siteIds: [f.siteA] } });
    const contactId = await seedContact(f.orgId, 'recipient@example.test');
    await addRecipientRow(reportId, f.orgId, contactId);

    const res = await request(app, f.exporter.token, 'PATCH', `/orgs/contacts/${contactId}`, { email: 'new-home@example.test' });
    expect(res.status).toBe(200);
    expect(await contactEmail(contactId)).toBe('new-home@example.test');
    const row = await reportRow(reportId);
    expect(row.executionScopeUserId).toBe(f.exporter.id);
    expect(row.executionScopeKind).toBe('restricted');
    expect(row.executionScopeSiteIds).toEqual([f.siteA]);
  });

  runDb('the site contact writer carries no caller for the rule, so it cannot move a recipient\'s address', async () => {
    const f = await fixture();
    const app = buildApp();
    const reportId = await seedReport(f);
    const [sitePrimary] = await getTestDb().insert(contacts).values({
      orgId: f.orgId, siteId: f.siteA, name: 'Front desk', email: 'desk@example.test', roles: ['site'], isPrimary: true,
    }).returning({ id: contacts.id });
    await addRecipientRow(reportId, f.orgId, sitePrimary!.id);

    const moved = await request(app, f.exporter.token, 'PATCH', `/orgs/sites/${f.siteA}`, {
      contact: { name: 'Front desk', email: 'elsewhere@example.test' },
    });
    expect(moved.status).toBe(403);
    expect(await contactEmail(sitePrimary!.id)).toBe('desk@example.test');

    const renamed = await request(app, f.editor.token, 'PATCH', `/orgs/sites/${f.siteA}`, {
      contact: { name: 'Reception', email: 'desk@example.test' },
    });
    expect(renamed.status).toBe(200);
    const [row] = await getTestDb().select({ name: contacts.name, email: contacts.email }).from(contacts).where(eq(contacts.id, sitePrimary!.id));
    expect(row).toEqual({ name: 'Reception', email: 'desk@example.test' });
  });

  runDb('a contact a report series delivers to by its rule counts as a recipient', async () => {
    const f = await fixture();
    const app = buildApp();
    const [series] = await getTestDb().insert(reportSeries).values({
      partnerId: f.partnerId, name: 'Monthly', type: 'device_inventory', schedule: 'monthly',
      recipientRule: { primaryContact: true, roles: [] },
    }).returning({ id: reportSeries.id });
    await getTestDb().execute(sql`
      INSERT INTO reports (id, org_id, name, type, schedule, series_id, series_revision)
      VALUES (${randomUUID()}, ${f.orgId}, 'Monthly', 'device_inventory', 'monthly', ${series!.id}, 1)`);
    const primary = await seedContact(f.orgId, 'primary@example.test', { primary: true });

    const refused = await request(app, f.editor.token, 'PATCH', `/orgs/contacts/${primary}`, { email: 'other@example.test' });
    expect(refused.status).toBe(403);
    expect(await contactEmail(primary)).toBe('primary@example.test');

    const allowed = await request(app, f.exporter.token, 'PATCH', `/orgs/contacts/${primary}`, { email: 'other@example.test' });
    expect(allowed.status).toBe(200);
    expect(await contactEmail(primary)).toBe('other@example.test');
  });

  runDb('a series child that excludes the contact does not count it', async () => {
    const f = await fixture();
    const app = buildApp();
    const [series] = await getTestDb().insert(reportSeries).values({
      partnerId: f.partnerId, name: 'Monthly', type: 'device_inventory', schedule: 'monthly',
      recipientRule: { primaryContact: true, roles: [] },
    }).returning({ id: reportSeries.id });
    const childId = randomUUID();
    await getTestDb().execute(sql`
      INSERT INTO reports (id, org_id, name, type, schedule, series_id, series_revision)
      VALUES (${childId}, ${f.orgId}, 'Monthly', 'device_inventory', 'monthly', ${series!.id}, 1)`);
    const primary = await seedContact(f.orgId, 'primary@example.test', { primary: true });
    await addRecipientRow(childId, f.orgId, primary, 'remove');

    const res = await request(app, f.editor.token, 'PATCH', `/orgs/contacts/${primary}`, { email: 'other@example.test' });
    expect(res.status).toBe(200);
  });
});

describe('an address change refused on a form writes nothing else from that form', () => {
  runDb('the site form: the site row, its contact field and the contact row are unchanged after the 403', async () => {
    const f = await fixture();
    const app = buildApp();
    const reportId = await seedReport(f);
    const blob = { name: 'Front desk', email: 'desk@example.test' };
    await getTestDb().update(sites).set({ contact: blob }).where(eq(sites.id, f.siteA));
    const [before] = await getTestDb().select({ name: sites.name }).from(sites).where(eq(sites.id, f.siteA));
    const [sitePrimary] = await getTestDb().insert(contacts).values({
      orgId: f.orgId, siteId: f.siteA, name: 'Front desk', email: 'desk@example.test', roles: ['site'], isPrimary: true,
    }).returning({ id: contacts.id });
    await addRecipientRow(reportId, f.orgId, sitePrimary!.id);

    const res = await request(app, f.exporter.token, 'PATCH', `/orgs/sites/${f.siteA}`, {
      name: 'Renamed site', contact: { name: 'Front desk', email: 'elsewhere@example.test' },
    });
    expect(res.status).toBe(403);

    const [site] = await getTestDb().select({ name: sites.name, contact: sites.contact }).from(sites).where(eq(sites.id, f.siteA));
    expect(site).toEqual({ name: before!.name, contact: blob });
    expect(await contactEmail(sitePrimary!.id)).toBe('desk@example.test');

    // The same form without the address change saves.
    expect((await request(app, f.exporter.token, 'PATCH', `/orgs/sites/${f.siteA}`, { name: 'Renamed site' })).status).toBe(200);
    const [renamed] = await getTestDb().select({ name: sites.name }).from(sites).where(eq(sites.id, f.siteA));
    expect(renamed!.name).toBe('Renamed site');
  });

  runDb('the organization form and the billing settings: nothing they write before the contact is kept', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const orgId = env.organization.id;
    const token = await createAccessToken({
      sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: null, partnerId: env.partner.id,
      scope: 'partner', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
    });
    const app = new Hono().route('/orgs', orgRoutes).route('/', invoiceSettingsRoutes);
    const [billing] = await getTestDb().insert(contacts).values({
      orgId, name: 'Accounts Payable', email: 'ap@example.test', roles: ['billing'], isPrimary: true,
    }).returning({ id: contacts.id });
    await getTestDb().insert(contactRoles).values({ contactId: billing!.id, orgId, role: 'billing', siteId: null, deviceGroupId: null });
    const billingBlob = { contactId: billing!.id, name: 'Accounts Payable', email: 'ap@example.test', phone: null };
    await getTestDb().update(organizations).set({ billingContact: billingBlob }).where(eq(organizations.id, orgId));
    const [report] = await getTestDb().insert(reports).values({
      orgId, name: 'Weekly', type: 'device_inventory', config: {}, schedule: 'weekly', format: 'csv',
    }).returning({ id: reports.id });
    await addRecipientRow(report!.id, orgId, billing!.id);
    const [profile] = await getTestDb().insert(billingProfiles).values({
      partnerId: env.partner.id, name: 'Standard', currencyCode: 'USD', baseCoverage: 'billable', baseHourlyRate: '150.00',
    } as typeof billingProfiles.$inferInsert).returning({ id: billingProfiles.id });
    await getTestDb().insert(orgBillingProfileAssignments).values({
      orgId, partnerId: env.partner.id, billingProfileId: profile!.id, assignedBy: env.user.id,
    });
    const [orgBefore] = await getTestDb().select({ name: organizations.name }).from(organizations).where(eq(organizations.id, orgId));
    const send = (method: string, path: string, body: unknown) => app.request(path, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });

    const orgForm = await send('PATCH', `/orgs/organizations/${orgId}`, {
      name: 'Renamed organization', billingContact: { name: 'Accounts Payable', email: 'elsewhere@example.test' },
    });
    expect(orgForm.status).toBe(403);
    const [orgAfter] = await getTestDb().select({ name: organizations.name, billingContact: organizations.billingContact })
      .from(organizations).where(eq(organizations.id, orgId));
    expect(orgAfter).toEqual({ name: orgBefore!.name, billingContact: billingBlob });

    // The billing settings clear the profile assignment before they reach the
    // contact; the refusal takes that write back with it.
    const settings = await send('PATCH', `/orgs/${orgId}/billing-settings`, {
      billingProfileId: null, billingContactEmail: 'elsewhere@example.test',
    });
    expect(settings.status).toBe(403);
    const assignments = await getTestDb().select({ id: orgBillingProfileAssignments.billingProfileId })
      .from(orgBillingProfileAssignments).where(eq(orgBillingProfileAssignments.orgId, orgId));
    expect(assignments).toEqual([{ id: profile!.id }]);
    expect(await contactEmail(billing!.id)).toBe('ap@example.test');

    // The organization form without the address change saves.
    expect((await send('PATCH', `/orgs/organizations/${orgId}`, { name: 'Renamed organization' })).status).toBe(200);
  });
});

describe('the receiving set is read again under the contact lock', () => {
  runDb('a recipient add committed while the address change waits on the contact gives 409 and keeps the address', async () => {
    const f = await fixture();
    const app = buildApp();
    const first = await seedReport(f);
    const second = await seedReport(f);
    const contactId = await seedContact(f.orgId, 'recipient@example.test');
    await addRecipientRow(first, f.orgId, contactId);

    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let written!: () => void;
    const addWritten = new Promise<void>((resolve) => { written = resolve; });
    // An add of the contact to a second report, written the way the add route
    // writes it (report row first, then the recipient row) and held open.
    const add = getTestDb().transaction(async (tx) => {
      await tx.select({ id: reports.id }).from(reports).where(eq(reports.id, second)).for('update');
      await tx.insert(reportScheduleRecipients).values({ reportId: second, orgId: f.orgId, contactId, mode: 'add' });
      written();
      await held;
    });
    await addWritten;

    const change = request(app, f.exporter.token, 'PATCH', `/orgs/contacts/${contactId}`, { email: 'elsewhere@example.test' });
    for (let i = 0; i < 100; i += 1) {
      const [waiting] = await getTestDb().execute(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'`) as unknown as Array<{ n: number }>;
      if ((waiting?.n ?? 0) > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    release();
    await add;

    const res = await change;
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code?: string }).code).toBe('contact_report_recipients_changed');
    expect(await contactEmail(contactId)).toBe('recipient@example.test');
    expect((await reportRow(first)).executionScopeUserId).toBe(f.creator.id);

    // Tried again, it goes through and takes on both reports.
    expect((await request(app, f.exporter.token, 'PATCH', `/orgs/contacts/${contactId}`, { email: 'elsewhere@example.test' })).status).toBe(200);
    expect((await reportRow(second)).executionScopeUserId).toBe(f.exporter.id);
  });
});

describe('an export holder whose access does not cover a receiving report', () => {
  runDb('is refused with its own reason, which does not send them to someone who may export', async () => {
    const f = await fixture();
    const app = buildApp();
    // An organization-wide report; the export holder below sees one site only.
    const reportId = await seedReport(f);
    const contactId = await seedContact(f.orgId, 'recipient@example.test');
    await addRecipientRow(reportId, f.orgId, contactId);
    await getTestDb().update(organizationUsers).set({ siteIds: [f.siteA] })
      .where(and(eq(organizationUsers.userId, f.exporter.id), eq(organizationUsers.orgId, f.orgId)));
    await clearPermissionCache(f.exporter.id);

    const res = await request(app, f.exporter.token, 'PATCH', `/orgs/contacts/${contactId}`, { email: 'elsewhere@example.test' });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: string; code?: string };
    expect(body.code).toBe('contact_receives_scheduled_reports');
    expect(body.error).toMatch(/access/i);
    expect(body.error).not.toMatch(/export/i);
    expect(body.error).not.toContain(reportId);
    expect(body.error).not.toContain(f.siteA);
    expect(await contactEmail(contactId)).toBe('recipient@example.test');

    // A caller without export still gets the export reason.
    const refused = await request(app, f.editor.token, 'PATCH', `/orgs/contacts/${contactId}`, { email: 'elsewhere@example.test' });
    expect(((await refused.json()) as { error: string }).error).toMatch(/export/i);
  });
});

describe('writers with a person behind them pass that person to the recipient rule', () => {
  runDb('the contact import: an export holder moves the address and takes the report on; a caller without export is refused', async () => {
    const f = await fixture();
    const app = buildApp();
    const reportId = await seedReport(f);
    const contactId = await seedContact(f.orgId, 'recipient@example.test');
    await addRecipientRow(reportId, f.orgId, contactId);
    const commit = (token: string) => request(app, token, 'POST', '/orgs/contacts/import', {
      mode: 'update',
      rows: [{
        organizationId: f.orgId, name: 'recipient', email: 'imported@example.test',
        expectedAnnotation: 'name-match', expectedContactId: contactId,
      }],
    });

    const refused = await commit(f.editor.token);
    expect(refused.status).toBe(200);
    const refusedSummary = await refused.json() as { updated: unknown[]; errors: Array<{ code: string }> };
    expect(refusedSummary.updated).toHaveLength(0);
    expect(refusedSummary.errors.map((e) => e.code)).toEqual(['contact-receives-scheduled-reports']);
    expect(await contactEmail(contactId)).toBe('recipient@example.test');

    const allowed = await commit(f.exporter.token);
    expect(allowed.status).toBe(200);
    const allowedSummary = await allowed.json() as { updated: unknown[]; errors: unknown[] };
    expect(allowedSummary.errors).toEqual([]);
    expect(allowedSummary.updated).toHaveLength(1);
    expect(await contactEmail(contactId)).toBe('imported@example.test');
    expect((await reportRow(reportId)).executionScopeUserId).toBe(f.exporter.id);
  });

  runDb('the directory binding: an export holder moves the address and takes the report on; a caller without export is refused', async () => {
    const f = await fixture();
    const reportId = await seedReport(f);
    const contactId = await seedContact(f.orgId, 'recipient@example.test');
    await addRecipientRow(reportId, f.orgId, contactId);
    const tenantId = randomUUID();
    await getTestDb().insert(m365Connections).values({
      orgId: f.orgId, userId: null, tenantId, consentAttemptId: randomUUID(), clientId: randomUUID(), clientSecret: null,
      profile: 'customer-graph-read', authMode: 'application-certificate', credentialDomain: 'customer-graph-read',
      vaultRef: 'akv://vault.example/test-certificate/version', credentialVersion: 'test-version', permissionManifestVersion: 1, status: 'active',
    });
    const directoryUser = randomUUID();
    directoryRead.mockResolvedValue({
      ok: true, kind: 'resource', resource: { id: directoryUser, mail: 'directory@example.test', userPrincipalName: 'directory@example.test' },
    });
    const bind = async (token: string) => {
      const caller = await captureAuth(token);
      return importDirectoryContact(caller.auth, {
        orgId: f.orgId, contactId, directoryObjectId: directoryUser, expectedTenantId: tenantId,
      }, 'directory_sync', caller.permissions);
    };

    await expect(bind(f.editor.token)).rejects.toMatchObject({ status: 403, code: 'contact_receives_scheduled_reports' });
    expect(await contactEmail(contactId)).toBe('recipient@example.test');

    await bind(f.exporter.token);
    expect(await contactEmail(contactId)).toBe('directory@example.test');
    expect((await reportRow(reportId)).executionScopeUserId).toBe(f.exporter.id);
  });
});

describe('generate_report carries the stored typed list over at write time', () => {
  runDb('a recipient removed between the tool read and its write does not come back', async () => {
    const f = await fixture();
    const reportId = await seedReport(f, { emailRecipients: ['keep@example.test', 'gone@example.test'] });
    const caller = await captureAuth(f.exporter.token);
    const tools = new Map<string, AiTool>();
    registerFleetTools(tools);
    const inOrg = <T>(fn: () => Promise<T>) => withDbAccessContext(
      { scope: 'organization', orgId: f.orgId, accessibleOrgIds: [f.orgId], currentPartnerId: f.partnerId }, fn);

    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let removed!: (pid: number) => void;
    const removalWritten = new Promise<number>((resolve) => { removed = resolve; });

    // The removal is written first and held open; the tool reads the old list
    // (a plain read does not wait), then its write waits on the row lock.
    const removal = getTestDb().transaction(async (tx) => {
      await tx.update(reports)
        .set({ config: { emailRecipients: ['keep@example.test'] } })
        .where(eq(reports.id, reportId));
      const [backend] = await tx.execute(sql`SELECT pg_backend_pid() AS pid`) as unknown as Array<{ pid: number }>;
      removed(Number(backend!.pid));
      await held;
    });
    const removalPid = await removalWritten;

    const toolRun = inOrg(() => tools.get('generate_report')!.handler({
      action: 'update', reportId, name: 'Renamed by the tool', config: { includeOffline: true },
    }, caller.auth)) as Promise<string>;

    // Wait until some backend (the tool's) is blocked by the held removal,
    // whatever statement it blocks in. The removal commits only after that.
    let waited = false;
    try {
      for (let i = 0; i < 100 && !waited; i += 1) {
        const [waiting] = await getTestDb().execute(sql`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE pg_blocking_pids(pid) @> ARRAY[${removalPid}]::int[]`) as unknown as Array<{ n: number }>;
        waited = (waiting?.n ?? 0) > 0;
        if (!waited) await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      release();
      await Promise.allSettled([removal, toolRun]);
    }
    expect(waited, 'the tool never waited on the held removal').toBe(true);
    await removal;

    const output = JSON.parse(await toolRun) as { success?: boolean };
    expect(output.success).toBe(true);
    const row = await reportRow(reportId);
    expect(row.name).toBe('Renamed by the tool');
    expect((row.config as Record<string, unknown>).includeOffline).toBe(true);
    expect((row.config as Record<string, unknown>).emailRecipients).toEqual(['keep@example.test']);
  });
});
