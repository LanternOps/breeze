import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const REPORT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONTACT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const RECIPIENTS_NEED_EXPORT_AND_MFA_BODY = {
  error:
    'Setting or changing email recipients on a report requires the export permission and an MFA-verified session',
};

const state = vi.hoisted(() => ({
  results: [] as unknown[][],
  inserted: [] as Array<{ table: unknown; value: unknown }>,
  deleted: [] as unknown[],
  updated: [] as Array<{ value: unknown; condition?: unknown }>,
  whereConditions: [] as unknown[],
  getReport: vi.fn(),
  createContact: vi.fn(),
  contactCreateAuditEvent: vi.fn(),
  writeContactAudit: vi.fn(),
  permissionCalls: [] as Array<{ resource: string; action: string }>,
  scopeCalls: [] as string[][],
  mfaCalls: 0,
  denyPermission: false,
  lockedReportConfig: {} as Record<string, unknown>,
  lockedReportSeriesId: null as string | null,
  lockCalls: [] as string[],
  permissionSet: { permissions: [{ resource: '*', action: '*' }] } as unknown,
  gateMfa: true,
  conflictUpdates: [] as unknown[],
  deleteRows: null as unknown[] | null,
  authScope: 'organization' as string,
  ruleContactIds: vi.fn(),
  insertReturning: null as unknown[] | null,
  restamp: vi.fn(),
  lock: vi.fn(),
  covers: vi.fn(),
}));

function selectChain(result: unknown[]) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'innerJoin', 'orderBy']) {
    chain[method] = vi.fn(() => chain);
  }
  chain.where = vi.fn((condition) => {
    state.whereConditions.push(condition);
    return chain;
  });
  chain.limit = vi.fn(() => chain);
  chain.for = vi.fn((lock: string) => {
    state.lockCalls.push(lock);
    return Promise.resolve(result);
  });
  chain.then = (resolve: (value: unknown) => unknown) =>
    Promise.resolve(result).then(resolve);
  return chain;
}

function database() {
  return {
    select: vi.fn((projection?: Record<string, unknown>) => {
      if (projection?.config === 'reports.config') {
        return selectChain([{ config: state.lockedReportConfig, seriesId: state.lockedReportSeriesId }]);
      }
      return selectChain(state.results.shift() ?? []);
    }),
    insert: vi.fn((table) => ({
      values: vi.fn((value) => {
        state.inserted.push({ table, value });
        return {
          onConflictDoUpdate: vi.fn((config: unknown) => {
            state.conflictUpdates.push(config);
            return { returning: vi.fn(() => Promise.resolve([{ id: 'recipient-1' }])) };
          }),
          onConflictDoNothing: vi.fn(() => ({
            returning: vi.fn(() => Promise.resolve(state.insertReturning ?? [{ id: 'recipient-1' }])),
            then: (resolve: (value: unknown) => unknown) =>
              Promise.resolve(undefined).then(resolve),
          })),
          returning: vi.fn(() => Promise.resolve([{
            id: CONTACT_ID,
            name: 'Alex',
            email: 'alex@example.test',
          }])),
        };
      }),
    })),
    delete: vi.fn(() => ({
      where: vi.fn((condition) => {
        state.deleted.push(condition);
        return { returning: vi.fn(() => Promise.resolve(state.deleteRows ?? [{ id: 'recipient-1' }])) };
      }),
    })),
    update: vi.fn(() => ({
      set: vi.fn((value) => {
        const entry = { value } as { value: unknown; condition?: unknown };
        state.updated.push(entry);
        return {
          where: vi.fn((condition) => {
            entry.condition = condition;
            return Promise.resolve();
          }),
        };
      }),
    })),
  };
}

const rootDb = vi.hoisted(() => ({ current: undefined as any }));

vi.mock('../../db', () => ({
  db: new Proxy({}, {
    get: (_target, property) => rootDb.current[property],
  }),
}));

vi.mock('../../db/schema', () => ({
  contacts: {
    id: 'contacts.id',
    orgId: 'contacts.orgId',
    name: 'contacts.name',
    email: 'contacts.email',
  },
  reportScheduleRecipients: {
    id: 'recipients.id',
    reportId: 'recipients.reportId',
    orgId: 'recipients.orgId',
    contactId: 'recipients.contactId',
    mode: 'recipients.mode',
  },
  reports: {
    id: 'reports.id',
    orgId: 'reports.orgId',
    config: 'reports.config',
    seriesId: 'reports.seriesId',
  },
  reportSeries: {
    id: 'reportSeries.id',
    recipientRule: 'reportSeries.recipientRule',
  },
}));

vi.mock('drizzle-orm', () => ({
  and: (...conditions: unknown[]) => ({ type: 'and', conditions }),
  asc: (column: unknown) => ({ type: 'asc', column }),
  eq: (column: unknown, value: unknown) => ({ type: 'eq', column, value }),
  isNull: (column: unknown) => ({ type: 'isNull', column }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
    type: 'sql',
    strings: [...strings],
    values,
  }),
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: async (c: any, next: () => Promise<void>) => {
    if (!c.get('auth')) {
      c.set('auth', {
        scope: state.authScope,
        orgId: ORG_ID,
        user: { id: 'user-1' },
      });
    }
    await next();
  },
  requirePermission: (resource: string, action: string) =>
    async (c: any, next: () => Promise<void>) => {
      state.permissionCalls.push({ resource, action });
      if (state.denyPermission) return c.json({ error: 'Forbidden' }, 403);
      c.set('permissions', state.permissionSet);
      await next();
    },
  requireScope: (...scopes: string[]) =>
    async (_c: unknown, next: () => Promise<void>) => {
      state.scopeCalls.push(scopes);
      await next();
    },
  hasSatisfiedMfa: () => state.gateMfa,
  requireMfa: () => async (c: any, next: () => Promise<void>) => {
    state.mfaCalls += 1;
    if (c.req.header('x-test-mfa') !== 'satisfied') {
      return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    }
    await next();
  },
}));

vi.mock('../../services/permissions', () => ({
  PERMISSIONS: {
    REPORTS_READ: { resource: 'reports', action: 'read' },
    REPORTS_WRITE: { resource: 'reports', action: 'write' },
    REPORTS_EXPORT: { resource: 'reports', action: 'export' },
  },
  hasPermission: (perms: any, resource: string, action: string) => (perms?.permissions ?? []).some((p: any) => (p.resource === resource || p.resource === '*') && (p.action === action || p.action === '*')),
}));

vi.mock('../../services/reportSeries/recipients', () => ({
  resolveSeriesRuleContactIds: state.ruleContactIds,
}));

vi.mock('./helpers', () => ({
  getReportWithOrgCheck: state.getReport,
}));

vi.mock('./recipientRestamp', () => ({
  callerCoversReportScope: (...args: unknown[]) => state.covers(...args),
  lockReportForRecipientChange: (...args: unknown[]) => state.lock(...args),
  restampAfterRecipientChange: state.restamp,
  restampForRecipientChange: state.restamp,
}));

vi.mock('../../services/contacts/audit', () => ({
  contactCreateAuditEvent: state.contactCreateAuditEvent,
  writeContactAudit: state.writeContactAudit,
}));

vi.mock('../../services/contacts/crud', () => ({
  createContact: state.createContact,
}));

import { recipientsRoutes } from './recipients';

function app() {
  const hono = new Hono();
  hono.route('/', recipientsRoutes);
  return hono;
}

function hasEquality(condition: unknown, column: string, value: unknown): boolean {
  if (!condition || typeof condition !== 'object') return false;
  const node = condition as { type?: string; column?: unknown; value?: unknown; conditions?: unknown[] };
  if (node.type === 'eq' && node.column === column && node.value === value) return true;
  return node.conditions?.some((child) => hasEquality(child, column, value)) ?? false;
}

describe('report recipient routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.results.length = 0;
    state.inserted.length = 0;
    state.deleted.length = 0;
    state.updated.length = 0;
    state.whereConditions.length = 0;
    state.permissionCalls.length = 0;
    state.scopeCalls.length = 0;
    state.mfaCalls = 0;
    state.denyPermission = false;
    state.lockedReportConfig = {
      emailRecipients: ['alex@example.test', 'keep@example.test'],
    };
    state.lockCalls.length = 0;
    state.lockedReportSeriesId = null;
    state.permissionSet = { permissions: [{ resource: '*', action: '*' }] };
    state.gateMfa = true;
    state.conflictUpdates.length = 0;
    state.deleteRows = null;
    state.authScope = 'organization';
    state.ruleContactIds.mockReset();
    state.insertReturning = null;
    state.restamp.mockReset();
    state.restamp.mockResolvedValue(true);
    state.covers.mockReset();
    state.covers.mockResolvedValue(true);
    // By default the locked row agrees with the unlocked load.
    state.lock.mockReset();
    state.lock.mockImplementation(async () => {
      const loaded = await state.getReport.mock.results.at(-1)?.value;
      return { seriesId: loaded?.seriesId ?? null };
    });
    const tx = database();
    rootDb.current = {
      ...database(),
      transaction: vi.fn(async (callback: (tx: ReturnType<typeof database>) => unknown) => callback(tx)),
    };
    state.getReport.mockResolvedValue({
      id: REPORT_ID,
      orgId: ORG_ID,
      config: { emailRecipients: ['alex@example.test', 'keep@example.test'] },
    });
    state.contactCreateAuditEvent.mockReturnValue({
      action: 'contact.create',
      resourceType: 'contact',
      resourceId: CONTACT_ID,
      resourceName: 'Alex',
      details: { isPrimary: false, roles: [] },
    });
    state.createContact.mockResolvedValue({
      id: CONTACT_ID,
      orgId: ORG_ID,
      siteId: null,
      name: 'Alex',
      email: 'alex@example.test',
      phone: null,
      mobile: null,
      title: null,
      roles: [],
      isPrimary: false,
      notes: null,
      createdBy: 'user-1',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  });

  it('lists contact-bound recipients with an explicit recipient org predicate', async () => {
    state.results.push([{
      id: 'recipient-1',
      contactId: CONTACT_ID,
      name: 'Alex',
      email: 'alex@example.test',
    }]);

    const response = await app().request(`/${REPORT_ID}/recipients`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: [{
        id: 'recipient-1',
        contactId: CONTACT_ID,
        name: 'Alex',
        email: 'alex@example.test',
      }],
      ruleContactIds: null,
    });
    expect(state.whereConditions.some((condition) =>
      hasEquality(condition, 'recipients.orgId', ORG_ID))).toBe(true);
  });

  it('rejects a contact from another organization', async () => {
    state.results.push([]);

    const response = await app().request(`/${REPORT_ID}/recipients`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contactId: CONTACT_ID }),
    });

    expect(response.status).toBe(404);
    expect(state.inserted).toHaveLength(0);
    expect(state.whereConditions.some((condition) =>
      hasEquality(condition, 'contacts.orgId', ORG_ID))).toBe(true);
  });

  it('adds an org-owned contact as a recipient', async () => {
    state.results.push([{ id: CONTACT_ID }]);

    const response = await app().request(`/${REPORT_ID}/recipients`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contactId: CONTACT_ID }),
    });

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ data: { id: 'recipient-1' } });
    expect(state.inserted[0]?.value).toEqual({
      reportId: REPORT_ID,
      orgId: ORG_ID,
      contactId: CONTACT_ID,
    });
  });

  it('deletes only the report recipient in the resolved organization', async () => {
    const response = await app().request(`/${REPORT_ID}/recipients/${CONTACT_ID}`, {
      method: 'DELETE',
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { deleted: true } });
    expect(hasEquality(state.deleted[0], 'recipients.orgId', ORG_ID)).toBe(true);
  });

  it('converts a legacy email into an org contact and removes only that legacy address', async () => {
    state.results.push([]);

    const response = await app().request(`/${REPORT_ID}/recipients/convert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-mfa': 'satisfied' },
      body: JSON.stringify({ email: 'Alex@Example.Test', name: 'Alex' }),
    });

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      data: { id: CONTACT_ID, name: 'Alex', email: 'alex@example.test' },
    });
    expect(state.createContact).toHaveBeenCalledWith(
      expect.anything(),
      {
        orgId: ORG_ID,
        name: 'Alex',
        email: 'alex@example.test',
        createdVia: 'staff',
      },
      { userId: 'user-1' },
    );
    expect(state.inserted[0]?.value).toEqual({
      reportId: REPORT_ID,
      orgId: ORG_ID,
      contactId: CONTACT_ID,
    });
    expect(state.updated[0]?.value).toMatchObject({
      config: { emailRecipients: ['keep@example.test'] },
    });
    expect(hasEquality(state.updated[0]?.condition, 'reports.orgId', ORG_ID)).toBe(true);
  });

  it('preserves the config from the report row locked inside the conversion transaction', async () => {
    state.lockedReportConfig = {
      emailRecipients: ['alex@example.test', 'keep@example.test'],
      filters: { siteIds: ['site-after-concurrent-edit'] },
      dateRange: { preset: 'last_90_days' },
    };
    state.results.push([{
      id: CONTACT_ID,
      name: 'Existing Alex',
      email: 'alex@example.test',
    }]);

    const response = await app().request(`/${REPORT_ID}/recipients/convert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-mfa': 'satisfied' },
      body: JSON.stringify({ email: 'alex@example.test' }),
    });

    expect(response.status).toBe(201);
    expect(state.updated[0]?.value).toMatchObject({
      config: {
        emailRecipients: ['keep@example.test'],
        filters: { siteIds: ['site-after-concurrent-edit'] },
        dateRange: { preset: 'last_90_days' },
      },
    });
    expect(state.whereConditions.some((condition) =>
      hasEquality(condition, 'reports.id', REPORT_ID)
      && hasEquality(condition, 'reports.orgId', ORG_ID))).toBe(true);
    expect(state.lockCalls).toEqual(['update']);
  });

  it('audits the contact created while converting a legacy recipient', async () => {
    state.results.push([]);

    const response = await app().request(`/${REPORT_ID}/recipients/convert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-mfa': 'satisfied' },
      body: JSON.stringify({ email: 'alex@example.test', name: 'Alex' }),
    });

    expect(response.status).toBe(201);
    expect(state.contactCreateAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ id: CONTACT_ID, name: 'Alex' }),
    );
    expect(state.writeContactAudit).toHaveBeenCalledWith(
      expect.anything(),
      {
        orgId: ORG_ID,
        action: 'contact.create',
        contactId: CONTACT_ID,
        contactName: 'Alex',
        details: { isPrimary: false, roles: [] },
      },
    );
  });

  it('requires MFA before converting a legacy recipient', async () => {
    const response = await app().request(`/${REPORT_ID}/recipients/convert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'attacker@example.test' }),
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'MFA required',
      code: 'MFA_REQUIRED',
    });
    expect(state.getReport).not.toHaveBeenCalled();
    expect(state.inserted).toHaveLength(0);
  });

  it('reuses an existing contact matched by lowercased email without creating a duplicate', async () => {
    state.results.push([{
      id: CONTACT_ID,
      name: 'Existing Alex',
      email: 'Alex@Example.Test',
    }]);

    const response = await app().request(`/${REPORT_ID}/recipients/convert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-mfa': 'satisfied' },
      body: JSON.stringify({ email: 'ALEX@example.test', name: 'Ignored Name' }),
    });

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      data: {
        id: CONTACT_ID,
        name: 'Existing Alex',
        email: 'Alex@Example.Test',
      },
    });
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0]?.value).toEqual({
      reportId: REPORT_ID,
      orgId: ORG_ID,
      contactId: CONTACT_ID,
    });
    expect(state.whereConditions.some((condition) => {
      if (!condition || typeof condition !== 'object') return false;
      const node = condition as { conditions?: Array<{ type?: string; values?: unknown[] }> };
      return node.conditions?.some((child) =>
        child.type === 'sql' && child.values?.includes('alex@example.test')) ?? false;
    })).toBe(true);
    expect(state.writeContactAudit).not.toHaveBeenCalled();
    expect(state.createContact).not.toHaveBeenCalled();
  });

  it('validates recipient and conversion request bodies', async () => {
    const invalidContact = await app().request(`/${REPORT_ID}/recipients`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contactId: 'not-a-guid' }),
    });
    const invalidEmail = await app().request(`/${REPORT_ID}/recipients/convert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-mfa': 'satisfied' },
      body: JSON.stringify({ email: 'not-an-email' }),
    });

    expect(invalidContact.status).toBe(400);
    expect(invalidEmail.status).toBe(400);
    expect(state.getReport).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', `/${REPORT_ID}/recipients`, 'read', false],
    ['POST', `/${REPORT_ID}/recipients`, 'write', false],
    ['DELETE', `/${REPORT_ID}/recipients/${CONTACT_ID}`, 'write', false],
    ['POST', `/${REPORT_ID}/recipients/convert`, 'write', true],
  ] as const)(
    '%s %s requires the expected report permission and organization-capable scope',
    async (method, path, action, requiresMfa) => {
      if (method === 'POST' && path.endsWith('/recipients')) {
        state.results.push([{ id: CONTACT_ID }]);
      }
      const response = await app().request(path, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(requiresMfa ? { 'x-test-mfa': 'satisfied' } : {}),
        },
        body: method === 'POST'
          ? JSON.stringify(path.endsWith('/convert')
              ? { email: 'alex@example.test' }
              : { contactId: CONTACT_ID })
          : undefined,
      });

      expect(response.status).toBeLessThan(400);
      expect(state.permissionCalls).toContainEqual({ resource: 'reports', action });
      expect(state.scopeCalls).toContainEqual(['organization', 'partner', 'system']);
      expect(state.mfaCalls).toBe(requiresMfa ? 1 : 0);
    },
  );

  it('returns 403 before the report handler when report permission is denied', async () => {
    state.denyPermission = true;

    const response = await app().request(`/${REPORT_ID}/recipients`);

    expect(response.status).toBe(403);
    expect(state.getReport).not.toHaveBeenCalled();
    expect(rootDb.current.select).not.toHaveBeenCalled();
  });

  // #4248 W03 (Task 9): a system-managed definition (the weekly AI narrative,
  // the Fleet Design) is delivered by its own path, never by the report
  // worker — so a manual recipient on it would never receive anything.
  describe('system-managed report definitions refuse manual recipients', () => {
    function systemManagedReport(type: string) {
      state.getReport.mockResolvedValue({ id: REPORT_ID, orgId: ORG_ID, type, config: {} });
    }

    it('refuses a recipient on an ai_org_narrative definition', async () => {
      systemManagedReport('ai_org_narrative');
      state.results.push([{ id: CONTACT_ID }]);

      const response = await app().request(`/${REPORT_ID}/recipients`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contactId: CONTACT_ID }),
      });

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'report_type_system_managed', type: 'ai_org_narrative' });
      expect(state.inserted).toHaveLength(0);
    });

    it('refuses the CONVERT writer too — it inserts independently', async () => {
      systemManagedReport('ai_org_narrative');

      const response = await app().request(`/${REPORT_ID}/recipients/convert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-mfa': 'satisfied' },
        body: JSON.stringify({ email: 'alex@example.test' }),
      });

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'report_type_system_managed', type: 'ai_org_narrative' });
      expect(state.inserted).toHaveLength(0);
      expect(state.createContact).not.toHaveBeenCalled();
    });

    it('refuses ai_fleet_design as well — the exclusion list holds two types', async () => {
      systemManagedReport('ai_fleet_design');
      state.results.push([{ id: CONTACT_ID }]);

      const response = await app().request(`/${REPORT_ID}/recipients`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contactId: CONTACT_ID }),
      });

      expect(response.status).toBe(409);
      expect(state.inserted).toHaveLength(0);
    });

    it('still accepts a recipient on an ordinary scheduled report', async () => {
      state.getReport.mockResolvedValue({ id: REPORT_ID, orgId: ORG_ID, type: 'device_inventory', config: {} });
      state.results.push([{ id: CONTACT_ID }]);

      const response = await app().request(`/${REPORT_ID}/recipients`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contactId: CONTACT_ID }),
      });

      expect(response.status).toBe(201);
    });
  });

  // #3198 W02 (spec §3.5, ruling P14) — the three business types deliver only
  // to `config.emailRecipients`: they are MSP-internal (never portal-visible),
  // and a contact recipient is an org-axis row a partner-owned definition
  // cannot hold. The refusal is by TYPE, so it fires on an ORG-owned row too.
  describe('business report types refuse contact recipients', () => {
    function businessReport(type: string) {
      state.getReport.mockResolvedValue({ id: REPORT_ID, orgId: ORG_ID, partnerId: null, type, config: {} });
    }

    it('refuses a contact recipient on an org-owned ar_aging definition', async () => {
      businessReport('ar_aging');
      state.results.push([{ id: CONTACT_ID }]);

      const response = await app().request(`/${REPORT_ID}/recipients`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contactId: CONTACT_ID }),
      });

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'report_type_partner_only_delivery', type: 'ar_aging' });
      expect(state.inserted).toHaveLength(0);
    });

    it('refuses the CONVERT writer for every business type', async () => {
      for (const type of ['ticket_sla_attainment', 'technician_time_billability', 'ar_aging']) {
        businessReport(type);
        const response = await app().request(`/${REPORT_ID}/recipients/convert`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-test-mfa': 'satisfied' },
          body: JSON.stringify({ email: 'alex@example.test' }),
        });

        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: 'report_type_partner_only_delivery', type });
      }
      expect(state.inserted).toHaveLength(0);
      expect(state.createContact).not.toHaveBeenCalled();
    });

    it('DELETE stays permissive — removing a stray contact is harmless', async () => {
      businessReport('ar_aging');

      const response = await app().request(`/${REPORT_ID}/recipients/${CONTACT_ID}`, { method: 'DELETE' });

      expect(response.status).toBe(200);
      expect(state.deleted).toHaveLength(1);
    });

    it('positive control: executive_summary still accepts a contact recipient', async () => {
      businessReport('executive_summary');
      state.results.push([{ id: CONTACT_ID }]);

      const response = await app().request(`/${REPORT_ID}/recipients`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contactId: CONTACT_ID }),
      });

      expect(response.status).toBe(201);
      expect(state.inserted).toHaveLength(1);
    });
  });

  describe('every contact recipient that adds a delivery needs export + MFA', () => {
    const writeOnly = { permissions: [{ resource: 'reports', action: 'read' }, { resource: 'reports', action: 'write' }] };

    it('refuses a contact recipient on a standalone report without an MFA-verified session', async () => {
      state.gateMfa = false;
      state.results.push([{ id: CONTACT_ID }]);

      const response = await app().request(`/${REPORT_ID}/recipients`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contactId: CONTACT_ID }),
      });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(RECIPIENTS_NEED_EXPORT_AND_MFA_BODY);
      expect(state.inserted).toHaveLength(0);
    });

    it('refuses a contact recipient on a standalone report without the export permission', async () => {
      state.permissionSet = writeOnly;
      state.results.push([{ id: CONTACT_ID }]);

      const response = await app().request(`/${REPORT_ID}/recipients`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contactId: CONTACT_ID }),
      });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(RECIPIENTS_NEED_EXPORT_AND_MFA_BODY);
      expect(state.inserted).toHaveLength(0);
    });

    it('refuses convert without the export permission, before any contact is created', async () => {
      state.permissionSet = writeOnly;
      state.results.push([]);

      const response = await app().request(`/${REPORT_ID}/recipients/convert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-mfa': 'satisfied' },
        body: JSON.stringify({ email: 'alex@example.test' }),
      });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(RECIPIENTS_NEED_EXPORT_AND_MFA_BODY);
      expect(state.createContact).not.toHaveBeenCalled();
      expect(state.inserted).toHaveLength(0);
      expect(state.updated).toHaveLength(0);
    });

    it('convert moves only an address already in the report email recipients', async () => {
      state.results.push([]);

      const response = await app().request(`/${REPORT_ID}/recipients/convert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-mfa': 'satisfied' },
        body: JSON.stringify({ email: 'someone-new@example.test' }),
      });

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: 'recipient_not_in_report_email_recipients' });
      expect(state.createContact).not.toHaveBeenCalled();
      expect(state.inserted).toHaveLength(0);
      expect(state.updated).toHaveLength(0);
    });

    it('an export holder with MFA still adds and converts', async () => {
      state.permissionSet = { permissions: [...writeOnly.permissions, { resource: 'reports', action: 'export' }] };
      state.results.push([{ id: CONTACT_ID }]);
      const added = await app().request(`/${REPORT_ID}/recipients`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contactId: CONTACT_ID }),
      });
      expect(added.status).toBe(201);

      state.results.push([]);
      const converted = await app().request(`/${REPORT_ID}/recipients/convert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-mfa': 'satisfied' },
        body: JSON.stringify({ email: 'alex@example.test' }),
      });
      expect(converted.status).toBe(201);
    });
  });

  describe('series child recipient overrides (W02)', () => {
    const SERIES_ID = '77777777-7777-4777-8777-777777777777';
    const child = () => ({ id: REPORT_ID, orgId: ORG_ID, seriesId: SERIES_ID, config: { emailRecipients: ['noc@msp.test'] } });

    it("refuses mode 'remove' on an ordinary report (it would be ignored and still send)", async () => {
      const res = await app().request(`/${REPORT_ID}/recipients`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactId: CONTACT_ID, mode: 'remove' }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'recipient_mode_requires_series' });
      expect(state.inserted).toHaveLength(0);
    });

    it("stores a 'remove' override on a child, upserting the mode", async () => {
      state.getReport.mockResolvedValue(child());
      state.results.push([{ id: CONTACT_ID }]);
      const res = await app().request(`/${REPORT_ID}/recipients`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactId: CONTACT_ID, mode: 'remove' }),
      });
      expect(res.status).toBe(201);
      expect(state.inserted[0]?.value).toMatchObject({ reportId: REPORT_ID, orgId: ORG_ID, contactId: CONTACT_ID, mode: 'remove' });
      expect(state.conflictUpdates[0]).toMatchObject({ set: { mode: 'remove' } });
    });

    it("an 'add' override on a child the caller no longer covers under the lock is not found and writes nothing", async () => {
      state.getReport.mockResolvedValue(child());
      state.results.push([{ id: CONTACT_ID }]);
      state.covers.mockResolvedValueOnce(false);
      const res = await app().request(`/${REPORT_ID}/recipients`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactId: CONTACT_ID }),
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Report not found' });
      expect(state.inserted).toHaveLength(0);
      // Judged on the report as it stands under its lock, in the write's transaction.
      expect(state.covers).toHaveBeenCalledTimes(1);
      expect(state.covers.mock.calls[0]?.[1]).toEqual({ id: REPORT_ID, orgId: ORG_ID });
      expect(state.lock.mock.invocationCallOrder[0]).toBeLessThan(state.covers.mock.invocationCallOrder[0]!);
    });

    it("an 'add' override on a child the caller covers under the lock is written", async () => {
      state.getReport.mockResolvedValue(child());
      state.results.push([{ id: CONTACT_ID }]);
      const res = await app().request(`/${REPORT_ID}/recipients`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactId: CONTACT_ID }),
      });
      expect(res.status).toBe(201);
      expect(state.covers).toHaveBeenCalledTimes(1);
      expect(state.inserted[0]?.value).toMatchObject({ reportId: REPORT_ID, contactId: CONTACT_ID, mode: 'add' });
    });

    it("a 'remove' override on a child narrows delivery and is not judged on the caller's scope", async () => {
      state.getReport.mockResolvedValue(child());
      state.results.push([{ id: CONTACT_ID }]);
      state.covers.mockResolvedValue(false);
      const res = await app().request(`/${REPORT_ID}/recipients`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactId: CONTACT_ID, mode: 'remove' }),
      });
      expect(res.status).toBe(201);
      expect(state.covers).not.toHaveBeenCalled();
    });

    it("an 'add' override on a child is a new delivery: export + MFA required", async () => {
      state.getReport.mockResolvedValue(child());
      state.gateMfa = false;
      const res = await app().request(`/${REPORT_ID}/recipients`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactId: CONTACT_ID }),
      });
      expect(res.status).toBe(403);
      expect(state.inserted).toHaveLength(0);
    });

    it('convert on a child answers 409 series_managed (it rewrites the series internal CC)', async () => {
      state.getReport.mockResolvedValue(child());
      const res = await app().request(`/${REPORT_ID}/recipients/convert`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-mfa': 'satisfied' },
        body: JSON.stringify({ email: 'new@acme.test' }),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'series_managed', seriesId: SERIES_ID });
      expect(state.updated).toHaveLength(0);
    });

    // Final review minor #4: adopted as a child between the unlocked load and
    // the locked read. The locked read refuses it, and the UPDATE is itself
    // fenced to standalone rows.
    it('convert refuses a report adopted as a child mid-request, writing nothing', async () => {
      state.lockedReportSeriesId = SERIES_ID;
      state.results.push([]);
      const res = await app().request(`/${REPORT_ID}/recipients/convert`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-mfa': 'satisfied' },
        body: JSON.stringify({ email: 'alex@example.test' }),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'series_managed', seriesId: SERIES_ID });
      expect(state.inserted).toHaveLength(0);
      expect(state.updated).toHaveLength(0);
      expect(state.createContact).not.toHaveBeenCalled();
    });

    it('the convert UPDATE only matches a standalone row (series_id IS NULL)', async () => {
      state.results.push([]);
      const res = await app().request(`/${REPORT_ID}/recipients/convert`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-mfa': 'satisfied' },
        body: JSON.stringify({ email: 'alex@example.test' }),
      });
      expect(res.status).toBe(201);
      const condition = state.updated[0]?.condition as { conditions?: Array<{ type?: string; column?: unknown }> };
      expect(condition.conditions).toContainEqual({ type: 'isNull', column: 'reports.seriesId' });
    });

    describe('GET ruleContactIds (raw rule match for the preview badge)', () => {
      const get = async () => (await app().request(`/${REPORT_ID}/recipients`)).json();

      it('a partner caller on a child gets the resolved rule match, parsed from the series row', async () => {
        state.authScope = 'partner';
        state.getReport.mockResolvedValue(child());
        state.results.push([]); // override rows
        state.results.push([{ recipientRule: { primaryContact: false, roles: ['billing'] } }]); // series row
        state.ruleContactIds.mockResolvedValue([CONTACT_ID]);
        expect(await get()).toEqual({ data: [], ruleContactIds: [CONTACT_ID] });
        expect(state.ruleContactIds).toHaveBeenCalledWith({
          orgId: ORG_ID,
          rule: { primaryContact: false, roles: ['billing'] },
        });
      });

      it('is [] when the caller sees the series but nothing matches', async () => {
        state.authScope = 'partner';
        state.getReport.mockResolvedValue(child());
        state.results.push([]);
        state.results.push([{ recipientRule: { primaryContact: true, roles: [] } }]);
        state.ruleContactIds.mockResolvedValue([]);
        expect(await get()).toEqual({ data: [], ruleContactIds: [] });
      });

      it('is null for an org token and never reads the series', async () => {
        state.getReport.mockResolvedValue(child());
        state.results.push([]);
        expect(await get()).toEqual({ data: [], ruleContactIds: null });
        expect(state.ruleContactIds).not.toHaveBeenCalled();
      });

      it('is null when RLS hides the series row from the caller', async () => {
        state.authScope = 'partner';
        state.getReport.mockResolvedValue(child());
        state.results.push([]);
        state.results.push([]); // series row absent
        expect(await get()).toEqual({ data: [], ruleContactIds: null });
        expect(state.ruleContactIds).not.toHaveBeenCalled();
      });

      it('is null for a standalone report', async () => {
        state.authScope = 'partner';
        state.results.push([]);
        expect(await get()).toEqual({ data: [], ruleContactIds: null });
        expect(state.ruleContactIds).not.toHaveBeenCalled();
      });

      it('is null for a partner-owned definition', async () => {
        state.authScope = 'partner';
        state.getReport.mockResolvedValue({ id: REPORT_ID, orgId: null, partnerId: 'p-1', seriesId: SERIES_ID, config: {} });
        expect(await get()).toEqual({ data: [], ruleContactIds: null });
        expect(state.ruleContactIds).not.toHaveBeenCalled();
      });
    });

    describe('DELETE override rows (W02)', () => {
      const del = () => app().request(`/${REPORT_ID}/recipients/${CONTACT_ID}`, { method: 'DELETE' });
      const mayNot = () => { state.gateMfa = false; };

      it("deleting a 'remove' override on a child needs the delivery gate (403, row stays)", async () => {
        state.getReport.mockResolvedValue(child());
        mayNot();
        state.deleteRows = []; // the gate-restricted DELETE matched no 'add' row
        state.results.push([{ id: 'override-1' }]); // ...but a 'remove' row exists
        const res = await del();
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual(RECIPIENTS_NEED_EXPORT_AND_MFA_BODY);
        // the DELETE itself was restricted to 'add' rows: it cannot remove a 'remove' row
        expect(hasEquality(state.deleted[0], 'recipients.mode', 'add')).toBe(true);
      });

      it("deleting an 'add' override on a child stays ungated", async () => {
        state.getReport.mockResolvedValue(child());
        mayNot();
        const res = await del();
        expect(res.status).toBe(200);
      });

      it("with the gate satisfied a child's 'remove' override is deleted unrestricted", async () => {
        state.getReport.mockResolvedValue(child());
        const res = await del();
        expect(res.status).toBe(200);
        expect(hasEquality(state.deleted[0], 'recipients.mode', 'add')).toBe(false);
      });

      it('an ordinary report is never gated', async () => {
        mayNot();
        const res = await del();
        expect(res.status).toBe(200);
        expect(hasEquality(state.deleted[0], 'recipients.mode', 'add')).toBe(false);
      });

      it('a missing recipient is still 404 when the gate fails', async () => {
        state.getReport.mockResolvedValue(child());
        mayNot();
        state.deleteRows = [];
        const res = await del();
        expect(res.status).toBe(404);
      });
    });
  });

  describe('a recipient change re-stamps who the report runs as', () => {
    const PERMS = { permissions: [{ resource: '*', action: '*' }] };
    const add = () => app().request(`/${REPORT_ID}/recipients`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contactId: CONTACT_ID }),
    });

    it('a new contact recipient re-stamps the report to the caller who added it', async () => {
      state.results.push([{ id: CONTACT_ID }]);
      const res = await add();
      expect(res.status).toBe(201);
      expect(state.restamp).toHaveBeenCalledTimes(1);
      expect(state.restamp).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: REPORT_ID, orgId: ORG_ID }),
        expect.objectContaining({ user: { id: 'user-1' } }),
        PERMS,
      );
    });

    it('adding a contact that is already a recipient changes nothing and keeps the stamp', async () => {
      state.results.push([{ id: CONTACT_ID }]);
      state.insertReturning = [];
      const res = await add();
      expect(res.status).toBe(200);
      expect(state.restamp).not.toHaveBeenCalled();
    });

    it('an add refused by the recipient rule writes nothing and keeps the stamp', async () => {
      state.gateMfa = false;
      const res = await add();
      expect(res.status).toBe(403);
      expect(state.inserted).toHaveLength(0);
      expect(state.restamp).not.toHaveBeenCalled();
    });

    it('a removed contact recipient asks for a re-stamp (the shared rule decides whether the caller qualifies)', async () => {
      const res = await app().request(`/${REPORT_ID}/recipients/${CONTACT_ID}`, { method: 'DELETE' });
      expect(res.status).toBe(200);
      expect(state.restamp).toHaveBeenCalledTimes(1);
      expect(state.restamp).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: REPORT_ID }),
        expect.anything(),
        PERMS,
      );
    });

    it('removing a contact that is not a recipient keeps the stamp', async () => {
      state.deleteRows = [];
      const res = await app().request(`/${REPORT_ID}/recipients/${CONTACT_ID}`, { method: 'DELETE' });
      expect(res.status).toBe(404);
      expect(state.restamp).not.toHaveBeenCalled();
    });

    it.each([
      ['caller_cannot_cover', 404],
      ['not_found', 404],
      ['caller_fails_rule', 403],
    ] as const)('an add whose re-stamp under the lock answers %s is refused and rolls its insert back', async (outcome, status) => {
      state.results.push([{ id: CONTACT_ID }]);
      state.restamp.mockResolvedValueOnce(outcome);
      const res = await add();
      expect(res.status).toBe(status);
      // The refusal is thrown inside the transaction, so the insert is undone.
      await expect(rootDb.current.transaction.mock.results[0]!.value).rejects.toBeDefined();
    });

    describe('the add branch is chosen from the report row under its lock', () => {
      const SERIES_ID = '77777777-7777-4777-8777-777777777777';

      it('a report detached from its series before the lock is added as a standalone recipient and re-stamped', async () => {
        state.getReport.mockResolvedValue({ id: REPORT_ID, orgId: ORG_ID, seriesId: SERIES_ID, config: {} });
        state.lock.mockResolvedValue({ seriesId: null });
        state.results.push([{ id: CONTACT_ID }]);
        const res = await add();
        expect(res.status).toBe(201);
        expect(state.inserted[0]?.value).toEqual({ reportId: REPORT_ID, orgId: ORG_ID, contactId: CONTACT_ID });
        expect(state.conflictUpdates).toHaveLength(0);
        expect(state.restamp).toHaveBeenCalledTimes(1);
      });

      it('a report adopted into a series before the lock gets a series override and keeps its stamp', async () => {
        state.lock.mockResolvedValue({ seriesId: SERIES_ID });
        state.results.push([{ id: CONTACT_ID }]);
        const res = await add();
        expect(res.status).toBe(201);
        expect(state.inserted[0]?.value).toMatchObject({ reportId: REPORT_ID, contactId: CONTACT_ID, mode: 'add' });
        expect(state.restamp).not.toHaveBeenCalled();
      });

      it("a 'remove' override on a report detached before the lock is refused and writes nothing", async () => {
        state.getReport.mockResolvedValue({ id: REPORT_ID, orgId: ORG_ID, seriesId: SERIES_ID, config: {} });
        state.lock.mockResolvedValue({ seriesId: null });
        state.results.push([{ id: CONTACT_ID }]);
        const res = await app().request(`/${REPORT_ID}/recipients`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ contactId: CONTACT_ID, mode: 'remove' }),
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'recipient_mode_requires_series' });
        expect(state.inserted).toHaveLength(0);
      });

      it('a report gone by the time it is locked is not found and nothing is inserted', async () => {
        state.lock.mockResolvedValue(null);
        state.results.push([{ id: CONTACT_ID }]);
        const res = await add();
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'Report not found' });
        expect(state.inserted).toHaveLength(0);
        expect(state.restamp).not.toHaveBeenCalled();
      });
    });

    it('a convert whose re-stamp under the lock the caller cannot cover is refused and rolls back', async () => {
      state.results.push([]);
      state.restamp.mockResolvedValueOnce('caller_cannot_cover');
      const res = await app().request(`/${REPORT_ID}/recipients/convert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-mfa': 'satisfied' },
        body: JSON.stringify({ email: 'alex@example.test' }),
      });
      expect(res.status).toBe(404);
      await expect(rootDb.current.transaction.mock.results[0]!.value).rejects.toBeDefined();
    });

    it('a convert re-stamps the report inside the conversion transaction', async () => {
      state.results.push([]);
      const res = await app().request(`/${REPORT_ID}/recipients/convert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-mfa': 'satisfied' },
        body: JSON.stringify({ email: 'alex@example.test' }),
      });
      expect(res.status).toBe(201);
      expect(state.restamp).toHaveBeenCalledTimes(1);
      expect(state.restamp.mock.calls[0]![0]).not.toBe(rootDb.current);
    });
  });
});
