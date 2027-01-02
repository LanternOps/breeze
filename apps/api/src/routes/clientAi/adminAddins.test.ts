import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const { env, granted, partnerRows } = vi.hoisted(() => ({
  env: { CLIENT_AI_ENTRA_CLIENT_ID: '00000000-aaaa-bbbb-cccc-000000000001' },
  granted: new Set<string>(),
  partnerRows: [] as Array<{ aiForOfficeEnabled: boolean }>,
}));

vi.mock('../../middleware/auth', async (original) => ({
  ...(await original<typeof import('../../middleware/auth')>()),
  authMiddleware: vi.fn((c: any, next: any) => {
    if (!c.req.header('authorization')) return c.json({ error: 'Unauthorized' }, 401);
    c.set('auth', { scope: 'partner', partnerId: 'f0f0f0f0-1111-4222-8333-444455556666', orgId: null, accessibleOrgIds: [], user: { id: 'u1' } });
    return next();
  }),
  requirePermission: vi.fn((resource: string, action: string) => (c: any, next: any) => (
    granted.has(`${resource}:${action}`) ? next() : c.json({ error: 'Permission denied' }, 403)
  )),
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
}));
vi.mock('../../config/env', async (original) => {
  const actual = await original<typeof import('../../config/env')>();
  return { ...actual, get CLIENT_AI_ENTRA_CLIENT_ID() { return env.CLIENT_AI_ENTRA_CLIENT_ID; } };
});
vi.mock('../../db/partnerAxisRead', () => ({ readWithPartnerAxisVisibility: vi.fn(async () => partnerRows) }));

// Through the admin group, so its own gates are the ones under test.
import { clientAiAdminRoutes } from './admin';

const app = new Hono().route('/client-ai/admin', clientAiAdminRoutes);
const get = (headers: Record<string, string> = { Authorization: 'Bearer token' }) =>
  app.request('/client-ai/admin/addin-manifests', { headers });

describe('GET /client-ai/admin/addin-manifests', () => {
  beforeEach(() => {
    env.CLIENT_AI_ENTRA_CLIENT_ID = '00000000-aaaa-bbbb-cccc-000000000001';
    granted.clear();
    granted.add('organizations:read');
    partnerRows.splice(0, partnerRows.length, { aiForOfficeEnabled: true });
    vi.stubEnv('CLIENT_AI_ADDIN_URLS', 'excel=https://excel.example.com,word=https://word.example.com');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('answers with the file of each program, and null where no address is set', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: [
        { app: 'excel', url: 'https://excel.example.com/manifest.xml' },
        { app: 'word', url: 'https://word.example.com/manifest.xml' },
        { app: 'powerpoint', url: null },
        { app: 'outlook', url: null },
      ],
    });
  });

  it('asks for a sign-in', async () => {
    expect((await get({})).status).toBe(401);
  });

  it('refuses who may not read organizations', async () => {
    granted.clear();
    const res = await get();
    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).not.toContain('example.com');
  });

  it('is not there where the feature is off for the server or for the partner', async () => {
    partnerRows[0]!.aiForOfficeEnabled = false;
    expect((await get()).status).toBe(404);
    partnerRows[0]!.aiForOfficeEnabled = true;
    env.CLIENT_AI_ENTRA_CLIENT_ID = '';
    expect((await get()).status).toBe(404);
  });
});
