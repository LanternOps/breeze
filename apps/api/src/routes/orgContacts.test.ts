import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const { authRef, orgLookup, crudMocks, importMocks, auditSpy, gateState, confirmMocks, customFieldMocks } = vi.hoisted(() => ({
  authRef: { current: null as Record<string, unknown> | null },
  orgLookup: vi.fn(),
  // Functional permission/MFA gates, copied from routes/orgs.test.ts:265-271.
  // A pass-through stub would let an "org scope is admitted" assertion pass on
  // a route that had no gate at all.
  gateState: { granted: true, denied: new Set<string>(), mfaSatisfied: true },
  crudMocks: {
    listContacts: vi.fn(),
    countContacts: vi.fn(),
    createContact: vi.fn(),
    updateContact: vi.fn(),
    deleteContact: vi.fn(),
    findContactScope: vi.fn(),
  },
  importMocks: {
    previewContactImport: vi.fn(),
    commitContactImport: vi.fn(),
  },
  auditSpy: vi.fn(),
  confirmMocks: { confirmContactsAsRequester: vi.fn(), loadContactSites: vi.fn() },
  // The custom-fields axis (#3843). Only the DB-touching loaders are mocked;
  // the pure attach/validate helpers stay real so the route's enrichment is
  // exercised rather than stubbed into passing.
  customFieldMocks: {
    loadDefinitions: vi.fn(),
    loadValues: vi.fn(),
    write: vi.fn(),
  },
}));

vi.mock('../services/unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));
vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn(async (c: any, next: any) => {
    if (!authRef.current) return c.json({ error: 'Not authenticated' }, 401);
    c.set('auth', authRef.current);
    await next();
  }),
  requireScope: (...scopes: string[]) => async (c: any, next: any) => {
    const auth = c.get('auth');
    if (!auth) return c.json({ error: 'Not authenticated' }, 401);
    if (!scopes.includes(auth.scope)) return c.json({ error: 'Forbidden' }, 403);
    await next();
  },
  requirePermission: (resource: string, action: string) => async (c: any, next: any) => {
    if (!gateState.granted || gateState.denied.has(`${resource}:${action}`)) {
      return c.json({ error: 'Permission denied' }, 403);
    }
    return next();
  },
  requireMfa: () => async (c: any, next: any) => {
    if (!gateState.mfaSatisfied) return c.json({ error: 'MFA required' }, 403);
    return next();
  },
  // The real gate (W03 confirm-requester routes): an API key or MCP token is refused.
  requireInteractiveSession: () => async (c: any, next: any) => {
    if (c.get('auth')?.principal?.kind !== 'user_session') return c.json({ error: 'Interactive user session required' }, 403);
    return next();
  },
}));

vi.mock('../db', () => ({
  db: {
    // `.where()` is awaited directly by the CIPP link query and chained to
    // `.limit()` by the org lookup, so it has to be both: a thenable that
    // resolves to no rows, and an object carrying `.limit()`. Without `then`
    // the CIPP query gets a plain object back and `.map` throws a 500.
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => orgLookup()),
          then: (resolve: (rows: unknown[]) => unknown) => resolve([]),
        })),
      })),
    })),
  },
  withDbTransaction: (fn: () => unknown) => fn(),
}));

vi.mock('../db/schema', () => ({
  organizations: { id: 'id', deletedAt: 'deletedAt' },
  // The route reads the CIPP link table for the `cipp` attachment, and the
  // custom-fields service reads these two. A missing export here throws at
  // property access, which surfaces as a 500 rather than a mock error.
  contactExternalLinks: { contactId: 'contactId', externalId: 'externalId', system: 'system', orgId: 'orgId' },
  contactCustomFieldValues: {
    contactId: 'contactId', orgId: 'orgId', fieldId: 'fieldId', fieldKey: 'fieldKey', value: 'value',
  },
  customFieldDefinitions: { id: 'id', orgId: 'orgId', fieldKey: 'fieldKey', name: 'name', type: 'type' },
}));

vi.mock('../services/contacts/crud', () => ({
  ContactValidationError: class ContactValidationError extends Error {
    constructor(message: string, public readonly code: string) {
      super(message);
      this.name = 'ContactValidationError';
    }
  },
  listContacts: (...a: unknown[]) => crudMocks.listContacts(...a),
  countContacts: (...a: unknown[]) => crudMocks.countContacts(...a),
  createContact: (...a: unknown[]) => crudMocks.createContact(...a),
  updateContact: (...a: unknown[]) => crudMocks.updateContact(...a),
  deleteContact: (...a: unknown[]) => crudMocks.deleteContact(...a),
  findContactScope: (...a: unknown[]) => crudMocks.findContactScope(...a),
}));

vi.mock('../services/contacts/import', () => ({
  previewContactImport: (...a: unknown[]) => importMocks.previewContactImport(...a),
  commitContactImport: (...a: unknown[]) => importMocks.commitContactImport(...a),
}));

vi.mock('../services/contacts/requesterConfirm', () => ({
  confirmContactsAsRequester: (...a: unknown[]) => confirmMocks.confirmContactsAsRequester(...a),
  loadContactSites: (...a: unknown[]) => confirmMocks.loadContactSites(...a),
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: (...a: unknown[]) => auditSpy(...a),
}));

vi.mock('../services/contacts/customFields', async () => {
  const actual = await vi.importActual<typeof import('../services/contacts/customFields')>(
    '../services/contacts/customFields',
  );
  return {
    ...actual,
    loadContactCustomFieldDefinitions: (...a: unknown[]) => customFieldMocks.loadDefinitions(...a),
    loadContactCustomFieldValues: (...a: unknown[]) => customFieldMocks.loadValues(...a),
    writeContactCustomFields: (...a: unknown[]) => customFieldMocks.write(...a),
  };
});

import { authMiddleware } from '../middleware/auth';
import { ContactReceivesScheduledReportsError } from '../services/contacts/reportRecipientAddress';
import { registerOrgContactsRoutes } from './orgContacts';
import { ContactValidationError } from '../services/contacts/crud';
import { managedOrgRefusal } from '../services/unassignedPool/protectedOrg';
const QUICK_SUPPORT_REFUSAL = {
  error: 'The Quick Support organization is managed by Breeze and cannot be changed here',
  code: 'ORG_PROTECTED',
} as const;

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '1e1e1e1e-1111-4111-8111-111111111111';
const SITE = '22222222-2222-4222-8222-222222222222';
const BARRED_SITE = '2b2b2b2b-2222-4222-8222-222222222222';
const CONTACT = '33333333-3333-4333-8333-333333333333';
const PARTNER = 'aaaaaaaa-1111-4111-8111-111111111111';

const DEFAULT_AUTH = {
  scope: 'partner' as string,
  user: { id: 'u-1', name: 'Tess Tech', email: 'tess@msp.example', isPlatformAdmin: false },
  partnerId: PARTNER as string | null,
  orgId: null as string | null,
  accessibleOrgIds: [ORG] as string[] | null,
  orgCondition: () => undefined,
  canAccessOrg: ((id: string) => id === ORG) as (id: string) => boolean,
  // Site axis. `undefined` is an unrestricted caller (partner/system scope, or
  // an org user with no sub-org restriction) — the shape authMiddleware builds.
  allowedSiteIds: undefined as string[] | undefined,
  canAccessSite: undefined as ((siteId: string | null | undefined) => boolean) | undefined,
  principal: { kind: 'user_session' } as { kind: string },
};

function makeApp() {
  const app = new Hono();
  app.use('*', authMiddleware as any);
  registerOrgContactsRoutes(app);
  return app;
}

function setAuth(overrides: Partial<typeof DEFAULT_AUTH> = {}) {
  authRef.current = { ...DEFAULT_AUTH, ...overrides };
}

const CONTACT_ROW = {
  id: CONTACT,
  orgId: ORG,
  siteId: null,
  name: 'Jane Ops',
  email: 'jane@acme.example',
  phone: null,
  mobile: null,
  title: 'Controller',
  roles: ['billing'],
  isPrimary: true,
  notes: null,
};

const json = (body: unknown, method = 'POST') => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

beforeEach(() => {
  vi.clearAllMocks();
  setAuth();
  gateState.granted = true;
  gateState.denied.clear();
  gateState.mfaSatisfied = true;
  orgLookup.mockResolvedValue([{ id: ORG }]);
  crudMocks.countContacts.mockResolvedValue(0);
  customFieldMocks.loadDefinitions.mockResolvedValue([]);
  customFieldMocks.loadValues.mockResolvedValue(new Map());
});

describe('permission and MFA gating', () => {
  const writeRequests: Array<[string, string, RequestInit]> = [
    ['POST /organizations/:id/contacts', `/organizations/${ORG}/contacts`, json({ name: 'Jane' })],
    ['PATCH /contacts/:contactId', `/contacts/${CONTACT}`, json({ title: 'CFO' }, 'PATCH')],
    ['DELETE /contacts/:contactId', `/contacts/${CONTACT}`, { method: 'DELETE' }],
    ['POST /contacts/import/preview', '/contacts/import/preview', json({ rows: [{ organizationId: ORG, name: 'Jane' }] })],
    ['POST /contacts/import', '/contacts/import', json({ rows: [{ organizationId: ORG, name: 'Jane' }] })],
  ];

  it.each(writeRequests)('403s %s without organizations:write', async (_label, path, init) => {
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: null });
    gateState.denied.add('organizations:write');
    const res = await makeApp().request(path, init);
    expect(res.status).toBe(403);
    expect(crudMocks.createContact).not.toHaveBeenCalled();
    expect(crudMocks.updateContact).not.toHaveBeenCalled();
    expect(crudMocks.deleteContact).not.toHaveBeenCalled();
    expect(importMocks.previewContactImport).not.toHaveBeenCalled();
    expect(importMocks.commitContactImport).not.toHaveBeenCalled();
  });

  it.each(writeRequests)('403s %s for a device-scoped token', async (_label, path, init) => {
    // requireScope('organization','partner','system') is the OUTERMOST gate on
    // every write. The positive cases below prove the three named scopes are
    // admitted; without this one, deleting the middleware entirely would still
    // leave the suite green — an agent token would then reach contact PII.
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: null });
    setAuth({ scope: 'device' });
    const res = await makeApp().request(path, init);
    expect(res.status).toBe(403);
    expect(crudMocks.createContact).not.toHaveBeenCalled();
    expect(crudMocks.updateContact).not.toHaveBeenCalled();
    expect(crudMocks.deleteContact).not.toHaveBeenCalled();
    expect(importMocks.previewContactImport).not.toHaveBeenCalled();
    expect(importMocks.commitContactImport).not.toHaveBeenCalled();
    expect(auditSpy).not.toHaveBeenCalled();
  });

  it('403s GET /organizations/:id/contacts without organizations:read', async () => {
    gateState.denied.add('organizations:read');
    const res = await makeApp().request(`/organizations/${ORG}/contacts`);
    expect(res.status).toBe(403);
    expect(crudMocks.listContacts).not.toHaveBeenCalled();
  });

  it.each(writeRequests)('403s %s when MFA is not satisfied', async (_label, path, init) => {
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: null });
    gateState.mfaSatisfied = false;
    const res = await makeApp().request(path, init);
    expect(res.status).toBe(403);
    expect(crudMocks.createContact).not.toHaveBeenCalled();
    expect(crudMocks.updateContact).not.toHaveBeenCalled();
    expect(crudMocks.deleteContact).not.toHaveBeenCalled();
    expect(importMocks.commitContactImport).not.toHaveBeenCalled();
  });

  it('admits an org-scoped caller holding organizations:read on GET', async () => {
    // The RULING: the gate stays ORGS_READ / ORGS_WRITE + MFA per spec §4. An
    // org user WITH the grants is admitted; one without gets an honest 403.
    setAuth({ scope: 'organization', orgId: ORG, accessibleOrgIds: [ORG] });
    crudMocks.listContacts.mockResolvedValue([CONTACT_ROW]);
    const res = await makeApp().request(`/organizations/${ORG}/contacts`);
    expect(res.status).toBe(200);
  });

  it('admits an org-scoped caller holding organizations:write on POST', async () => {
    setAuth({ scope: 'organization', orgId: ORG, accessibleOrgIds: [ORG] });
    crudMocks.createContact.mockResolvedValue(CONTACT_ROW);
    const res = await makeApp().request(`/organizations/${ORG}/contacts`, json({ name: 'Jane Ops' }));
    expect(res.status).toBe(201);
  });
});

describe('site confinement', () => {
  // `allowedSiteIds` is app-layer only: RLS on `contacts` is the ORG axis, so a
  // sub-org-restricted user would otherwise read and write every sibling site's
  // contacts. Org-level contacts (site_id IS NULL) stay reachable — the site
  // gate confines a caller WITHIN an org, it does not remove their org reach.
  function setConfined(overrides: Partial<typeof DEFAULT_AUTH> = {}) {
    setAuth({
      scope: 'organization',
      orgId: ORG,
      accessibleOrgIds: [ORG],
      allowedSiteIds: [SITE],
      canAccessSite: (siteId) => siteId === SITE,
      ...overrides,
    });
  }

  it('hands the list the caller site allowlist so it can intersect', async () => {
    setConfined();
    crudMocks.listContacts.mockResolvedValue([]);
    const res = await makeApp().request(`/organizations/${ORG}/contacts`);
    expect(res.status).toBe(200);
    expect(crudMocks.listContacts.mock.calls[0]![2]).toMatchObject({ allowedSiteIds: [SITE] });
  });

  it('passes an EMPTY allowlist through, leaving only org-level contacts', async () => {
    setConfined({ allowedSiteIds: [], canAccessSite: () => false });
    crudMocks.listContacts.mockResolvedValue([]);
    await makeApp().request(`/organizations/${ORG}/contacts`);
    // An empty array must reach the service as an empty array — degrading it to
    // "no filter" would hand a caller who can reach no site every site's rows.
    expect(crudMocks.listContacts.mock.calls[0]![2]).toMatchObject({ allowedSiteIds: [] });
  });

  it('sends no site filter at all for an unrestricted caller', async () => {
    crudMocks.listContacts.mockResolvedValue([]);
    await makeApp().request(`/organizations/${ORG}/contacts`);
    expect(crudMocks.listContacts.mock.calls[0]![2]).not.toHaveProperty('allowedSiteIds');
  });

  it('403s a ?siteId= filter naming a barred site', async () => {
    // Matches the sibling PATCH /orgs/sites/:id, which answers a barred site
    // with 403 "Access to this site denied" rather than an empty result.
    setConfined();
    const res = await makeApp().request(`/organizations/${ORG}/contacts?siteId=${BARRED_SITE}`);
    expect(res.status).toBe(403);
    expect(crudMocks.listContacts).not.toHaveBeenCalled();
  });

  it('allows a ?siteId= filter naming an allowed site, and siteId=none', async () => {
    setConfined();
    crudMocks.listContacts.mockResolvedValue([]);
    expect((await makeApp().request(`/organizations/${ORG}/contacts?siteId=${SITE}`)).status).toBe(200);
    expect((await makeApp().request(`/organizations/${ORG}/contacts?siteId=none`)).status).toBe(200);
  });

  it('403s a create pinned to a barred site before any write', async () => {
    setConfined();
    const res = await makeApp().request(
      `/organizations/${ORG}/contacts`, json({ name: 'Jane', siteId: BARRED_SITE }),
    );
    expect(res.status).toBe(403);
    expect(crudMocks.createContact).not.toHaveBeenCalled();
    expect(auditSpy).not.toHaveBeenCalled();
  });

  it('still creates an org-level contact for a site-confined caller', async () => {
    setConfined();
    crudMocks.createContact.mockResolvedValue(CONTACT_ROW);
    const res = await makeApp().request(`/organizations/${ORG}/contacts`, json({ name: 'Jane Ops' }));
    expect(res.status).toBe(201);
  });

  it('404s a PATCH on a contact pinned to a barred site, disclosing nothing', async () => {
    setConfined();
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: BARRED_SITE });
    const res = await makeApp().request(`/contacts/${CONTACT}`, json({ title: 'CFO' }, 'PATCH'));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Contact not found' });
    expect(crudMocks.updateContact).not.toHaveBeenCalled();
  });

  it('403s a PATCH moving a reachable contact ONTO a barred site', async () => {
    setConfined();
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: SITE });
    const res = await makeApp().request(`/contacts/${CONTACT}`, json({ siteId: BARRED_SITE }, 'PATCH'));
    expect(res.status).toBe(403);
    expect(crudMocks.updateContact).not.toHaveBeenCalled();
  });

  it('allows a PATCH that leaves the contact inside the allowed site', async () => {
    setConfined();
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: SITE });
    crudMocks.updateContact.mockResolvedValue({ ...CONTACT_ROW, siteId: SITE, title: 'CFO' });
    const res = await makeApp().request(`/contacts/${CONTACT}`, json({ title: 'CFO' }, 'PATCH'));
    expect(res.status).toBe(200);
  });

  it('404s a DELETE on a contact pinned to a barred site', async () => {
    setConfined();
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: BARRED_SITE });
    const res = await makeApp().request(`/contacts/${CONTACT}`, { method: 'DELETE' });
    expect(res.status).toBe(404);
    expect(crudMocks.deleteContact).not.toHaveBeenCalled();
  });

  it('leaves an org-level contact writable by a site-confined caller', async () => {
    setConfined();
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: null });
    crudMocks.deleteContact.mockResolvedValue(CONTACT_ROW);
    expect((await makeApp().request(`/contacts/${CONTACT}`, { method: 'DELETE' })).status).toBe(200);
  });

  it('hands the importer the caller site allowlist alongside the org allowlist', async () => {
    setConfined();
    importMocks.commitContactImport.mockResolvedValue({ imported: [], updated: [], skipped: [], errors: [] });
    await makeApp().request('/contacts/import', json({ rows: [{ organizationId: ORG, name: 'Jane' }] }));
    expect(importMocks.commitContactImport.mock.calls[0]![1]).toEqual({
      partnerId: PARTNER, accessibleOrgIds: [ORG], allowedSiteIds: [SITE],
    });
  });
});

describe('GET /organizations/:id/contacts', () => {
  it('returns the org contacts in the paged envelope GET /orgs/sites uses', async () => {
    crudMocks.listContacts.mockResolvedValue([CONTACT_ROW]);
    crudMocks.countContacts.mockResolvedValue(1);
    const res = await makeApp().request(`/organizations/${ORG}/contacts`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: [{ ...CONTACT_ROW, customFields: [] }],
      pagination: { page: 1, limit: 50, total: 1 },
    });
  });

  it('attaches each contact\'s custom-field values to that contact only', async () => {
    const OTHER_CONTACT = '44444444-3333-4444-8444-444444444444';
    crudMocks.listContacts.mockResolvedValue([CONTACT_ROW, { ...CONTACT_ROW, id: OTHER_CONTACT }]);
    crudMocks.countContacts.mockResolvedValue(2);
    customFieldMocks.loadDefinitions.mockResolvedValue([
      { id: 'f1', fieldKey: 'costCentre', name: 'Cost centre', type: 'text', options: null, required: false },
    ]);
    customFieldMocks.loadValues.mockResolvedValue(
      new Map([
        [CONTACT, new Map([['costCentre', 'FIN-01']])],
        [OTHER_CONTACT, new Map([['costCentre', 'OPS-09']])],
      ]),
    );

    const res = await makeApp().request(`/organizations/${ORG}/contacts`);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data[0].customFields).toEqual([
      { fieldKey: 'costCentre', label: 'Cost centre', type: 'text', value: 'FIN-01' },
    ]);
    expect(body.data[1].customFields[0].value).toBe('OPS-09');
    // Definitions load once for the page, never per contact.
    expect(customFieldMocks.loadDefinitions).toHaveBeenCalledTimes(1);
  });

  it('honours page and limit, and reports the unpaged total', async () => {
    crudMocks.listContacts.mockResolvedValue([]);
    crudMocks.countContacts.mockResolvedValue(137);
    const res = await makeApp().request(`/organizations/${ORG}/contacts?page=3&limit=25`);

    expect(await res.json()).toMatchObject({ pagination: { page: 3, limit: 25, total: 137 } });
    // The service takes the window, so the handler cannot silently return the
    // whole table while reporting a page.
    expect(crudMocks.listContacts.mock.calls[0]![3]).toEqual({ limit: 25, offset: 50 });
    // The count runs against the SAME filters, never a bare org count.
    expect(crudMocks.countContacts.mock.calls[0]![2]).toEqual(crudMocks.listContacts.mock.calls[0]![2]);
  });

  it('clamps limit to the shared 100 cap and floors page at 1', async () => {
    crudMocks.listContacts.mockResolvedValue([]);
    await makeApp().request(`/organizations/${ORG}/contacts?page=0&limit=5000`);
    expect(crudMocks.listContacts.mock.calls[0]![3]).toEqual({ limit: 100, offset: 0 });
  });

  it('passes the siteId and role filters through to the service', async () => {
    crudMocks.listContacts.mockResolvedValue([]);
    await makeApp().request(`/organizations/${ORG}/contacts?siteId=${SITE}&role=billing`);
    expect(crudMocks.listContacts.mock.calls[0]![1]).toBe(ORG);
    expect(crudMocks.listContacts.mock.calls[0]![2]).toEqual({ siteId: SITE, role: 'billing' });
  });

  it('reads siteId=none as "org-level contacts only"', async () => {
    crudMocks.listContacts.mockResolvedValue([]);
    await makeApp().request(`/organizations/${ORG}/contacts?siteId=none`);
    expect(crudMocks.listContacts.mock.calls[0]![2]).toEqual({ siteId: null });
  });

  it('404s for an organization the caller cannot reach', async () => {
    const res = await makeApp().request(`/organizations/${OTHER_ORG}/contacts`);
    expect(res.status).toBe(404);
    expect(crudMocks.listContacts).not.toHaveBeenCalled();
  });

  it('404s for a malformed organization id without touching the database', async () => {
    const res = await makeApp().request('/organizations/not-a-uuid/contacts');
    expect(res.status).toBe(404);
    expect(orgLookup).not.toHaveBeenCalled();
  });

  it('401s when unauthenticated', async () => {
    authRef.current = null;
    expect((await makeApp().request(`/organizations/${ORG}/contacts`)).status).toBe(401);
  });
});

describe('POST /organizations/:id/contacts', () => {
  it('creates the contact and audits it', async () => {
    crudMocks.createContact.mockResolvedValue(CONTACT_ROW);
    const res = await makeApp().request(
      `/organizations/${ORG}/contacts`,
      json({ name: 'Jane Ops', email: 'jane@acme.example', roles: ['billing'], isPrimary: true }),
    );

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ data: CONTACT_ROW });
    expect(crudMocks.createContact.mock.calls[0]![1]).toMatchObject({
      orgId: ORG, name: 'Jane Ops', email: 'jane@acme.example', isPrimary: true,
    });
    expect(crudMocks.createContact.mock.calls[0]![2]).toMatchObject({ userId: 'u-1', destinationSource: 'technician' });
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(auditSpy.mock.calls[0]![1]).toMatchObject({
      orgId: ORG, action: 'contact.create', resourceType: 'contact', resourceId: CONTACT,
    });
  });

  it('passes the creator as the authority for the scheduled-report recipient rule', async () => {
    crudMocks.createContact.mockResolvedValue(CONTACT_ROW);
    const res = await makeApp().request(
      `/organizations/${ORG}/contacts`, json({ name: 'Jane Ops', email: 'jane@acme.example', isPrimary: true }),
    );
    expect(res.status).toBe(201);
    const actor = crudMocks.createContact.mock.calls[0]![2] as { reportRecipientAuthority?: { auth: unknown } };
    expect(actor.reportRecipientAuthority?.auth).toBe(authRef.current);
  });

  it('answers 403, and audits nothing, when the new contact would receive a scheduled report the caller may not add it to', async () => {
    crudMocks.createContact.mockRejectedValue(new ContactReceivesScheduledReportsError('adds_recipient'));
    const res = await makeApp().request(
      `/organizations/${ORG}/contacts`, json({ name: 'Jane Ops', email: 'jane@acme.example', isPrimary: true }),
    );
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('contact_receives_scheduled_reports');
    expect(auditSpy).not.toHaveBeenCalled();
  });

  it('400s a body with no identifying field', async () => {
    const res = await makeApp().request(`/organizations/${ORG}/contacts`, json({ title: 'Nobody' }));
    expect(res.status).toBe(400);
    expect(crudMocks.createContact).not.toHaveBeenCalled();
  });

  it('400s an unknown role', async () => {
    const res = await makeApp().request(
      `/organizations/${ORG}/contacts`, json({ name: 'Jane', roles: ['owner'] }),
    );
    expect(res.status).toBe(400);
    expect(crudMocks.createContact).not.toHaveBeenCalled();
  });

  it('maps a service validation refusal to 400, not 500', async () => {
    crudMocks.createContact.mockRejectedValue(
      new ContactValidationError('Site does not belong to this organization', 'site-not-in-org'),
    );
    const res = await makeApp().request(
      `/organizations/${ORG}/contacts`, json({ name: 'Jane', siteId: SITE }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'Site does not belong to this organization' });
    expect(auditSpy).not.toHaveBeenCalled();
  });

  it('404s for an organization the caller cannot reach', async () => {
    const res = await makeApp().request(`/organizations/${OTHER_ORG}/contacts`, json({ name: 'Jane' }));
    expect(res.status).toBe(404);
    expect(crudMocks.createContact).not.toHaveBeenCalled();
  });
});

describe('PATCH /contacts/:contactId', () => {
  it('updates the contact and audits the changed fields', async () => {
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: null });
    crudMocks.updateContact.mockResolvedValue({ ...CONTACT_ROW, title: 'CFO' });

    const res = await makeApp().request(`/contacts/${CONTACT}`, json({ title: 'CFO' }, 'PATCH'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ data: { title: 'CFO' } });
    expect(crudMocks.updateContact.mock.calls[0]!.slice(1, 4)).toEqual([CONTACT, ORG, { title: 'CFO' }]);
    expect(auditSpy.mock.calls[0]![1]).toMatchObject({
      orgId: ORG, action: 'contact.update', resourceType: 'contact', resourceId: CONTACT,
      details: { changedFields: ['title'] },
    });
  });

  it('404s a malformed contact id without touching the database', async () => {
    const res = await makeApp().request('/contacts/not-a-uuid', json({ title: 'CFO' }, 'PATCH'));
    expect(res.status).toBe(404);
    expect(crudMocks.findContactScope).not.toHaveBeenCalled();
  });

  it('404s when the contact does not exist', async () => {
    crudMocks.findContactScope.mockResolvedValue(null);
    const res = await makeApp().request(`/contacts/${CONTACT}`, json({ title: 'CFO' }, 'PATCH'));
    expect(res.status).toBe(404);
    expect(crudMocks.updateContact).not.toHaveBeenCalled();
  });

  it('404s when the contact belongs to an organization the caller cannot reach', async () => {
    crudMocks.findContactScope.mockResolvedValue({ orgId: OTHER_ORG, siteId: null });
    const res = await makeApp().request(`/contacts/${CONTACT}`, json({ title: 'CFO' }, 'PATCH'));
    expect(res.status).toBe(404);
    expect(crudMocks.updateContact).not.toHaveBeenCalled();
    expect(auditSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['no-identifier', 'A contact needs at least one of name, email, phone, or mobile'],
    ['site-not-in-org', 'Site does not belong to this organization'],
  ] as const)('maps a %s service refusal to 400, not 500', async (code, message) => {
    // The POST side had this cover; PATCH did not, though it reaches the same
    // two refusals — `site-not-in-org` on a move onto a foreign site, and
    // `no-identifier` when the MERGED row would have no identifying field
    // (including the 23514 a concurrent patch turns into that same refusal).
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: null });
    crudMocks.updateContact.mockRejectedValue(new ContactValidationError(message, code));

    const res = await makeApp().request(`/contacts/${CONTACT}`, json({ name: null, email: null }, 'PATCH'));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: message, code });
    // A refused patch changed nothing, so it must leave no audit trail either.
    expect(auditSpy).not.toHaveBeenCalled();
  });

  it('passes the editor as the authority for the scheduled-report recipient rule', async () => {
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: null });
    crudMocks.updateContact.mockResolvedValue({ ...CONTACT_ROW, email: 'new@example.test' });

    const res = await makeApp().request(`/contacts/${CONTACT}`, json({ email: 'new@example.test' }, 'PATCH'));
    expect(res.status).toBe(200);
    const actor = crudMocks.updateContact.mock.calls[0]![4] as { reportRecipientAuthority?: { auth: unknown } };
    expect(actor.reportRecipientAuthority?.auth).toBe(authRef.current);
  });

  it('answers 403 with the cause and what to do when the contact receives scheduled reports', async () => {
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: null });
    crudMocks.updateContact.mockRejectedValue(new ContactReceivesScheduledReportsError());

    const res = await makeApp().request(`/contacts/${CONTACT}`, json({ email: 'elsewhere@example.test' }, 'PATCH'));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('contact_receives_scheduled_reports');
    expect(body.error).toMatch(/receives scheduled reports/);
    expect(auditSpy).not.toHaveBeenCalled();
  });

  it('400s an empty patch', async () => {
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: null });
    const res = await makeApp().request(`/contacts/${CONTACT}`, json({}, 'PATCH'));
    expect(res.status).toBe(400);
    expect(crudMocks.updateContact).not.toHaveBeenCalled();
  });
});

describe('DELETE /contacts/:contactId', () => {
  it('deletes the contact and audits it', async () => {
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: null });
    crudMocks.deleteContact.mockResolvedValue(CONTACT_ROW);

    const res = await makeApp().request(`/contacts/${CONTACT}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(auditSpy.mock.calls[0]![1]).toMatchObject({
      orgId: ORG, action: 'contact.delete', resourceType: 'contact',
      resourceId: CONTACT, resourceName: 'Jane Ops',
    });
  });

  it('404s and audits nothing when the contact is already gone', async () => {
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: null });
    crudMocks.deleteContact.mockResolvedValue(null);
    const res = await makeApp().request(`/contacts/${CONTACT}`, { method: 'DELETE' });
    expect(res.status).toBe(404);
    expect(auditSpy).not.toHaveBeenCalled();
  });
});

describe('POST /contacts/import/preview', () => {
  it('annotates the rows without writing', async () => {
    importMocks.previewContactImport.mockResolvedValue([{ index: 0, annotation: 'create' }]);
    const res = await makeApp().request(
      '/contacts/import/preview', json({ rows: [{ organizationId: ORG, name: 'Jane' }] }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rows: [{ index: 0, annotation: 'create' }] });
    // The importer writes in a system DB context, so the caller's own org
    // allowlist has to travel with the request or nothing bounds the writes.
    expect(importMocks.previewContactImport.mock.calls[0]![1]).toEqual({
      partnerId: PARTNER, accessibleOrgIds: [ORG], allowedSiteIds: null,
    });
  });

  it('rejects a batch over the 1000-row cap', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => ({ organizationId: ORG, name: `Person ${i}` }));
    const res = await makeApp().request('/contacts/import/preview', json({ rows }));
    expect(res.status).toBe(400);
    expect(importMocks.previewContactImport).not.toHaveBeenCalled();
  });

  it('accepts a batch at exactly the cap', async () => {
    importMocks.previewContactImport.mockResolvedValue([]);
    const rows = Array.from({ length: 1000 }, (_, i) => ({ organizationId: ORG, name: `Person ${i}` }));
    const res = await makeApp().request('/contacts/import/preview', json({ rows }));
    expect(res.status).toBe(200);
  });

  it('rejects an import row with no identifying field', async () => {
    const res = await makeApp().request(
      '/contacts/import/preview', json({ rows: [{ organizationId: ORG, title: 'Nobody' }] }),
    );
    expect(res.status).toBe(400);
  });

  it('admits an organization-scoped token, bounded to its own org', async () => {
    // Spec S4 gates these on all three scopes. Admitting org scope is safe
    // because accessibleOrgIds is that one org, which is what bounds the
    // system-context writes.
    setAuth({ scope: 'organization', orgId: ORG, accessibleOrgIds: [ORG] });
    importMocks.previewContactImport.mockResolvedValue([]);
    const res = await makeApp().request(
      '/contacts/import/preview', json({ rows: [{ organizationId: ORG, name: 'Jane' }] }),
    );
    expect(res.status).toBe(200);
    expect(importMocks.previewContactImport.mock.calls[0]![1]).toEqual({
      partnerId: PARTNER, accessibleOrgIds: [ORG], allowedSiteIds: null,
    });
  });

  it('403s an organization-scoped token trying to redirect the import to another partner', async () => {
    setAuth({ scope: 'organization', orgId: ORG, accessibleOrgIds: [ORG] });
    const res = await makeApp().request('/contacts/import/preview', json({
      partnerId: 'bbbbbbbb-1111-4111-8111-111111111111',
      rows: [{ organizationId: ORG, name: 'Jane' }],
    }));
    expect(res.status).toBe(403);
    expect(importMocks.previewContactImport).not.toHaveBeenCalled();
  });
});

describe('POST /contacts/import', () => {
  const summary = {
    imported: [{ index: 0, organizationId: ORG, contactId: CONTACT, name: 'Jane Ops', createdLink: false }],
    updated: [],
    skipped: [],
    errors: [{ index: 1, error: 'No organization named "Nowhere"', code: 'org-not-found' }],
  };

  it('returns HTTP 200 with the four-bucket summary even when rows failed', async () => {
    importMocks.commitContactImport.mockResolvedValue(summary);
    const res = await makeApp().request('/contacts/import', json({
      rows: [{ organizationId: ORG, name: 'Jane Ops' }, { organization: 'Nowhere', name: 'Nobody' }],
    }));

    // runAction treats a `success: false` body as a hard failure, so a partial
    // import must never report one.
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual(summary);
    expect(body).not.toHaveProperty('success');
  });

  it('audits every contact the commit created or updated', async () => {
    importMocks.commitContactImport.mockResolvedValue({
      imported: [{ index: 0, organizationId: ORG, contactId: CONTACT, name: 'Jane Ops', createdLink: true }],
      updated: [{ index: 1, organizationId: ORG, contactId: CONTACT, name: 'Sam Site', createdLink: false }],
      skipped: [{ index: 2, organizationId: ORG, contactId: CONTACT, reason: 'already_linked' }],
      errors: [],
    });
    await makeApp().request('/contacts/import', json({
      rows: [
        { organizationId: ORG, name: 'Jane Ops' },
        { organizationId: ORG, name: 'Sam Site' },
        { organizationId: ORG, name: 'Skipped' },
      ],
    }));

    const actions = auditSpy.mock.calls.map((call) => (call[1] as { action: string }).action);
    expect(actions).toEqual(['contact.create', 'contact.update']);
    expect(auditSpy.mock.calls[0]![1]).toMatchObject({
      orgId: ORG, resourceType: 'contact', resourceId: CONTACT,
      // `createdLink` travels too: it is the only field saying whether the
      // import ALSO created the organization link, which is a second write.
      details: { source: 'contact_import', createdLink: true },
    });
    expect((auditSpy.mock.calls[1]![1] as { details: Record<string, unknown> }).details)
      .toMatchObject({ source: 'contact_import', createdLink: false });
  });

  it('passes the actor and the caller org reach through to the service', async () => {
    importMocks.commitContactImport.mockResolvedValue({ imported: [], updated: [], skipped: [], errors: [] });
    await makeApp().request('/contacts/import', json({ rows: [{ organizationId: ORG, name: 'Jane' }] }));
    expect(importMocks.commitContactImport.mock.calls[0]![1]).toEqual({
      partnerId: PARTNER, accessibleOrgIds: [ORG], allowedSiteIds: null,
    });
    expect(importMocks.commitContactImport.mock.calls[0]![2]).toMatchObject({ userId: 'u-1', destinationSource: 'technician' });
    // The importing user, for the scheduled-report recipient rule.
    const actor = importMocks.commitContactImport.mock.calls[0]![2] as { reportRecipientAuthority?: { auth: unknown } };
    expect(actor.reportRecipientAuthority?.auth).toBe(authRef.current);
  });

  it.each([
    ['update', 'update'],
    [undefined, 'skip'],
  ] as const)('passes mode %s through to the service as %s', async (sent, expected) => {
    // `mode: 'update'` is what lets an acknowledged match OVERWRITE an existing
    // contact's fields rather than skipping it, so a route that dropped the
    // option would silently downgrade every update-mode import to a no-op the
    // caller reads as success. Default mirrors the org importer's
    // commitOrgImportSchema (routes/orgs.ts:1697): skip.
    importMocks.commitContactImport.mockResolvedValue({ imported: [], updated: [], skipped: [], errors: [] });
    const res = await makeApp().request('/contacts/import', json({
      rows: [{ organizationId: ORG, name: 'Jane' }],
      ...(sent === undefined ? {} : { mode: sent }),
    }));
    expect(res.status).toBe(200);
    expect(importMocks.commitContactImport.mock.calls[0]![3]).toEqual({ mode: expected });
  });

  it('rejects a batch over the 1000-row cap', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => ({ organizationId: ORG, name: `Person ${i}` }));
    const res = await makeApp().request('/contacts/import', json({ rows }));
    expect(res.status).toBe(400);
    expect(importMocks.commitContactImport).not.toHaveBeenCalled();
  });

  it('400s a fuzzy acknowledgement that names no contact', async () => {
    // An `email-match`/`name-match` acknowledgement without expectedContactId
    // says "yes, apply this match" without saying to WHOM — so a match that
    // moved between preview and commit would be applied to a stranger.
    for (const expectedAnnotation of ['email-match', 'name-match']) {
      const res = await makeApp().request('/contacts/import', json({
        rows: [{ organizationId: ORG, name: 'Jane', expectedAnnotation }],
      }));
      expect(res.status).toBe(400);
    }
    expect(importMocks.commitContactImport).not.toHaveBeenCalled();
  });

  it('accepts a pinned fuzzy acknowledgement, and an unpinned `create` one', async () => {
    importMocks.commitContactImport.mockResolvedValue({ imported: [], updated: [], skipped: [], errors: [] });
    const pinned = await makeApp().request('/contacts/import', json({
      rows: [{ organizationId: ORG, name: 'Jane', expectedAnnotation: 'email-match', expectedContactId: CONTACT }],
    }));
    expect(pinned.status).toBe(200);

    const created = await makeApp().request('/contacts/import', json({
      rows: [{ organizationId: ORG, name: 'Jane', expectedAnnotation: 'create' }],
    }));
    expect(created.status).toBe(200);
  });

  it('400s a system-scope caller with no partner to resolve names within', async () => {
    setAuth({ scope: 'system', partnerId: null, accessibleOrgIds: null, canAccessOrg: () => true });
    const res = await makeApp().request('/contacts/import', json({ rows: [{ organizationId: ORG, name: 'Jane' }] }));
    expect(res.status).toBe(400);
    expect(importMocks.commitContactImport).not.toHaveBeenCalled();
  });

  it('hands the service the caller reach verbatim, for an org-scoped token', async () => {
    // What the ROUTE owns is the context it builds; the filtering itself is the
    // service's, and is covered against a mocked driver in
    // services/contacts/import.test.ts and against a real one in
    // contactImport.integration.test.ts. A route test that re-implements the
    // filter inside its own mock proves nothing: deleting the production filter
    // would leave it green.
    setAuth({
      scope: 'organization', orgId: ORG, accessibleOrgIds: [ORG],
      allowedSiteIds: [SITE], canAccessSite: (id) => id === SITE,
    });
    importMocks.commitContactImport.mockResolvedValue({ imported: [], updated: [], skipped: [], errors: [] });

    await makeApp().request('/contacts/import', json({
      rows: [{ organizationId: OTHER_ORG, name: 'Mallory' }, { organizationId: ORG, name: 'Jane' }],
    }));

    // Both bounds travel, unmodified: the route neither widens nor pre-filters.
    expect(importMocks.commitContactImport.mock.calls[0]![1]).toEqual({
      partnerId: PARTNER, accessibleOrgIds: [ORG], allowedSiteIds: [SITE],
    });
    // And the rows are passed through untouched, so the service sees the
    // cross-org row and is the one that refuses it.
    expect(importMocks.commitContactImport.mock.calls[0]![0]).toEqual([
      { organizationId: OTHER_ORG, name: 'Mallory' },
      { organizationId: ORG, name: 'Jane' },
    ]);
  });

  it('403s a partner caller asking to import into a different partner', async () => {
    const res = await makeApp().request('/contacts/import', json({
      partnerId: 'bbbbbbbb-1111-4111-8111-111111111111',
      rows: [{ organizationId: ORG, name: 'Jane' }],
    }));
    expect(res.status).toBe(403);
    expect(importMocks.commitContactImport).not.toHaveBeenCalled();
  });
});

describe('W03 confirm a contact as a requester (#4176)', () => {
  const C2 = '44444444-4444-4444-8444-444444444444';
  const C3 = '55555555-5555-4555-8555-555555555555';
  const result = (confirmed: string[]) => ({
    confirmed, alreadyConfirmed: [], notFound: [],
    confirmedContacts: confirmed.map((id) => ({ id, name: 'Jane', createdVia: 'email' })),
  });

  it('confirms one contact, audits it, and returns the three lists', async () => {
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: null });
    confirmMocks.confirmContactsAsRequester.mockResolvedValue(result([CONTACT]));
    const res = await makeApp().request(`/contacts/${CONTACT}/confirm-requester`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { confirmed: [CONTACT], alreadyConfirmed: [], notFound: [] } });
    expect(confirmMocks.confirmContactsAsRequester.mock.calls[0]!.slice(1)).toEqual([{ orgId: ORG, contactIds: [CONTACT] }, { userId: 'u-1' }]);
    expect(auditSpy.mock.calls[0]![1]).toMatchObject({
      orgId: ORG, action: 'contact.requester_confirmed', resourceId: CONTACT, details: { contactId: CONTACT, createdVia: 'email' },
    });
  });

  it.each([
    ['without organizations:write', () => { gateState.granted = false; }],
    ['without MFA', () => { gateState.mfaSatisfied = false; }],
    ['through an API key', () => setAuth({ principal: { kind: 'api_key' } })],
    ['through an MCP token', () => setAuth({ principal: { kind: 'mcp_oauth' } })],
  ])('confirm-requester is refused %s', async (_n, arrange) => {
    arrange();
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: null });
    const one = await makeApp().request(`/contacts/${CONTACT}/confirm-requester`, { method: 'POST' });
    const bulk = await makeApp().request(`/organizations/${ORG}/contacts/confirm-requester`, json({ contactIds: [CONTACT] }));
    expect(one.status).toBe(403);
    expect(bulk.status).toBe(403);
    expect(confirmMocks.confirmContactsAsRequester).not.toHaveBeenCalled();
  });

  it('a site-restricted caller cannot confirm a contact on a site they cannot reach', async () => {
    setAuth({ allowedSiteIds: [SITE], canAccessSite: (s) => s === SITE });
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: BARRED_SITE });
    const one = await makeApp().request(`/contacts/${CONTACT}/confirm-requester`, { method: 'POST' });
    expect(one.status).toBe(404);

    confirmMocks.loadContactSites.mockResolvedValue([
      { id: CONTACT, siteId: SITE }, { id: C2, siteId: BARRED_SITE }, { id: C3, siteId: null },
    ]);
    confirmMocks.confirmContactsAsRequester.mockResolvedValue(result([CONTACT, C3]));
    const bulk = await makeApp().request(`/organizations/${ORG}/contacts/confirm-requester`, json({ contactIds: [CONTACT, C2, C3] }));
    expect(bulk.status).toBe(200);
    expect(confirmMocks.confirmContactsAsRequester.mock.calls[0]![1]).toEqual({ orgId: ORG, contactIds: [CONTACT, C3] });
    expect((await bulk.json()).data.notFound).toEqual([C2]);
  });

  it('a confirm that confirmed nothing (the contact vanished, or none reachable) is a 404, not a 200', async () => {
    crudMocks.findContactScope.mockResolvedValue({ orgId: ORG, siteId: null });
    confirmMocks.confirmContactsAsRequester.mockResolvedValue({ confirmed: [], alreadyConfirmed: [], notFound: [CONTACT], confirmedContacts: [] });
    expect((await makeApp().request(`/contacts/${CONTACT}/confirm-requester`, { method: 'POST' })).status).toBe(404);
    confirmMocks.loadContactSites.mockResolvedValue([]);
    expect((await makeApp().request(`/organizations/${ORG}/contacts/confirm-requester`, json({ contactIds: [CONTACT] }))).status).toBe(404);
  });

  it('the bulk body takes 1..100 guids and nothing else', async () => {
    expect((await makeApp().request(`/organizations/${ORG}/contacts/confirm-requester`, json({ contactIds: [] }))).status).toBe(400);
    expect((await makeApp().request(`/organizations/${ORG}/contacts/confirm-requester`, json({ contactIds: ['x'] }))).status).toBe(400);
    expect((await makeApp().request(`/organizations/${ORG}/contacts/confirm-requester`, json({ contactIds: [CONTACT], extra: 1 }))).status).toBe(400);
    expect(confirmMocks.confirmContactsAsRequester).not.toHaveBeenCalled();
  });
});

describe('the partner\'s Quick Support org', () => {
  it('refuses to create a contact in it', async () => {
    vi.mocked(managedOrgRefusal).mockResolvedValueOnce(QUICK_SUPPORT_REFUSAL);
    const res = await makeApp().request(`/organizations/${ORG}/contacts`, json({ name: 'Jane Ops' }));
    expect(res.status).toBe(409);
    expect(managedOrgRefusal).toHaveBeenCalledWith(ORG);
    expect(crudMocks.createContact).not.toHaveBeenCalled();
  });
});
