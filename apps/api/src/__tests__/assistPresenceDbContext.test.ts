import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCurrentDbAccessContext } from '../db';
import { devices, helperPrincipalTokens, users } from '../db/schema';
import * as auth from '../middleware/auth';
import { helperRoutes } from '../routes/helper';
import { ticketsRoutes } from '../routes/tickets';
import * as thread from '../services/assistRequests/thread';
import * as credentialLookupSourceLimit from '../services/credentialLookupSourceLimit';
import * as helperSettings from '../services/helperSettings';
import * as jwt from '../services/jwt';
import * as permissions from '../services/permissions';
import * as redis from '../services/redis';
import * as tenantStatus from '../services/tenantStatus';
import * as tokenRevocation from '../services/tokenRevocation';

// The driver supplies rows while the real DB helpers establish and exit their async contexts.
const { rows, driver } = vi.hoisted(() => {
  const rows = new Map<unknown, unknown[]>();
  const driver = {
    execute: async () => [],
    transaction: <T>(run: (tx: unknown) => Promise<T>): Promise<T> => run(driver),
    select: () => ({
      from(table: unknown) {
        return {
          innerJoin() { return this; },
          where() { return this; },
          limit: async () => rows.get(table) ?? [],
        };
      },
    }),
  };
  return { rows, driver };
});

vi.mock('drizzle-orm/postgres-js', () => ({ drizzle: () => driver }));

const app = new Hono().route('/api/v1/helper', helperRoutes).route('/api/v1/tickets', ticketsRoutes);
const id = crypto.randomUUID();

afterEach(() => {
  rows.clear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('Assist presence handler database context', () => {
  it('enters the mounted helper thread handler before opening its database context', async () => {
    vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'on');
    vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'on');
    vi.spyOn(redis, 'getRedis').mockReturnValue(null);
    // Without Redis the Helper source budget fails closed; this case is about the handler behind it.
    vi.spyOn(credentialLookupSourceLimit, 'enforceCredentialLookupSourceLimit').mockResolvedValue(null);
    vi.spyOn(tenantStatus, 'getAgentTenantState').mockResolvedValue('active');
    vi.spyOn(helperSettings, 'buildHelperConfigUpdate').mockResolvedValue({
      enabled: true, showRequestSupport: true, showDeviceInfo: true, showOpenPortal: true,
    });
    const binding = { agentId: 'agent', orgId: crypto.randomUUID(), ownershipEpoch: 1 };
    const deviceId = crypto.randomUUID();
    rows.set(helperPrincipalTokens, [{ ...binding, deviceId, id: crypto.randomUUID(),
      principalKey: 'win:S-1-5-21-101', principalKind: 'windows_sid' }]);
    rows.set(devices, [{ ...binding, id: deviceId, partnerId: crypto.randomUUID(), status: 'online' }]);
    const read = vi.spyOn(thread, 'getAssistRequestThread').mockImplementation(async () => {
      expect(getCurrentDbAccessContext()).toBeUndefined();
      return null;
    });

    const response = await app.request(`/api/v1/helper/requests/${id}`, {
      headers: { Authorization: 'Bearer brz_p_' + 'a'.repeat(64) },
    });
    expect(read).toHaveBeenCalledOnce();
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Request not found' });
  });

  it.each(['PUT', 'DELETE'])('enters the mounted ticket presence %s handler before opening its database context', async method => {
    const userId = crypto.randomUUID();
    const email = 'pat@example.test';
    rows.set(users, [{ id: userId, email, name: 'Pat', status: 'active', isPlatformAdmin: true,
      partnerId: null, mfaEnabled: true, authEpoch: 1, mfaEpoch: 1 }]);
    vi.spyOn(jwt, 'verifyToken').mockResolvedValue({ sub: userId, email, scope: 'system', type: 'access',
      roleId: null, partnerId: null, orgId: null, mfa: true, aep: 1, mep: 1, sid: crypto.randomUUID() });
    vi.spyOn(tokenRevocation, 'isUserTokenRevoked').mockResolvedValue(false);
    vi.spyOn(permissions, 'getUserPermissions').mockResolvedValue({ scope: 'system', roleId: 'admin',
      partnerId: null, orgId: null, permissions: [{ resource: 'tickets', action: 'write' }] });
    const scopedRead = auth.withAuthDbAccessContext;
    const entry = vi.spyOn(auth, 'withAuthDbAccessContext').mockImplementation((caller, read) => {
      expect(getCurrentDbAccessContext()).toBeUndefined();
      return scopedRead(caller, read);
    });

    const response = await app.request(`/api/v1/tickets/${id}/assist-presence`, {
      method, headers: { Authorization: 'Bearer session' },
    });
    expect(entry).toHaveBeenCalledOnce();
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: 'not_found' });
  });
});
