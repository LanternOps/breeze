/**
 * The size limits of the software report (#14914), on real Postgres: a stored
 * run and its email around 4,000 rows (the PDF limit), the download without a
 * format, a limited read with the database's own total, the site filter, and
 * the ceiling of 300,000 rows for a report and for its schedule.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { reportRuns, reports } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { reportRoutes } from '../../routes/reports';
import { generateReport } from '../../services/reportGenerationService';
import { organizationScope } from '../../services/reportScope';
import { siteScopeFingerprint } from '../../services/siteScope';
import { assignUserToOrganization, createOrganization, createPartner, createRole, createSite, createUser, grantRolePermissions } from './db-utils';
import { insertDevices } from './deviceListQuery.fixtures';
import { getTestDb } from './setup';

type Mail = { to: string[]; subject: string; html: string; text?: string; attachments?: Array<{ filename: string }> };
const sent = vi.hoisted(() => [] as unknown[]);
vi.mock('../../services/email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/email')>()),
  getEmailService: () => ({ sendEmail: async (mail: unknown) => { sent.push(mail); } }),
}));
const mails = () => sent as Mail[];

import { processRunScheduledReport } from '../../jobs/reportScheduleWorker';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const app = new Hono().route('/reports', reportRoutes);
const TOO_LARGE_FOR_PDF = 'This report is too large for a PDF: open it in Breeze or download it as CSV.';
const TOO_MANY_ROWS = 'too many rows: narrow it with a device group';

async function tenant() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site1 = await createSite({ orgId: org.id });
  const site2 = await createSite({ orgId: org.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `sl-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId: org.id });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToOrganization(user.id, org.id, role.id);
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: org.id, partnerId: partner.id, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  const request = (method: string, path: string, body?: unknown) => app.request(`/reports${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { orgId: org.id, site1: site1.id, site2: site2.id, userId: user.id, request };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

/** `last - first + 1` titles on every device of the organization, without the row triggers (not under test). */
async function titles(orgId: string, first: number, last: number) {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`
      INSERT INTO software_inventory (device_id, org_id, name, version, vendor, install_date, last_seen)
      SELECT d.id, d.org_id, 'Typical application title ' || lpad(t::text, 4, '0'), '12.' || t, 'Typical Vendor', '2026-01-01', now()
      FROM devices d CROSS JOIN generate_series(${first}::int, ${last}::int) t WHERE d.org_id = ${orgId}::uuid`);
  });
}

async function definition(t: Tenant, format: 'pdf' | 'csv') {
  const res = await t.request('POST', '', {
    name: 'Software', type: 'software_inventory', schedule: 'daily', format,
    config: { schedule: { time: '00:00' }, emailRecipients: ['ops@example.com'] },
  });
  expect(res.status).toBe(201);
  return (await res.json() as { id: string }).id;
}
const scheduled = (reportId: string) => withSystemDbAccessContext(() =>
  processRunScheduledReport({ type: 'run-scheduled-report', reportId, occurrenceKey: 1 }));
const runsOf = (reportId: string) => getTestDb().select().from(reportRuns).where(eq(reportRuns.reportId, reportId));

/** The generator as the request path calls it, with a row limit for a preview. */
function limited(t: Tenant, rowLimit: number, filters: Record<string, unknown> = {}) {
  const scope = { version: 1 as const, kind: 'unrestricted' as const, orgId: t.orgId };
  return withDbAccessContext({ scope: 'organization', orgId: t.orgId, accessibleOrgIds: [t.orgId], userId: t.userId }, () =>
    generateReport('software_inventory', organizationScope(t.orgId), { filters }, {
      principalKind: 'user', scope, principalUserId: t.userId, capturedAt: new Date(), fingerprint: siteScopeFingerprint(scope),
    }, { origin: 'on_demand', rowLimit }));
}

beforeEach(() => { sent.length = 0; });

describe('software report limits (#14914)', () => {
  runDb('stores a run above 4,000 rows, mails the link, and downloads it as CSV when no format is asked', async () => {
    const t = await tenant();
    await insertDevices([{ orgId: t.orgId, siteId: t.site1, hostname: 'pc-1' }]);
    await titles(t.orgId, 1, 3);
    const reportId = await definition(t, 'pdf');

    await scheduled(reportId);
    expect(mails()[0]!.attachments).toEqual([expect.objectContaining({ filename: expect.stringMatching(/\.pdf$/) })]);
    expect(mails()[0]!.text).not.toContain(TOO_LARGE_FOR_PDF);

    await titles(t.orgId, 4, 4001);
    await scheduled(reportId);
    expect(mails()[1]!.attachments).toEqual([]);
    expect(mails()[1]!.text).toContain(TOO_LARGE_FOR_PDF);

    const large = (await runsOf(reportId)).find((run) => run.rowCount === 4001)!;
    expect(large).toMatchObject({ status: 'completed', errorMessage: null, deliveryStatus: 'sent' });
    expect((large.result as { rows: unknown[] }).rows).toHaveLength(4001);

    const res = await t.request('GET', `/runs/${large.id}/download`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    expect(res.headers.get('x-breeze-report-note')).toBe('pdf_too_large');
    expect((await res.text()).trim().split('\n')).toHaveLength(4002);
  }, 60_000);

  runDb('a limited read returns the first rows and the total of the whole report', async () => {
    const t = await tenant();
    await insertDevices([{ orgId: t.orgId, siteId: t.site1, hostname: 'pc-1' }, { orgId: t.orgId, siteId: t.site2, hostname: 'pc-2' }]);
    await titles(t.orgId, 1, 6);

    const first = await limited(t, 5);
    expect(first.rowCount).toBe(12);
    expect(first.rows).toEqual((await limited(t, 100)).rows!.slice(0, 5));
    expect((await limited(t, 12)).rowCount).toBe(12);
    expect(await limited(t, 100)).toMatchObject({ rowCount: 12, rows: { length: 12 } });
  });

  runDb('covers only the sites in filters.siteIds', async () => {
    const t = await tenant();
    await insertDevices([{ orgId: t.orgId, siteId: t.site1, hostname: 'pc-1' }, { orgId: t.orgId, siteId: t.site2, hostname: 'pc-2' }]);
    await titles(t.orgId, 1, 1);
    const hosts = async (filters: Record<string, unknown>) => {
      const res = await t.request('POST', '/generate', { type: 'software_inventory', config: { filters } });
      expect(res.status).toBe(200);
      return (await res.json() as { data: { rows: Array<{ deviceHostname: string }> } }).data.rows.map((row) => row.deviceHostname);
    };
    expect(await hosts({ siteIds: [t.site2] })).toEqual(['pc-2']);
    expect(await hosts({ siteIds: [] })).toEqual(['pc-1', 'pc-2']);
  });

  runDb('makes a report of 300,000 rows and refuses 300,001, and the schedule goes on', async () => {
    const t = await tenant();
    await getTestDb().execute(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
      SELECT ${t.orgId}::uuid, ${t.site1}::uuid, ${randomUUID()} || '-' || n, 'WORKSTATION-' || lpad(n::text, 5, '0'), 'windows', '11', 'amd64', '1.0.0'
      FROM generate_series(1, 1000) n`);
    for (let first = 1; first <= 300; first += 20) await titles(t.orgId, first, first + 19);
    await getTestDb().execute(sql`ANALYZE software_inventory`);
    const reportId = await definition(t, 'csv');

    const atLimit = await t.request('POST', '/generate', { type: 'software_inventory', config: {} });
    expect(atLimit.status).toBe(200);
    expect((await atLimit.json() as { data: { rowCount: number } }).data.rowCount).toBe(300_000);

    await insertDevices([{ orgId: t.orgId, siteId: t.site2, hostname: 'one-more' }]);
    await getTestDb().execute(sql`
      INSERT INTO software_inventory (device_id, org_id, name) SELECT id, org_id, 'One more' FROM devices WHERE org_id = ${t.orgId}::uuid AND hostname = 'one-more'`);

    const adHoc = await t.request('POST', '/generate', { type: 'software_inventory', config: {} });
    expect(adHoc.status).toBe(409);
    expect(await adHoc.json()).toEqual({ error: expect.stringContaining(TOO_MANY_ROWS), code: 'report_too_many_rows' });

    // The refused run is stored with its reason and mailed; the schedule stays.
    await scheduled(reportId);
    const [run] = await runsOf(reportId);
    expect(run).toMatchObject({ status: 'failed', result: null, errorMessage: expect.stringContaining(TOO_MANY_ROWS) });
    expect(mails()).toHaveLength(1);
    expect(mails()[0]!.html).toContain(TOO_MANY_ROWS);
    const list = await (await t.request('GET', `/runs?reportId=${reportId}`)).json() as { data: Array<{ errorMessage: string }> };
    expect(list.data[0]!.errorMessage).toContain(TOO_MANY_ROWS);
    const [stored] = await getTestDb().select().from(reports).where(eq(reports.id, reportId));
    expect(stored).toMatchObject({ schedule: 'daily', archivedAt: null });

    // Generate now answers the same reason; a narrower report still runs, and a preview still counts.
    const now = await t.request('POST', `/${reportId}/generate`);
    expect(now.status).toBe(409);
    expect(await now.json()).toMatchObject({ error: expect.stringContaining(TOO_MANY_ROWS), code: 'report_too_many_rows' });
    expect((await runsOf(reportId)).map((r) => r.status)).toEqual(['failed', 'failed']);
    const preview = await limited(t, 5);
    expect(preview).toMatchObject({ rowCount: 300_001, rows: { length: 5 } });
    expect((await limited(t, 5, { siteIds: [t.site2] })).rowCount).toBe(1);
  }, 180_000);
});
