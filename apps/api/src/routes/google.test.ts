import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// --- mutable mock state, set per-test ---
let selectRows: unknown[] = [];
let insertRows: unknown[] = [];
const insertCalls: Array<Record<string, unknown>> = [];
let deleteRows: unknown[] = [];
let parseThrows = false;
let dirGetThrows = false;

const { authOverrides } = vi.hoisted(() => ({ authOverrides: { current: null as Record<string, unknown> | null } }));

// The Breeze-managed org refusal is classified elsewhere (protectedOrg.test.ts); an ordinary org here.
vi.mock('../services/unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));
vi.mock('../config/env', () => ({ GOOGLE_WORKSPACE_ENABLED: true }));
vi.mock('../services/permissions', () => ({
  PERMISSIONS: {
    ORGS_READ: { resource: 'organizations', action: 'read' },
    ORGS_WRITE: { resource: 'organizations', action: 'write' },
  },
}));
// `allowedSiteIds` is left UNDEFINED by default (an unrestricted caller);
// the site-ceiling suite sets it per-test. Hoisted ref, not a module const —
// vi.mock factories are hoisted above module initialisation.
vi.mock('../middleware/auth', () => ({
  withAuthDbAccessContext: vi.fn(async (_auth, fn) => fn()),
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      scope: 'organization', orgId: 'org-1', user: { id: 'user-1' },
      ...(authOverrides.current ?? {}),
    });
    return next();
  }),
  requirePermission: vi.fn(() => (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
}));
vi.mock('../db/schema/google', () => ({ googleWorkspaceConnections: { orgId: 'org_id' } }));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/secretCrypto', () => ({ encryptSecret: vi.fn(() => 'ENCRYPTED-KEY') }));
vi.mock('./c2c/helpers', () => ({ resolveScopedOrgId: vi.fn(() => 'org-1') }));
vi.mock('../services/googleClient', () => ({
  parseServiceAccountKey: vi.fn(() => {
    if (parseThrows) throw new Error('not valid JSON');
    return { client_email: 'sa@proj.iam.gserviceaccount.com', private_key: 'k' };
  }),
  getDirectoryClient: vi.fn(() => ({
    users: { get: vi.fn(async () => { if (dirGetThrows) throw new Error('domain-wide delegation not authorized'); return { data: {} }; }) },
  })),
  normalizeGoogleError: vi.fn((e: any) => ({ code: 'google_error', message: e?.message ?? String(e) })),
}));
vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(async () => selectRows) })) })) })),
    insert: vi.fn(() => ({ values: vi.fn((v: unknown) => { insertCalls.push({ values: v }); return { onConflictDoUpdate: vi.fn((c: unknown) => { insertCalls.push({ conflict: c }); return { returning: vi.fn(async () => insertRows) }; }) }; }) })),
    delete: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn(async () => deleteRows) })) })),
  },
}));

import { googleRoutes } from './google';
import { authMiddleware } from '../middleware/auth';
import { encryptSecret } from '../services/secretCrypto';
import { db } from '../db';
import { getDirectoryClient } from '../services/googleClient';
import { SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';

function app() {
  const a = new Hono();
  a.use('*', authMiddleware as any);
  a.route('/google', googleRoutes);
  return a;
}

const storedRow = {
  id: 'conn-1', orgId: 'org-1', customerDomain: 'example.com', adminEmail: 'admin@example.com',
  serviceAccountEmail: 'sa@proj.iam.gserviceaccount.com', serviceAccountKey: 'ENCRYPTED-KEY',
  status: 'active', createdBy: 'user-1', lastVerifiedAt: new Date('2026-06-01T00:00:00Z'),
  createdAt: new Date('2026-06-01T00:00:00Z'), updatedAt: new Date('2026-06-01T00:00:00Z'),
};
const validBody = { customerDomain: 'example.com', adminEmail: 'admin@example.com', serviceAccountKey: '{"type":"service_account"}' };

beforeEach(() => {
  vi.clearAllMocks();
  authOverrides.current = null;
  selectRows = []; insertRows = []; deleteRows = [];
  parseThrows = false; dirGetThrows = false;
});

describe('google connection routes', () => {
  it('GET /connection with no row → connected:false', async () => {
    const res = await app().request('/google/connection');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ connected: false });
  });

  it('GET /connection with a row → connected:true and NEVER returns the service-account key', async () => {
    selectRows = [storedRow];
    const res = await app().request('/google/connection');
    const body = await res.json();
    expect(body.connected).toBe(true);
    expect(body.customerDomain).toBe('example.com');
    expect(body.serviceAccountEmail).toBe('sa@proj.iam.gserviceaccount.com');
    expect(body).not.toHaveProperty('serviceAccountKey');
    expect(JSON.stringify(body)).not.toContain('ENCRYPTED-KEY');
  });

  it('GET /connection returns the result of the last regular check', async () => {
    selectRows = [{ ...storedRow, lastProbeStatus: 'failed', lastProbeError: 'Delegation was removed', lastProbeAt: new Date('2026-11-02T10:00:00.000Z') }];
    const body = await (await app().request('/google/connection')).json();
    expect(body).toMatchObject({
      connected: true,
      lastProbeStatus: 'failed',
      lastProbeError: 'Delegation was removed',
      lastProbeAt: '2026-11-02T10:00:00.000Z',
    });
  });

  it('POST /connection verifies via a live Directory call, encrypts the key, returns 201 without the key', async () => {
    insertRows = [storedRow];
    const res = await app().request('/google/connection', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(validBody),
    });
    expect(res.status).toBe(201);
    expect(encryptSecret).toHaveBeenCalledWith('{"type":"service_account"}');
    const body = await res.json();
    expect(body.connected).toBe(true);
    expect(JSON.stringify(body)).not.toContain('service_account');
    expect(JSON.stringify(body)).not.toContain('ENCRYPTED-KEY');
  });

  it('POST /connection resets the connection-health probe result: the save itself verified it (W4)', async () => {
    insertCalls.length = 0;
    insertRows = [storedRow];
    const res = await app().request('/google/connection', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(validBody),
    });
    expect(res.status).toBe(201);
    const values = insertCalls.find((c) => 'values' in c)!.values as Record<string, unknown>;
    const conflict = insertCalls.find((c) => 'conflict' in c)!.conflict as { set: Record<string, unknown> };
    for (const written of [values, conflict.set]) {
      expect(written).toMatchObject({ lastProbeStatus: 'ok', lastProbeError: null });
      expect(written.lastProbeAt).toBeInstanceOf(Date);
    }
  });

  it('POST /connection returns 400 with a hint when the live Directory verify fails (bad DWD)', async () => {
    dirGetThrows = true;
    const res = await app().request('/google/connection', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(validBody),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.hint).toBeTruthy();
    expect(encryptSecret).not.toHaveBeenCalled();
  });

  it('POST /connection returns 400 when the service-account key is malformed', async () => {
    parseThrows = true;
    const res = await app().request('/google/connection', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(validBody),
    });
    expect(res.status).toBe(400);
    expect(encryptSecret).not.toHaveBeenCalled();
  });

  it('POST /connection rejects a missing service-account key (zod) with 400', async () => {
    const res = await app().request('/google/connection', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ customerDomain: 'example.com', adminEmail: 'admin@example.com' }),
    });
    expect(res.status).toBe(400);
  });

  it('DELETE /connection → connected:false', async () => {
    deleteRows = [storedRow];
    const res = await app().request('/google/connection', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ connected: false });
  });

  // Regression: the route module itself must attach authMiddleware. index.ts
  // does NOT apply a global auth middleware to the /api/v1 group, so a route
  // that forgets `.use('*', authMiddleware)` reaches requirePermission with no
  // auth context and 401s every authenticated request. Mount the router WITHOUT
  // the harness auth and assert the router invoked authMiddleware on its own.
  it('attaches authMiddleware itself (regression: 401 for all callers when missing)', async () => {
    const bare = new Hono();
    bare.route('/google', googleRoutes);
    await bare.request('/google/connection');
    expect(authMiddleware).toHaveBeenCalled();
  });
});

/**
 * A Google Workspace connection IS the org's whole Workspace customer: the
 * domain-wide-delegation service account behind every mutating google_* tool.
 * Same org-wide governance class as the M365 connection — `organizations:write`
 * + MFA alone let a site-restricted technician rewire or sever it.
 */
describe('google connection routes — org-wide governance site ceiling', () => {
  it('POST /connection is 403 for a site-restricted caller, before the key is parsed', async () => {
    authOverrides.current = { allowedSiteIds: ['site-1'] };
    const res = await app().request('/google/connection', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(validBody),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    expect(getDirectoryClient).not.toHaveBeenCalled();
    expect(encryptSecret).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('POST /connection is 403 when the ceiling is the EMPTY site list', async () => {
    authOverrides.current = { allowedSiteIds: [] };
    const res = await app().request('/google/connection', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(validBody),
    });
    expect(res.status).toBe(403);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('DELETE /connection is 403 for a site-restricted caller, with no delete issued', async () => {
    authOverrides.current = { allowedSiteIds: ['site-1'] };
    const res = await app().request('/google/connection', { method: 'DELETE' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('leaves the UNRESTRICTED write paths unchanged', async () => {
    insertRows = [storedRow];
    const created = await app().request('/google/connection', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(validBody),
    });
    expect(created.status).toBe(201);

    deleteRows = [storedRow];
    const removed = await app().request('/google/connection', { method: 'DELETE' });
    expect(removed.status).toBe(200);
  });

  it('does NOT gate the read surface', async () => {
    authOverrides.current = { allowedSiteIds: ['site-1'] };
    const res = await app().request('/google/connection');
    expect(res.status).toBe(200);
  });
});
