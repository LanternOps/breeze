import './setup';

import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { getTestDb } from './setup';
import { setupTestEnvironment } from './db-utils';
import { clearStatementFaults, failWritesOn } from './caughtQueryFaults';
import {
  aiAgents,
  businessCalendarHolidays,
  businessCalendars,
  contacts,
  contractLines,
  contracts,
  pax8ContractLineLinks,
  pax8Integrations,
  pax8SubscriptionSnapshots,
  serviceCatalogItems,
  tenantVariables,
  ticketChecklistTemplateItems,
  ticketChecklistTemplates,
  ticketStatuses,
  workTypes,
} from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { aiAgentsRoutes } from '../../routes/aiAgents';
import { billingProfilesRoutes } from '../../routes/billingProfiles';
import { businessCalendarRoutes } from '../../routes/businessCalendars';
import { orgRoutes } from '../../routes/orgs';
import { pax8Routes } from '../../routes/pax8';
import { tenantVariableRoutes } from '../../routes/tenantVariables';
import { ticketChecklistTemplateRoutes } from '../../routes/ticketChecklistTemplates';
import { ticketConfigRoutes } from '../../routes/ticketConfig';
import { serviceCatalogRoutes } from '../../routes/tickets/serviceCatalog';

const runDb = it.runIf(!!process.env.DATABASE_URL);

/**
 * A name (or a date, or a link) that is taken answers its own 4xx, through the
 * real router on real PostgreSQL. A request is one transaction, and a statement
 * that failed bare inside it turns the mapped answer into a 500 when it ends,
 * which the Drizzle-mocked unit suites cannot see. Each case also checks that
 * the refused request wrote nothing: it is answered, so its transaction commits.
 *
 * Where the service checks first, only a concurrent request reaches the
 * constraint. Those cases raise it from a trigger.
 */
function buildApp(): Hono {
  const app = new Hono();
  app.route('/', tenantVariableRoutes);
  app.route('/billing-profiles', billingProfilesRoutes);
  app.route('/business-calendars', businessCalendarRoutes);
  app.route('/ticket-checklist-templates', ticketChecklistTemplateRoutes);
  app.route('/ticket-config', ticketConfigRoutes);
  app.route('/tickets', serviceCatalogRoutes);
  app.route('/pax8', pax8Routes);
  app.route('/orgs', orgRoutes);
  app.route('/ai/agents', aiAgentsRoutes);
  return app;
}

async function fixture() {
  const env = await setupTestEnvironment({ scope: 'partner' });
  const token = await createAccessToken({
    sub: env.user.id,
    email: env.user.email,
    roleId: env.role.id,
    orgId: null,
    partnerId: env.partner.id,
    scope: 'partner',
    mfa: true,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  });
  const app = buildApp();
  const send = (method: string, path: string, body?: unknown) => app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  /** Sends a request that must succeed and returns its body. */
  const ok = async (method: string, path: string, body?: unknown) => {
    const res = await send(method, path, body);
    const text = await res.text();
    expect(res.status, `${method} ${path}: ${text}`).toBeLessThan(300);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return JSON.parse(text) as any;
  };
  return { env, send, ok };
}

async function expectRefused(res: Response, status: number, body: Record<string, unknown>) {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  expect(JSON.parse(text)).toMatchObject(body);
}

const WEEKDAYS = [{ weekday: 1, startMinute: 480, endMinute: 1020 }];

afterEach(clearStatementFaults);

describe('a taken name answers its own refusal inside the request transaction (real PostgreSQL)', () => {
  runDb('POST /tenant-variables: a second variable with the key answers 409', async () => {
    const { env, send, ok } = await fixture();
    const body = { ownerScope: 'organization', orgId: env.organization.id, key: 'backup_path', value: 'a', isSecret: false };
    await ok('POST', '/tenant-variables', body);

    await expectRefused(await send('POST', '/tenant-variables', { ...body, value: 'b' }), 409, {
      error: expect.stringMatching(/already exists/),
    });
    const rows = await getTestDb().select().from(tenantVariables).where(eq(tenantVariables.orgId, env.organization.id));
    expect(rows).toHaveLength(1);
  });

  runDb('POST and PATCH /billing-profiles/work-types: a taken name answers 409 WORK_TYPE_NAME_TAKEN', async () => {
    const { env, send, ok } = await fixture();
    await ok('POST', '/billing-profiles/work-types', { name: 'Remote' });
    const { workType } = await ok('POST', '/billing-profiles/work-types', { name: 'On site' });

    await expectRefused(await send('POST', '/billing-profiles/work-types', { name: 'Remote' }), 409, { code: 'WORK_TYPE_NAME_TAKEN' });
    await expectRefused(await send('PATCH', `/billing-profiles/work-types/${workType.id}`, { name: 'Remote' }), 409, { code: 'WORK_TYPE_NAME_TAKEN' });

    const rows = await getTestDb().select({ name: workTypes.name }).from(workTypes).where(eq(workTypes.partnerId, env.partner.id));
    expect(rows.filter((r) => r.name === 'Remote')).toHaveLength(1);
    expect(rows.filter((r) => r.name === 'On site')).toHaveLength(1);
  });

  runDb('POST /business-calendars/:id/holidays: a second holiday on the date answers 409 HOLIDAY_EXISTS', async () => {
    const { ok, send } = await fixture();
    const { data: calendar } = await ok('POST', '/business-calendars', {
      ownerScope: 'partner', name: 'Office', timezone: 'Europe/Berlin', intervals: WEEKDAYS,
    });
    await ok('POST', `/business-calendars/${calendar.id}/holidays`, { date: '2030-01-01', name: 'New Year' });

    await expectRefused(await send('POST', `/business-calendars/${calendar.id}/holidays`, { date: '2030-01-01', name: 'Again' }), 409, { code: 'HOLIDAY_EXISTS' });
    const rows = await getTestDb().select().from(businessCalendarHolidays).where(eq(businessCalendarHolidays.calendarId, calendar.id));
    expect(rows.map((r) => r.name)).toEqual(['New Year']);
  });

  runDb('POST and PATCH /business-calendars: a taken name answers 409 NAME_TAKEN', async () => {
    const { env, ok, send } = await fixture();
    const body = { ownerScope: 'partner', name: 'Office', timezone: 'Europe/Berlin', intervals: WEEKDAYS };
    await ok('POST', '/business-calendars', body);
    const { data: other } = await ok('POST', '/business-calendars', { ...body, name: 'Warehouse' });

    await expectRefused(await send('POST', '/business-calendars', body), 409, { code: 'NAME_TAKEN' });
    await expectRefused(await send('PATCH', `/business-calendars/${other.id}`, { name: 'Office' }), 409, { code: 'NAME_TAKEN' });
    const rows = await getTestDb().select({ name: businessCalendars.name }).from(businessCalendars).where(eq(businessCalendars.partnerId, env.partner.id));
    expect(rows.map((r) => r.name).sort()).toEqual(['Office', 'Warehouse']);
  });

  runDb('POST /business-calendars/:id/default: losing the race for the default leaves the old default in place', async () => {
    const { ok, send } = await fixture();
    const body = { ownerScope: 'partner', name: 'Office', timezone: 'Europe/Berlin', intervals: WEEKDAYS };
    const { data: current } = await ok('POST', '/business-calendars', body);
    const { data: next } = await ok('POST', '/business-calendars', { ...body, name: 'Warehouse' });
    await ok('POST', `/business-calendars/${current.id}/default`);
    await failWritesOn('business_calendars', {
      ops: 'UPDATE', when: 'NEW.is_partner_default AND NOT OLD.is_partner_default',
      violates: { errcode: '23505', constraint: 'business_calendars_partner_default_uq' },
    });

    await expectRefused(await send('POST', `/business-calendars/${next.id}/default`), 409, { code: 'DEFAULT_CHANGED' });
    const [row] = await getTestDb().select().from(businessCalendars).where(eq(businessCalendars.id, current.id));
    expect(row!.isPartnerDefault).toBe(true);
  });

  runDb('POST and PATCH /business-calendars: refused hours leave no calendar and no new name behind', async () => {
    const { env, ok, send } = await fixture();
    const body = { ownerScope: 'partner', name: 'Office', timezone: 'Europe/Berlin', intervals: WEEKDAYS };
    const { data: calendar } = await ok('POST', '/business-calendars', body);
    await failWritesOn('business_calendar_revisions', {
      ops: 'INSERT', violates: { errcode: '23514', constraint: 'business_calendar_revisions_timezone_chk' },
    });

    await expectRefused(await send('POST', '/business-calendars', { ...body, name: 'Warehouse' }), 400, { code: 'BAD_TIMEZONE' });
    await expectRefused(await send('PATCH', `/business-calendars/${calendar.id}`, {
      name: 'Renamed', timezone: 'Europe/Paris', intervals: WEEKDAYS,
    }), 400, { code: 'BAD_TIMEZONE' });
    const rows = await getTestDb().select({ name: businessCalendars.name }).from(businessCalendars).where(eq(businessCalendars.partnerId, env.partner.id));
    expect(rows.map((r) => r.name)).toEqual(['Office']);
  });

  runDb('/ticket-checklist-templates: a taken template name or step label answers 409', async () => {
    const { env, ok, send } = await fixture();
    const base = { ownerScope: 'organization', orgId: env.organization.id };
    await ok('POST', '/ticket-checklist-templates', { ...base, name: 'Onboarding', items: [] });
    const { data: other } = await ok('POST', '/ticket-checklist-templates', { ...base, name: 'Offboarding', items: [] });
    const { data: first } = await ok('POST', `/ticket-checklist-templates/${other.id}/items`, { label: 'Lock account', sortOrder: 0 });
    const { data: second } = await ok('POST', `/ticket-checklist-templates/${other.id}/items`, { label: 'Return laptop', sortOrder: 1 });

    await expectRefused(await send('PATCH', `/ticket-checklist-templates/${other.id}`, { name: 'Onboarding' }), 409, { code: 'DUPLICATE_CHECKLIST_TEMPLATE_NAME' });
    await expectRefused(await send('POST', `/ticket-checklist-templates/${other.id}/items`, { label: 'Lock account', sortOrder: 2 }), 409, { code: 'DUPLICATE_CHECKLIST_TEMPLATE_ITEM_LABEL' });
    await expectRefused(await send('PATCH', `/ticket-checklist-templates/items/${second.id}`, { label: 'Lock account' }), 409, { code: 'DUPLICATE_CHECKLIST_TEMPLATE_ITEM_LABEL' });

    const [template] = await getTestDb().select().from(ticketChecklistTemplates).where(eq(ticketChecklistTemplates.id, other.id));
    expect(template!.name).toBe('Offboarding');
    const items = await getTestDb().select().from(ticketChecklistTemplateItems).where(eq(ticketChecklistTemplateItems.templateId, other.id));
    expect(items.map((i) => [i.id, i.label]).sort()).toEqual([[first.id, 'Lock account'], [second.id, 'Return laptop']].sort());
  });

  runDb('PATCH /ticket-config/statuses/:id: a name taken by a concurrent request answers 409 STATUS_NAME_TAKEN', async () => {
    const { env, ok, send } = await fixture();
    const { data: status } = await ok('POST', '/ticket-config/statuses', { name: 'Waiting for parts', coreStatus: 'on_hold' });
    await failWritesOn('ticket_statuses', {
      ops: 'UPDATE', violates: { errcode: '23505', constraint: 'ticket_statuses_partner_name_uq' },
    });

    await expectRefused(await send('PATCH', `/ticket-config/statuses/${status.id}`, { name: 'Ordered' }), 409, { code: 'STATUS_NAME_TAKEN' });
    const rows = await getTestDb().select().from(ticketStatuses).where(and(eq(ticketStatuses.partnerId, env.partner.id), eq(ticketStatuses.name, 'Ordered')));
    expect(rows).toHaveLength(0);
  });

  runDb('/tickets/service-catalog/items: a constraint the service cannot see in advance answers 400', async () => {
    const { env, ok, send } = await fixture();
    const { data: item } = await ok('POST', '/tickets/service-catalog/items', { name: 'Backup' });
    await failWritesOn('service_catalog_items', { violates: { errcode: '23514', constraint: 'service_catalog_items_grouping_chk' } });

    await expectRefused(await send('POST', '/tickets/service-catalog/items', { name: 'Patching' }), 400, { code: 'VALIDATION_FAILED' });
    await expectRefused(await send('PATCH', `/tickets/service-catalog/items/${item.id}`, { name: 'Restore' }), 400, { code: 'VALIDATION_FAILED' });
    const rows = await getTestDb().select().from(serviceCatalogItems).where(eq(serviceCatalogItems.partnerId, env.partner.id));
    expect(rows.map((r) => r.name)).toEqual(['Backup']);
  });

  runDb('POST /pax8/subscriptions/link: a contract line linked by a concurrent request answers 400 with the reason', async () => {
    const { env, send } = await fixture();
    const db = getTestDb();
    const [integration] = await db.insert(pax8Integrations).values({
      partnerId: env.partner.id, name: 'Pax8', clientIdEncrypted: 'x', clientSecretEncrypted: 'y', tokenUrl: 'https://api.pax8.com/v1/token',
    }).returning();
    const [snapshot] = await db.insert(pax8SubscriptionSnapshots).values({
      integrationId: integration!.id, partnerId: env.partner.id, pax8CompanyId: 'co', pax8SubscriptionId: 'sub', orgId: env.organization.id, quantity: '1.00',
    }).returning();
    const [contract] = await db.insert(contracts).values({
      partnerId: env.partner.id, orgId: env.organization.id, name: 'C', intervalMonths: 1, startDate: '2026-01-01', currencyCode: 'USD',
    }).returning();
    const [line] = await db.insert(contractLines).values({
      contractId: contract!.id, orgId: env.organization.id, lineType: 'manual', description: 'L', unitPrice: '0.00', manualQuantity: '1.00',
    }).returning();
    await failWritesOn('pax8_contract_line_links', { violates: { errcode: '23505', constraint: 'pax8_contract_line_links_contract_line_uq' } });

    await expectRefused(await send('POST', '/pax8/subscriptions/link', {
      integrationId: integration!.id, subscriptionSnapshotId: snapshot!.id, contractLineId: line!.id, syncEnabled: true,
    }), 400, { error: expect.stringMatching(/already linked to another Pax8 subscription/) });
    expect(await db.select().from(pax8ContractLineLinks)).toHaveLength(0);
  });

  runDb('PATCH /orgs/contacts/:id: a refused patch keeps the primary contact', async () => {
    const { env, send } = await fixture();
    const db = getTestDb();
    const [primary] = await db.insert(contacts).values({
      orgId: env.organization.id, name: 'Primary', email: 'primary@example.com', isPrimary: true, createdVia: 'staff',
    }).returning();
    const [other] = await db.insert(contacts).values({
      orgId: env.organization.id, name: 'Other', email: 'other@example.com', createdVia: 'staff',
    }).returning();
    await failWritesOn('contacts', {
      ops: 'UPDATE', when: `NEW.id = '${other!.id}'`, violates: { errcode: '23514', constraint: 'contacts_identifiable_chk' },
    });

    await expectRefused(await send('PATCH', `/orgs/contacts/${other!.id}`, { isPrimary: true }), 400, { error: expect.any(String) });
    const [kept] = await db.select().from(contacts).where(eq(contacts.id, primary!.id));
    expect(kept!.isPrimary).toBe(true);
  });

  runDb('POST /ai/agents and /ai/agents/:id/enable: an agent of the kind created by a concurrent request answers 409', async () => {
    const { env, ok, send } = await fixture();
    const body = { ownerScope: 'partner', kind: 'triage', name: 'Triage', mode: 'shadow' };
    const { data: agent } = await ok('POST', '/ai/agents', body);
    await ok('DELETE', `/ai/agents/${agent.id}`);
    await failWritesOn('ai_agents', { violates: { errcode: '23505', constraint: 'ai_agents_partner_kind_uq' } });

    await expectRefused(await send('POST', '/ai/agents', body), 409, { code: 'agent_kind_exists' });
    await expectRefused(await send('POST', `/ai/agents/${agent.id}/enable`), 409, { code: 'agent_kind_exists' });
    const rows = await getTestDb().select().from(aiAgents).where(and(eq(aiAgents.partnerId, env.partner.id), eq(aiAgents.kind, 'triage')));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.disabledAt).not.toBeNull();
  });
});
