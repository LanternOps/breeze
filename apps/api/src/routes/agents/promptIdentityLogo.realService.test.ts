import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { png } from '../../__tests__/helpers/syntheticLogos';

/**
 * The logo route against the REAL services/promptIdentity and
 * services/promptIdentityLogo (#10314 review). Only the edges are faked:
 *
 * - a DB whose reads answer by the id in the WHERE clause, holding two
 *   partners, each with one org and one logo (data: URLs, so nothing dials out);
 * - Redis as an in-memory map (both the device cache and the logo cache);
 * - the agent context, as agentAuthMiddleware would set it.
 *
 * Nothing here knows the cross-partner rule; the route and the services must
 * enforce it themselves.
 */
const A_BYTES = png(32, 32);
const B_BYTES = png(48, 48);
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const dataUrl = (b: Uint8Array) => `data:image/png;base64,${Buffer.from(b).toString('base64')}`;

const h = vi.hoisted(() => ({
  rows: {} as Record<string, Record<string, Record<string, unknown>>>,
  redis: new Map<string, string>(),
  safeFetch: vi.fn(),
}));

vi.mock('../../db', async () => {
  const { getTableName } = await import('drizzle-orm');
  const { renderSql } = await import('../../__tests__/helpers/tableKeyedDb');
  const select = (fields: Record<string, unknown>) => {
    let table = '';
    let id: unknown;
    const chain: Record<string, unknown> = {};
    chain.from = (t: Parameters<typeof getTableName>[0]) => { table = getTableName(t); return chain; };
    chain.where = (w: unknown) => { id = renderSql(w).params[0]; return chain; };
    chain.limit = () => chain;
    chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve().then(() => {
        const row = h.rows[table]?.[String(id)];
        if (!row) return [];
        return [Object.fromEntries(Object.keys(fields).map((k) => [k, row[k] ?? null]))];
      }).then(resolve, reject);
    return chain;
  };
  return {
    db: {
      select,
      execute: async (query: unknown) => {
        if (!renderSql(query).sql.includes('FROM business_calendars c')) throw new Error('Unexpected SQL');
        return []; // These partners have no default support calendar.
      },
    },
    withDbTransaction: async (fn: () => unknown) => fn(),
    runOutsideDbContext: async (fn: () => unknown) => fn(),
    withSystemDbAccessContext: async (fn: () => unknown) => fn(),
  };
});
vi.mock('../../db/partnerAxisRead', () => ({ readWithPartnerAxisVisibility: async (fn: () => unknown) => fn() }));
vi.mock('../../services/redis', () => ({
  getRedis: () => ({
    get: async (k: string) => h.redis.get(k) ?? null,
    set: async (k: string, v: string) => { h.redis.set(k, v); return 'OK'; },
  }),
}));
vi.mock('../../services/urlSafety', () => ({ safeFetch: (...args: unknown[]) => h.safeFetch(...args) }));

import { devicePolicyCacheKey } from '../../services/devicePolicyCache';
import { buildHeartbeatPromptIdentity, promptIdentityScopeId } from '../../services/promptIdentity';
import { promptIdentityLogoRoutes } from './promptIdentityLogo';
import { __resetPromptLogoMemoForTests } from '../../services/promptIdentityLogo';

const AGENT_A = { role: 'agent', deviceId: 'device-a', agentId: 'agent-a', orgId: 'org-a', partnerId: 'partner-a' };

function app(agent: Record<string, unknown> = AGENT_A): Hono {
  const a = new Hono();
  a.use('*', async (c, next) => {
    c.set('agent', agent as never);
    await next();
  });
  a.route('/agents', promptIdentityLogoRoutes);
  return a;
}

beforeEach(() => {
  h.redis.clear();
  h.safeFetch.mockReset();
  __resetPromptLogoMemoForTests();
  h.rows = {
    organizations: { 'org-a': { partnerId: 'partner-a' }, 'org-b': { partnerId: 'partner-b' } },
    partners: {
      'partner-a': { name: 'Example IT A', settings: { branding: { logoUrl: dataUrl(A_BYTES) } } },
      'partner-b': { name: 'Example IT B', settings: { branding: { logoUrl: dataUrl(B_BYTES) } } },
    },
    portal_branding: {},
  };
});

describe('GET /agents/:id/prompt-identity/logo (real services)', () => {
  it("serves the device's own current logo", async () => {
    const res = await app().request(`/agents/agent-a/prompt-identity/logo?sha256=${sha(A_BYTES)}`);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(A_BYTES))).toBe(true);
  });

  it("no cross-partner leak: partner A's device gets 404 for partner B's logo, even with B's correct sha", async () => {
    // B's logo is warm in every cache first (B's own device fetched it).
    const asB = { role: 'agent', deviceId: 'device-b', agentId: 'agent-b', orgId: 'org-b', partnerId: 'partner-b' };
    expect((await app(asB).request(`/agents/agent-b/prompt-identity/logo?sha256=${sha(B_BYTES)}`)).status).toBe(200);

    const res = await app().request(`/agents/agent-a/prompt-identity/logo?sha256=${sha(B_BYTES)}`);
    expect(res.status).toBe(404);
    expect(Buffer.from(await res.arrayBuffer()).includes(Buffer.from(B_BYTES))).toBe(false);
  });

  it("naming B's agent id in the path changes nothing: the authenticated device decides", async () => {
    const res = await app().request(`/agents/agent-b/prompt-identity/logo?sha256=${sha(B_BYTES)}`);
    expect(res.status).toBe(404);
  });

  it('404 on a stale sha after the partner changes its logo (once the device cache turns over)', async () => {
    expect((await app().request(`/agents/agent-a/prompt-identity/logo?sha256=${sha(A_BYTES)}`)).status).toBe(200);
    const NEW = png(16, 16);
    h.rows.partners!['partner-a'] = { name: 'Example IT A', settings: { branding: { logoUrl: dataUrl(NEW) } } };
    h.redis.clear();
    __resetPromptLogoMemoForTests();
    expect((await app().request(`/agents/agent-a/prompt-identity/logo?sha256=${sha(A_BYTES)}`)).status).toBe(404);
    expect((await app().request(`/agents/agent-a/prompt-identity/logo?sha256=${sha(NEW)}`)).status).toBe(200);
  });

  it('never fetches anything for a data: logo', async () => {
    await app().request(`/agents/agent-a/prompt-identity/logo?sha256=${sha(A_BYTES)}`);
    expect(h.safeFetch).not.toHaveBeenCalled();
  });
});

describe('GET /agents/:id/prompt-identity/tray-icon (real services)', () => {
  const args = { deviceId: AGENT_A.deviceId, orgId: AGENT_A.orgId, partnerId: AGENT_A.partnerId };
  const tray = png(64, 64);
  const other = png(96, 96);
  const url = (hash: string) => `/agents/agent-a/prompt-identity/tray-icon?sha256=${hash}`;
  const setPartnerIcon = (partner: string, bytes: Uint8Array) => {
    h.rows.partners![partner]!.settings = { branding: { trayIconUrl: dataUrl(bytes) } };
  };

  function seedLegacyCache(bytes: Uint8Array) {
    h.redis.set(devicePolicyCacheKey('prompt-identity', args.deviceId), JSON.stringify({
      orgId: args.orgId,
      settings: {
        state: 'set', scopeId: promptIdentityScopeId(args.partnerId, args.orgId), partnerId: args.partnerId,
        partnerName: 'Example IT A', trayIcon: { sha256: sha(bytes), bytes: bytes.length },
      },
    }));
  }

  it('requires a matching announced digest while upgrading a legacy cache entry', async () => {
    seedLegacyCache(other);
    setPartnerIcon('partner-a', tray);
    expect((await app().request(url(sha(tray)))).status).toBe(404);
    expect(await buildHeartbeatPromptIdentity(args)).toMatchObject({ trayIcon: { sha256: sha(tray) } });
    expect((await app().request(url(sha(tray)))).status).toBe(200);
  });

  it('serves the bytes only for the announced partner sha256', async () => {
    setPartnerIcon('partner-a', tray);
    setPartnerIcon('partner-b', other);
    h.rows.portal_branding!['org-a'] = { trayIconUrl: dataUrl(other), logoUrl: dataUrl(other) };
    const block = await buildHeartbeatPromptIdentity(args);
    expect(block).toMatchObject({ trayIcon: { sha256: sha(tray), bytes: tray.length } });
    const res = await app().request(url(sha(tray)));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=3600, immutable');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Content-Security-Policy')).toBe("default-src 'none'");
    expect(res.headers.get('Content-Length')).toBe(String(tray.length));
    expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from(tray));
    expect((await app().request(url(sha(other)))).status).toBe(404);

    h.rows.partners!['partner-a']!.settings = {};
    expect((await app().request(url(sha(tray)))).status).toBe(404);
    h.redis.clear();
    expect(await buildHeartbeatPromptIdentity(args)).not.toHaveProperty('trayIcon');
    expect((await app().request(url(sha(other)))).status).toBe(404);
  });

  it('requires the main agent role and a lowercase SHA-256', async () => {
    expect((await app().request(url('invalid'))).status).toBe(400);
    expect((await app({ ...AGENT_A, role: 'watchdog' }).request(url(sha(tray)))).status).toBe(403);
  });

  it.each([false, true])('revalidates a previously stored oversized icon with a legacy cache hit=%s', async (warm) => {
    const oversized = png(4096, 4096);
    setPartnerIcon('partner-a', oversized);
    if (warm) {
      seedLegacyCache(oversized);
    }
    const download = await app().request(url(sha(oversized)));
    expect(download.status).toBe(404);
    const identity = await buildHeartbeatPromptIdentity(args);
    expect(identity).toMatchObject({ state: 'set', partnerName: 'Example IT A' });
    expect(identity).not.toHaveProperty('trayIcon');
  });

  it('omits an invalid stored partner icon from the block and the download', async () => {
    const small = png(32, 32);
    setPartnerIcon('partner-a', small);
    expect(await buildHeartbeatPromptIdentity(args)).not.toHaveProperty('trayIcon');
    expect((await app().request(url(sha(small)))).status).toBe(404);
  });
});
